"""Leftovers of a restore that v3.26.2 did not finish, removed with their world (T-441).

v3.26.2 staged a restore beside its targets under `tempfile` names that carry no world id:
`.quiltor-restore-stage-*` and `.quiltor-restore-backup-*`, as files in `worlds/` and as folders in
`data/manuscripts/` and `data/profiles/`. A hard stop left them there, with the world's text, and a
permanent removal of the world left them too.

A leftover is removed only when it belongs to exactly the one world being removed; anything else
stays, with one log line. It belongs to a world when
- every file in it is, byte for byte, a blob in that world's history (the staged database, staged
  mirrors, the set-aside mirror), or
- it is an SQLite database whose rows are those of a "Before restore" snapshot of that world: the
  database v3.26.2 set aside is the live file, and the snapshot of it was written through
  `sqlite3.backup`, so the two hold the same rows in other bytes (F-441-2).
The history is read before it is removed, so the caller runs this before `_remove_world_folders`.
"""

from __future__ import annotations

import contextlib
import errno
import hashlib
import json
import logging
import os
import re
import shutil
import sqlite3
import stat
import zlib
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from pathlib import Path

from quiltor.application.backup_manifest import DATABASE_NAME, validate_manifest
from quiltor.infrastructure.persistence.sqlite import config

_log = logging.getLogger(__name__)

#: The whole name `tempfile` gave a leftover: its prefix and eight random characters.
LEFTOVER_NAME = re.compile(r"\.quiltor-restore-(?:stage|backup)-[A-Za-z0-9_]{8}")
#: Files an operating system puts into a folder somebody opened; they hold nothing of a world, and
#: v3.26.2 copied them into its staged mirror folders (F-441-3).
SYSTEM_FILES = frozenset({".DS_Store", "Thumbs.db", "desktop.ini"})
_WORLD = re.compile(r"[0-9a-f]{32}")
_DIGEST = re.compile(r"[0-9a-f]{64}")
#: How v3.26.2 named and labelled the snapshot it took before every restore.
_BEFORE_RESTORE_KIND = "before-restore"
_BEFORE_RESTORE_MESSAGE = "Before restore"
_SQLITE_HEADER = b"SQLite format 3\x00"

# What a leftover held, by (path, size, mtime): it is hashed once per process, not once per
# permanent removal of every world (F-441-5). A blob is named by its content, so what it holds
# never changes.
_content_digests: dict[tuple[str, int, int], str] = {}
_row_digests: dict[tuple[str, int, int], str | None] = {}
_blob_row_digests: dict[str, str | None] = {}
_reported: set[tuple[str, int, int]] = set()


class LeftoverBusy(OSError):
    """A leftover could not be removed; `removed_any` says whether this call removed one before."""

    def __init__(self, removed_any: bool) -> None:
        super().__init__(errno.EBUSY, "A file of this world is still in use.")
        self.removed_any = removed_any


@dataclass(frozen=True)
class _Leftover:
    path: Path
    folder: bool


def _is_link(info: os.stat_result) -> bool:
    reparse = getattr(info, "st_file_attributes", 0) & getattr(
        stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0
    )
    return stat.S_ISLNK(info.st_mode) or bool(reparse)


def _plain(path: Path, root: Path) -> bool:
    """`path` and every folder from `root` down to it are neither links nor reparse points."""
    try:
        current = root
        for part in path.relative_to(root).parts:
            current = current / part
            if _is_link(os.lstat(current)):
                return False
        return Path(os.path.realpath(path)).is_relative_to(Path(os.path.realpath(root)))
    except (OSError, ValueError):
        return False


def _key(path: Path, info: os.stat_result) -> tuple[str, int, int]:
    return (str(path), info.st_size, info.st_mtime_ns)


def _places(paths: config.SQLitePaths) -> tuple[Path, ...]:
    return (paths.worlds, paths.data / "manuscripts", paths.data / "profiles")


def _candidates(paths: config.SQLitePaths) -> Iterator[_Leftover]:
    for place in _places(paths):
        if not _plain(place, paths.data):
            continue
        try:
            names = sorted(os.listdir(place))
        except OSError:
            continue
        for name in names:
            if not LEFTOVER_NAME.fullmatch(name):
                continue
            path = place / name
            try:
                info = os.lstat(path)
            except OSError:
                continue
            if _is_link(info):
                continue
            if stat.S_ISDIR(info.st_mode):
                yield _Leftover(path, folder=True)
            elif stat.S_ISREG(info.st_mode):
                yield _Leftover(path, folder=False)


def _content_digest(path: Path, info: os.stat_result) -> str:
    key = _key(path, info)
    if key not in _content_digests:
        digest = hashlib.sha256()
        with path.open("rb") as handle:
            for chunk in iter(lambda: handle.read(1 << 20), b""):
                digest.update(chunk)
        _content_digests[key] = digest.hexdigest()
    return _content_digests[key]


def _history_worlds(paths: config.SQLitePaths) -> list[Path]:
    history = paths.data / "history"
    try:
        return [history / name for name in sorted(os.listdir(history)) if _WORLD.fullmatch(name)]
    except OSError:
        return []


def _worlds_with_blob(paths: config.SQLitePaths, digest: str) -> set[str]:
    return {
        root.name
        for root in _history_worlds(paths)
        if (root / "blobs" / digest[:2] / digest[2:]).is_file()
    }


def _row_digest_of(database: Path) -> str | None:
    """A fingerprint of every row and every schema statement, in SQLite's own dump order."""
    try:
        with database.open("rb") as handle:
            if handle.read(16) != _SQLITE_HEADER:
                return None
        uri = f"{database.resolve().as_uri()}?mode=ro&immutable=1"
        with contextlib.closing(sqlite3.connect(uri, uri=True)) as connection:
            return _dump_digest(connection)
    except (OSError, sqlite3.Error, ValueError):
        return None


def _dump_digest(connection: sqlite3.Connection) -> str:
    digest = hashlib.sha256()
    for statement in connection.iterdump():
        digest.update(statement.encode("utf-8"))
        digest.update(b"\n")
    return digest.hexdigest()


def _payload_row_digest(payload: bytes) -> str | None:
    """The row fingerprint of a database image held in memory; it never touches a disk.

    A database in WAL mode carries 2 in header bytes 18 and 19, and SQLite will not open such
    an image from memory, so both are set to 1 (rollback journal) first. The rows stay the
    same; only the journal mode of the copy changes.
    """
    if len(payload) < 100 or payload[:16] != _SQLITE_HEADER:
        return None
    image = bytearray(payload)
    image[18] = image[19] = 1
    try:
        with contextlib.closing(sqlite3.connect(":memory:")) as connection:
            connection.deserialize(bytes(image))
            return _dump_digest(connection)
    except (sqlite3.Error, ValueError, OverflowError):
        return None


def _leftover_row_digest(path: Path, info: os.stat_result) -> str | None:
    key = _key(path, info)
    if key not in _row_digests:
        _row_digests[key] = _row_digest_of(path)
    return _row_digests[key]


def _blob_row_digest(root: Path, digest: str) -> str | None:
    if digest not in _blob_row_digests:
        found: str | None = None
        try:
            payload = zlib.decompress((root / "blobs" / digest[:2] / digest[2:]).read_bytes())
            if hashlib.sha256(payload).hexdigest() == digest:
                found = _payload_row_digest(payload)
        except (OSError, zlib.error):
            found = None
        _blob_row_digests[digest] = found
    return _blob_row_digests[digest]


def _before_restore_databases(root: Path) -> list[str]:
    """The database blobs of a history's "Before restore" snapshots; nothing for what is unreadable."""
    try:
        index = (root / "index.jsonl").read_bytes()
    except OSError:
        return []
    kinds: dict[str, str] = {}
    with contextlib.suppress(OSError):
        for line in (root / "labels.jsonl").read_bytes().splitlines():
            with contextlib.suppress(ValueError):
                label = json.loads(line)
                if isinstance(label, dict) and isinstance(label.get("id"), str):
                    kinds[label["id"]] = str(label.get("kind"))
    found: list[str] = []
    for line in index.splitlines():
        try:
            entry = json.loads(line)
            if not isinstance(entry, dict):
                continue
            kind = kinds.get(str(entry.get("id")))
            if kind is None and entry.get("message") == _BEFORE_RESTORE_MESSAGE:
                kind = _BEFORE_RESTORE_KIND
            if kind != _BEFORE_RESTORE_KIND:
                continue
            validated = validate_manifest(entry, expected_world=root.name)
        except (ValueError, TypeError, KeyError):
            # A line that is not a manifest names nothing (BackupContractError is a ValueError).
            continue
        for record in validated.files:
            if record.logical_path == DATABASE_NAME and _DIGEST.fullmatch(record.digest):
                found.append(record.digest)
    return found


def _worlds_with_rows(paths: config.SQLitePaths, rows: str, first: str) -> set[str]:
    """The worlds with a "Before restore" database of these rows; `first` is asked first, and
    the others only when it matches, since only then the answer can be one world."""
    roots = {root.name: root for root in _history_worlds(paths)}

    def matches(world: str) -> bool:
        root = roots.get(world)
        if root is None:
            return False
        return any(
            _blob_row_digest(root, digest) == rows for digest in _before_restore_databases(root)
        )

    if not matches(first):
        return set()
    return {first} | {world for world in roots if world != first and matches(world)}


def _files(folder: Path) -> list[tuple[Path, os.stat_result]] | None:
    """The regular files in a leftover folder; None when a link or anything else is inside."""
    found: list[tuple[Path, os.stat_result]] = []
    for directory, folders, names in os.walk(folder, followlinks=False):
        for name in [*folders, *names]:
            path = Path(directory) / name
            info = os.lstat(path)
            if _is_link(info):
                return None
            if name in names:
                if not stat.S_ISREG(info.st_mode):
                    return None
                found.append((path, info))
    return found


def _owner(paths: config.SQLitePaths, leftover: _Leftover, world_id: str) -> set[str] | None:
    """The worlds this leftover can belong to; None for an empty folder (nothing to attribute)."""
    if leftover.folder:
        files = _files(leftover.path)
        if files is None:
            return set()
        content = [(path, info) for path, info in files if path.name not in SYSTEM_FILES]
        if not files:
            return None
        if not content:
            return set()
        owners: set[str] | None = None
        for path, info in content:
            found = _worlds_with_blob(paths, _content_digest(path, info))
            owners = found if owners is None else owners & found
            if not owners:
                return set()
        return owners or set()
    info = os.lstat(leftover.path)
    found = _worlds_with_blob(paths, _content_digest(leftover.path, info))
    if found:
        return found
    rows = _leftover_row_digest(leftover.path, info)
    return _worlds_with_rows(paths, rows, world_id) if rows else set()


def _report(leftover: _Leftover) -> None:
    try:
        info = os.lstat(leftover.path)
    except OSError:
        return
    key = _key(leftover.path, info)
    if key in _reported:
        return
    _reported.add(key)
    _log.warning(
        "A restore leftover belongs to no single world and stays: %s (%d bytes)",
        leftover.path,
        info.st_size,
    )


def _empty_folders_bottom_up(folder: Path) -> list[Path]:
    return [Path(directory) for directory, _, _ in os.walk(folder, topdown=False)]


def remove_restore_leftovers(
    world_id: str,
    *,
    paths: config.SQLitePaths,
    retry: Callable[[Callable[[], None]], None],
) -> None:
    """Remove every leftover that belongs to `world_id` alone; first find them all, then remove.

    An empty leftover folder (no file anywhere below it, empty folders aside) holds nothing and
    goes too: it is what a removal that stopped halfway leaves. Raises LeftoverBusy when one
    cannot be removed, before the history is touched.
    """

    mine: list[_Leftover] = []
    for leftover in _candidates(paths):
        try:
            owners = _owner(paths, leftover, world_id)
        except OSError:
            owners = set()
        if owners is None or owners == {world_id}:
            mine.append(leftover)
        else:
            _report(leftover)
    removed_any = False
    for leftover in mine:
        # Looked at again right before it goes: a link put there meanwhile is not followed.
        if not _plain(leftover.path, paths.data):
            continue
        try:
            if not leftover.folder:
                retry(lambda path=leftover.path: path.unlink(missing_ok=True))
            elif _files(leftover.path) == []:
                for folder in _empty_folders_bottom_up(leftover.path):
                    retry(lambda folder=folder: os.rmdir(folder))
            else:
                retry(lambda path=leftover.path: shutil.rmtree(path))
        except FileNotFoundError:
            continue
        except OSError as error:
            raise LeftoverBusy(removed_any) from error
        removed_any = True


def forget_for_tests() -> None:
    _content_digests.clear()
    _row_digests.clear()
    _blob_row_digests.clear()
    _reported.clear()


__all__ = ["LEFTOVER_NAME", "SYSTEM_FILES", "LeftoverBusy", "remove_restore_leftovers"]
