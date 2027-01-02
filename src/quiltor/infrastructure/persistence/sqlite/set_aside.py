"""Putting a damaged world's file aside, and back when it turns out not to be damaged (T-522).

The file goes first and its log after it: a file that is held stops the first step, and a world
never loses its log. What is judged is the file that was put aside, so nothing can take its place
between the check and what follows. Until then nothing is deleted.

Every function here runs under the caller's application lock, in one hold of it: no list, no save
and no second removal meets the state in between.
"""

from __future__ import annotations

import contextlib
import os
import re
import time
from datetime import datetime
from pathlib import Path

from quiltor.infrastructure.persistence.sqlite import config, world_catalog
from quiltor.infrastructure.persistence.sqlite.connection import holds_something
from quiltor.infrastructure.persistence.sqlite.revision_floor import DAMAGED_DIR
from quiltor.infrastructure.persistence.sqlite.world_state import (
    FileState,
    file_state,
    world_held,
)

_SET_ASIDE = re.compile(r"world-[0-9]{8}-[0-9]{6}-[0-9]{6}\.sqlite3")
#: Whose world it was and what it was called, for a permanent removal that stops after the
#: copies that said so are gone. It counts only while the world's file is missing.
NOTE_NAME = "removal.json"


def evidence_folder(world_id: str, paths: config.SQLitePaths) -> Path:
    return paths.backups / world_id / DAMAGED_DIR


def set_aside_files(world_id: str, paths: config.SQLitePaths) -> list[Path]:
    folder = evidence_folder(world_id, paths)
    try:
        names = os.listdir(folder)
    except FileNotFoundError:
        return []
    return sorted(folder / name for name in names if _SET_ASIDE.fullmatch(name))


def _move(source: Path, target: Path) -> None:
    world_catalog._retry_while_held(lambda: os.replace(source, target))


def _log_of(path: Path, suffix: str = "-wal") -> Path:
    return Path(f"{path}{suffix}")


def _gather(path: Path, aside: Path) -> None:
    """Bring a log that stayed at the world's place to the file that was put aside.

    A stop between the two moves leaves them apart, and the file alone may look broken although
    the world is whole. A log the file already has is never replaced; an empty one is none.
    """

    if _log_of(path).exists() and not holds_something(_log_of(aside)):
        _move(_log_of(path), _log_of(aside))
    # An index without its log is of no use. One that stays beside a log is harmless: the first
    # connection to the file rebuilds it from the log.
    if _log_of(path, "-shm").exists() and not _log_of(path).exists():
        world_catalog._retry_while_held(lambda: _log_of(path, "-shm").unlink(missing_ok=True))


def _put_back(aside: Path, path: Path) -> None:
    """The log first, then the file; never over a file or a log that is there by now.

    An empty log is none, at either place.
    """

    log_there = holds_something(_log_of(path))
    if path.exists() or (log_there and holds_something(_log_of(aside))):
        raise world_held()
    if _log_of(aside).exists() and not log_there:
        _move(_log_of(aside), _log_of(path))
    # A log that is still there is empty.
    for suffix in ("-wal", "-shm"):
        with contextlib.suppress(OSError):
            _log_of(aside, suffix).unlink(missing_ok=True)
    # Not os.replace: under Windows this refuses a file that has appeared meanwhile.
    world_catalog._retry_while_held(lambda: os.rename(aside, path))
    with contextlib.suppress(OSError):
        (aside.parent / NOTE_NAME).unlink(missing_ok=True)


def _settled_state(path: Path) -> FileState:
    """The state, asked again while the file is held: a scanner opens what was just renamed."""

    for delay in world_catalog._REMOVE_RETRY_DELAYS:
        if (state := file_state(path)) != "held":
            return state
        time.sleep(delay)
    return file_state(path)


def put_aside(world_id: str, paths: config.SQLitePaths) -> Path:
    """Rename the damaged file and its log into the evidence folder; never copy, never delete.

    FileNotFoundError when the file is sound, OSError (busy) when it cannot be read or moved;
    the world is back at its place then, or, when even that is refused, stays listed and goes
    back at the next look at it (`aside_state`).
    """

    path = world_catalog.world_db_path(world_id, paths=paths)
    folder = evidence_folder(world_id, paths)
    folder.mkdir(parents=True, exist_ok=True)
    aside = folder / f"world-{datetime.now():%Y%m%d-%H%M%S-%f}.sqlite3"
    _move(path, aside)
    try:
        _gather(path, aside)
        state = _settled_state(aside)
    except OSError:
        with contextlib.suppress(OSError):
            _put_back(aside, path)
        raise
    if state == "damaged":
        return aside
    _put_back(aside, path)
    if state == "held":
        raise world_held()
    raise FileNotFoundError("There is no damaged world of this id.")


def aside_state(world_id: str, paths: config.SQLitePaths) -> FileState | None:
    """The state of a world whose file is missing but was put aside; None when none was.

    A sound file goes back to its place first, and the answer is "healthy": a stop, or a refused
    move, left it here. Every file counts, not only the newest, since a removal takes them all.
    """

    path = world_catalog.world_db_path(world_id, paths=paths)
    try:
        asides = set_aside_files(world_id, paths)
        if not asides:
            return None
        _gather(path, asides[-1])
        states = [file_state(aside) for aside in asides]
        for aside, state in reversed(list(zip(asides, states, strict=True))):
            if state == "healthy":
                _put_back(aside, path)
                return "healthy"
    except OSError:
        return "held"
    return "held" if "held" in states else "damaged"


__all__ = ["NOTE_NAME", "aside_state", "evidence_folder", "put_aside", "set_aside_files"]
