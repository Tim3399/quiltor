"""Staging folders for world copies in the system temp, and their removal after a hard end (T-473).

A restore copies a whole world database into a `quiltor-restore-*` or `quiltor-local-restore-*`
folder in the system temp; a pull, a new version and reading a chapter of a version copy it into a
`quiltor-copy-*` one (T-600). `TemporaryDirectory` removes it on the way out, but a killed process
never gets there. The folder is shared with every other program, so the sweep is narrow: a
folder goes only if it carries our marker, is older than a day, and the process named in the
marker is gone. A restore folder without a marker (Quiltor 3.26.2 and 3.26.3 made those) goes
only after a week: nobody else uses these two prefixes, no restore runs that long, and leaving it
would leave a whole world database readable in the shared temp for everyone the old versions hit.
No version left a `quiltor-copy-*` folder unmarked, so one without a marker of ours is never removed:
it may be a copy a person made. The same holds for `quiltor-pdf-*`, the folder a PDF export prints
into (T-606). A marker of ours that names no start, written where the own start cannot be read, falls
under the week rule for every prefix.
"""

from __future__ import annotations

import json
import os
import shutil
import stat
import tempfile
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path

from quiltor.infrastructure.platform import system
from quiltor.infrastructure.platform.constants import PROCESS_START_UNREADABLE

#: The prefixes 3.26.2 and 3.26.3 used without a marker.
RESTORE_PREFIXES = ("quiltor-restore-", "quiltor-local-restore-")
#: A pull, a new version, a chapter read from a version.
COPY_PREFIX = "quiltor-copy-"
#: The file a PDF export prints into.
PDF_PREFIX = "quiltor-pdf-"
PREFIXES = (*RESTORE_PREFIXES, COPY_PREFIX, PDF_PREFIX)
MARKER = "quiltor-owner.json"
#: Ours is under 100 bytes; a longer one is cut off here and so is not valid.
MAX_MARKER_BYTES = 4096
#: A restore takes minutes; a day leaves room for a machine that slept.
MIN_AGE_SECONDS = 24 * 60 * 60
#: Restore folders from before the marker: a week rules out a restore that is still running.
UNMARKED_MIN_AGE_SECONDS = 7 * 24 * 60 * 60
#: `process_start` of a process that runs but whose start this one may not read.
UNREADABLE = PROCESS_START_UNREADABLE


def process_start(pid: int) -> str | None:
    """When process `pid` started, as an opaque token; None if no such process is running.

    `UNREADABLE` when it runs but its start cannot be read here. The platform adapter reads it.
    """
    try:
        return system.process_start(pid)
    except (OSError, IndexError, ValueError):
        return None


def process_start_unpinned(pid: int) -> str | None:
    """The token as 3.26.3 wrote it, which followed time zone and locale (T-607)."""
    try:
        return system.process_start_unpinned(pid)
    except (OSError, IndexError, ValueError):
        return None


def _owner(marker: Path) -> dict[str, object] | None:
    """The marker's owner, or None when the marker is not ours: no object with an int pid."""
    with marker.open("rb") as stream:
        content = stream.read(MAX_MARKER_BYTES)
    try:
        owner = json.loads(content.decode("utf-8"))
    except (ValueError, RecursionError):  # deeply nested JSON raises the latter
        return None
    if not isinstance(owner, dict):
        return None
    pid = owner.get("pid")
    if not isinstance(pid, int) or isinstance(pid, bool):
        return None
    return owner


def _owner_alive(owner: dict[str, object]) -> bool:
    pid = owner["pid"]
    if not isinstance(pid, int):
        return True  # `_owner` lets only an int through; keep it if that ever changes
    if process_start(pid) in (UNREADABLE, owner["started"]):
        return True
    # A 3.26.3 process still running beside this one wrote its own form.
    return process_start_unpinned(pid) in (UNREADABLE, owner["started"])


#: This process's own start by (pid, reader): on macOS every read starts /bin/ps, and a page of
#: chapter history stages a copy per version (F-682s3-1). The pid keeps a fork from inheriting it.
_own_starts: dict[tuple[int, Callable[[int], str | None]], str] = {}


def _own_start() -> str | None:
    """When this process started, read once; an answer that says nothing is asked for again."""
    key = (os.getpid(), process_start)
    started = _own_starts.get(key)
    if started is None:
        started = process_start(os.getpid())
        if started is not None and started != UNREADABLE:
            _own_starts[key] = started
    return started


@contextmanager
def restore_staging(prefix: str) -> Iterator[str]:
    """A `TemporaryDirectory` with the owner's marker in it, so a later start can sweep it."""
    with tempfile.TemporaryDirectory(prefix=prefix) as directory:
        started = _own_start()
        owner = {"pid": os.getpid(), "started": None if started == UNREADABLE else started}
        (Path(directory) / MARKER).write_text(json.dumps(owner), encoding="utf-8")
        yield directory


@contextmanager
def pdf_scratch() -> Iterator[Path]:
    """The empty file a renderer prints into; the sweep removes one a hard end left."""
    with restore_staging(PDF_PREFIX) as directory:
        target = Path(directory) / "book.pdf"
        target.touch(mode=0o600)
        yield target


@dataclass
class Swept:
    removed: list[str] = field(default_factory=list)
    unmarked: list[str] = field(default_factory=list)
    removed_unmarked: list[str] = field(default_factory=list)
    failed: int = 0


def sweep_restore_staging(
    temp: Path | None = None,
    *,
    now: Callable[[], float] = time.time,
    alive: Callable[[dict[str, object]], bool] = _owner_alive,
) -> Swept:
    """Remove marked staging folders older than a day whose process is gone, unmarked restore ones after a week."""
    root = Path(temp if temp is not None else tempfile.gettempdir())
    result = Swept()
    with os.scandir(root) as entries:
        names = sorted(entry.name for entry in entries if entry.name.startswith(PREFIXES))
    for name in names:
        folder = root / name
        try:
            info = os.lstat(folder)
            reparse = getattr(info, "st_file_attributes", 0) & getattr(
                stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0
            )
            if stat.S_ISLNK(info.st_mode) or reparse or not stat.S_ISDIR(info.st_mode):
                continue
            if now() - info.st_mtime < MIN_AGE_SECONDS:
                continue
            marker = folder / MARKER
            owner = _owner(marker) if marker.is_file() else None
            # Without a start to check (F-473-4) only the age can tell that the owner is gone.
            if owner is None or not isinstance(owner.get("started"), str):
                young = now() - info.st_mtime < UNMARKED_MIN_AGE_SECONDS
                if young or (owner is None and not name.startswith(RESTORE_PREFIXES)):
                    result.unmarked.append(name)
                    continue
                shutil.rmtree(folder)
                result.removed_unmarked.append(name)
                continue
            if alive(owner):
                continue
            shutil.rmtree(folder)
            result.removed.append(name)
        except FileNotFoundError:
            continue
        except (OSError, ValueError):
            result.failed += 1
    return result


def start_restore_sweep(log: Callable[[str, str, dict[str, object]], None]) -> threading.Thread:
    """Sweep beside the start; it never delays or fails one."""

    def sweep() -> None:
        try:
            swept = sweep_restore_staging()
            if swept.removed or swept.failed:
                log(
                    "info",
                    "storage.restore_staging_swept",
                    {"removed": len(swept.removed), "failed": swept.failed},
                )
            for name in swept.removed_unmarked:
                log("info", "storage.restore_staging_unmarked_removed", {"folder": name})
            if swept.unmarked:
                log("info", "storage.restore_staging_unmarked", {"kept": len(swept.unmarked)})
        except Exception as exc:  # noqa: BLE001 -- housekeeping never ends a server
            log("warning", "storage.restore_staging_swept", {"error_type": type(exc).__name__})

    thread = threading.Thread(target=sweep, name="restore-staging-sweep", daemon=True)
    thread.start()
    return thread


__all__ = [
    "COPY_PREFIX",
    "MARKER",
    "MIN_AGE_SECONDS",
    "PDF_PREFIX",
    "PREFIXES",
    "UNMARKED_MIN_AGE_SECONDS",
    "UNREADABLE",
    "Swept",
    "pdf_scratch",
    "process_start",
    "process_start_unpinned",
    "restore_staging",
    "start_restore_sweep",
    "sweep_restore_staging",
]
