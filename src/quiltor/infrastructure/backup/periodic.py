"""When a world is due for an automatic version, and the copy it is made from (T-233).

`periodic.json` in the world's history folder carries both: its mtime is the last save seen, its
content why automatic versions have stopped, so a restart does not forget it.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import shutil
import sqlite3
import zlib
from contextlib import closing
from datetime import datetime
from pathlib import Path
from typing import Literal, cast, get_args

from quiltor.application.backup_manifest import DATABASE_NAME

STATE_NAME = "periodic.json"
SITTING_PAUSE_SECONDS = 30 * 60
TOUCH_SECONDS = 60
#: The database and the mirrors together; the copy is made under the application lock (R13).
MOST_BYTES = 48 * 1024 * 1024
LOCAL_FREE_BYTES = 512 * 1024 * 1024

#: Why automatic versions have stopped for a world.
Stopped = Literal["space", "disk", "size", "locks", "data"]
STOPPED: frozenset[str] = frozenset(get_args(Stopped))


def last_save(history: Path) -> float | None:
    """When the last save before this one was seen; None where nothing says."""
    try:
        seen = (history / STATE_NAME).stat().st_mtime
    except OSError:
        return None
    return seen or None


def due(seen: float | None, now: datetime) -> bool:
    """A new sitting: no save seen, the first one of a day, or a pause of half an hour."""
    if seen is None:
        return True
    return (
        datetime.fromtimestamp(seen).date() != now.date()
        or now.timestamp() - seen > SITTING_PAUSE_SECONDS
    )


def touch(history: Path, now: datetime) -> None:
    path = history / STATE_NAME
    history.mkdir(parents=True, exist_ok=True)
    if not path.exists():
        path.write_bytes(b"{}")
    os.utime(path, (now.timestamp(), now.timestamp()))


def stopped(history: Path) -> Stopped | None:
    try:
        said = json.loads((history / STATE_NAME).read_bytes()).get("stopped")
    except (OSError, ValueError, AttributeError):
        return None
    return cast(Stopped, said) if isinstance(said, str) and said in STOPPED else None


def note_stopped(history: Path, reason: Stopped | None) -> None:
    """Keeps the mtime: a skipped version stays due."""
    path = history / STATE_NAME
    seen = last_save(history)
    if stopped(history) == reason:
        return
    history.mkdir(parents=True, exist_ok=True)
    path.write_bytes(json.dumps({"stopped": reason} if reason else {}).encode())
    os.utime(path, (seen or 0, seen or 0))


def world_bytes(database: Path, *mirrors: Path) -> int:
    """What a version of the world would copy."""
    total = 0
    for path in (database, database.with_name(database.name + "-wal")):
        with contextlib.suppress(OSError):
            total += path.stat().st_size
    for folder in mirrors:
        for path in folder.rglob("*.md") if folder.is_dir() else ():
            with contextlib.suppress(OSError):
                total += path.stat().st_size
    return total


def room_on_disk(folder: Path, size: int) -> bool:
    """Whether a local disk keeps its floor with a copy and a version of `size` bytes."""
    try:
        free = shutil.disk_usage(folder).free
    except OSError:
        return True
    return free >= max(LOCAL_FREE_BYTES, 4 * size)


def stage(database: Path, mirrors: dict[str, bytes], folder: Path) -> None:
    """The world as it is now, into `folder`: the caller holds the application lock."""
    with (
        closing(sqlite3.connect(database)) as source,
        closing(sqlite3.connect(folder / DATABASE_NAME)) as destination,
        source,
        destination,
    ):
        source.backup(destination)
    for logical, payload in mirrors.items():
        target = folder / logical
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(payload)


def staged_files(folder: Path) -> dict[str, bytes]:
    return {
        path.relative_to(folder).as_posix(): path.read_bytes()
        for path in sorted(folder.rglob("*"))
        if path.is_file()
    }


def compress(files: dict[str, bytes], folder: Path) -> dict[str, str]:
    """Each file compressed into `folder` under its digest, on disk; the digests by path."""
    folder.mkdir(exist_ok=True)
    digests = {}
    for logical, payload in files.items():
        digest = digests[logical] = hashlib.sha256(payload).hexdigest()
        with (folder / digest).open("wb") as handle:
            handle.write(zlib.compress(payload, 6))
            handle.flush()
            os.fsync(handle.fileno())
    return digests
