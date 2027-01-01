"""Remove the staging files a killed process left in the data folder (T-435).

It deletes, so it is narrow: regular files whose whole name is one a writer of ours makes, in
exactly the folder that writer uses, through folders that are neither links nor reparse points,
and only in groups whose newest file is older than a day. The caller makes sure that no other
process is on the data folder; the age covers what that cannot see (an older version, a network
drive whose locks do not reach). Everything else stays, `.claim`, `.quiltor-restore-*`, `*.part`
and migration copies above all: those may be the only copy of something.

A log or journal that restoring set aside (`<id>.sqlite3-wal.orphan-<moment>`) may hold text too.
It goes only when its world is gone, and its age is the moment in its name: setting it aside
renames it, and a rename keeps the old modification time (T-441, F-441-1).
"""

from __future__ import annotations

import os
import re
import stat
import time
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path

#: The largest import takes about an hour; a day leaves room for a machine that slept.
MIN_AGE_SECONDS = 24 * 60 * 60
#: The sweep runs beside the server; it stops here and goes on at the next start.
MAX_SECONDS = 30.0

_WORLD = re.compile(r"[0-9a-f]{32}")


@dataclass(frozen=True)
class _Area:
    """Where one kind of staging file lies, and its whole name: a main file and its side files."""

    levels: tuple[str | re.Pattern[str], ...]
    name: re.Pattern[str]
    #: Whether a group found here must stay although it is old enough, given its folder, the
    #: match of its main file and the clock.
    keep: Callable[[Path, re.Match[str], float], bool] | None = None


def _orphan_stays(folder: Path, match: re.Match[str], now: float) -> bool:
    """A set-aside log stays while its world is there, and for a day after its moment."""
    if (folder / f"{match.group(2)}.sqlite3").exists():
        return True
    try:
        moment = datetime.strptime(match.group(3), "%Y%m%d-%H%M%S-%f").timestamp()
    except ValueError:
        return True
    return now - moment < MIN_AGE_SECONDS


_AREAS = (
    # Imports and creations under a request key, below the final name until they are complete.
    _Area(
        ("worlds",),
        re.compile(r"(\.[0-9a-f]{32}(?:\.[0-9a-f]{32})?\.importing\.sqlite3)(-wal|-shm|-journal)?"),
    ),
    # A local safety copy, or the copy of a damaged world, that was still being written
    # (sqlite/restore.py). The damaged world is in its place until that copy is done, so what
    # a crash leaves here was not the only one (T-515).
    _Area(
        ("backups", _WORLD),
        re.compile(r"((?:backup|damaged)-[0-9]{8}-[0-9]{6}-[0-9]{6}\.tmp)(-journal)?"),
    ),
    # A history blob that was still being written (backup/snapshots.py).
    _Area(
        ("history", _WORLD, "blobs", re.compile(r"[0-9a-f]{2}")),
        re.compile(r"(\.quiltor-blob-[A-Za-z0-9_]{8})()?"),
    ),
    # A history's index or labels that were being written anew (backup/snapshots.py, T-233).
    _Area(
        ("history", _WORLD),
        re.compile(r"(\.quiltor-history-[0-9a-f]{8})()?"),
    ),
    # A log or journal that restoring set aside beside no database (persistence/installing.py).
    _Area(
        ("worlds",),
        re.compile(
            r"(([0-9a-f]{32})\.sqlite3-(?:wal|journal)\.orphan-([0-9]{8}-[0-9]{6}-[0-9]{6}))"
        ),
        keep=_orphan_stays,
    ),
)


@dataclass
class Swept:
    removed: int = 0
    failed: int = 0


def is_link(info: os.stat_result) -> bool:
    # A junction is no symlink to lstat; only its reparse attribute tells.
    reparse = getattr(info, "st_file_attributes", 0) & getattr(
        stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0
    )
    return stat.S_ISLNK(info.st_mode) or bool(reparse)


def _plain_folder(path: Path, root: Path) -> bool:
    info = os.lstat(path)
    if is_link(info) or not stat.S_ISDIR(info.st_mode):
        return False
    return Path(os.path.realpath(path)).is_relative_to(root)


def _plain_path(path: Path, root: Path) -> bool:
    """Every level from the data root down to `path`; the root itself may be a link."""
    current = root
    for part in path.relative_to(root).parts:
        current = current / part
        if not _plain_folder(current, root):
            return False
    return True


def _same(one: os.stat_result, other: os.stat_result) -> bool:
    return (one.st_size, one.st_mtime_ns, one.st_ino, one.st_dev) == (
        other.st_size,
        other.st_mtime_ns,
        other.st_ino,
        other.st_dev,
    )


class _Sweep:
    def __init__(self, root: Path, now: Callable[[], float], stopped: Callable[[], bool]) -> None:
        self.root = root
        self.now = now
        self.stopped = stopped
        self.result = Swept()
        self.unreadable: set[Path] = set()

    def names(self, folder: Path) -> list[str]:
        try:
            if not _plain_path(folder, self.root):
                return []
            with os.scandir(folder) as entries:
                return sorted(entry.name for entry in entries)
        except (FileNotFoundError, NotADirectoryError):
            return []
        except OSError:
            # Two areas read `worlds/`: a folder that cannot be read counts once.
            if folder not in self.unreadable:
                self.unreadable.add(folder)
                self.result.failed += 1
            return []

    def folders(self, levels: tuple[str | re.Pattern[str], ...]) -> Iterator[Path]:
        def below(folder: Path, rest: tuple[str | re.Pattern[str], ...]) -> Iterator[Path]:
            if not rest:
                yield folder
            elif isinstance(rest[0], str):
                yield from below(folder / rest[0], rest[1:])
            else:
                for name in self.names(folder):
                    if self.stopped():
                        return
                    if rest[0].fullmatch(name):
                        yield from below(folder / name, rest[1:])

        yield from below(self.root, levels)

    def area(self, area: _Area) -> None:
        for folder in self.folders(area.levels):
            groups: dict[str, list[str]] = {}
            mains: dict[str, re.Match[str]] = {}
            for name in self.names(folder):
                match = area.name.fullmatch(name)
                if match:
                    groups.setdefault(match.group(1), []).append(name)
                    mains.setdefault(match.group(1), match)
            for main, members in groups.items():
                if self.stopped():
                    return
                if area.keep is not None and area.keep(folder, mains[main], self.now()):
                    continue
                # The main file first: while it cannot go, neither may what belongs to it.
                self.group(folder, sorted(members, key=lambda name: (name != main, name)))

    def group(self, folder: Path, members: list[str]) -> None:
        try:
            found: list[tuple[Path, os.stat_result]] = []
            for name in members:
                info = os.lstat(folder / name)
                if is_link(info) or not stat.S_ISREG(info.st_mode):
                    return
                found.append((folder / name, info))
            # A commit to the WAL does not touch the main file: the newest of the group counts.
            # A time in the future makes the age negative, and the group stays.
            newest = max(info.st_mtime for _, info in found)
            if self.now() - newest < MIN_AGE_SECONDS:
                return
            # The second look takes in the whole group before anything goes: a commit to the
            # WAL changes the WAL alone, and the main file must not go without it.
            for path, first in found:
                if not _same(first, os.lstat(path)):
                    return
            for path, _ in found:
                if not _plain_path(folder, self.root):
                    return
                path.unlink()
                self.result.removed += 1
        except FileNotFoundError:
            return
        except OSError:
            self.result.failed += 1


def sweep_orphaned_staging(
    data: Path,
    *,
    now: Callable[[], float] = time.time,
    stopped: Callable[[], bool] = lambda: False,
) -> Swept:
    """Sweep once. Call it only while no other process is on the data folder."""
    root = Path(os.path.realpath(data))
    deadline = time.monotonic() + MAX_SECONDS
    sweep = _Sweep(root, now, lambda: stopped() or time.monotonic() >= deadline)
    for area in _AREAS:
        sweep.area(area)
    return sweep.result


__all__ = ["MAX_SECONDS", "MIN_AGE_SECONDS", "Swept", "is_link", "sweep_orphaned_staging"]
