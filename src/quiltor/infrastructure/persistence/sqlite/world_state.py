"""Whether a world's file is sound, broken, or cannot be judged right now (T-522).

Another program may hold a healthy file for a moment: a virus scanner, a sync client. What could
not be read is never called broken, because a broken world may be replaced and removed.
"""

from __future__ import annotations

import contextlib
import errno
import sqlite3
from pathlib import Path
from typing import Literal

from quiltor.infrastructure.persistence.sqlite.connection import (
    has_database_header,
    has_log,
    immutable_uri,
    read_only_uri,
)
from quiltor.infrastructure.persistence.sqlite.health import is_damage

FileState = Literal["healthy", "damaged", "held"]


def world_held() -> OSError:
    """The 503 "busy" the API knows (storage.locked): the caller may try again."""

    return OSError(errno.EBUSY, "The file of this world is in use by another program.")


def file_state(path: Path) -> FileState:
    """What reading `path` says; FileNotFoundError when there is no such file.

    "held" is every file that gives no answer. A file that is broken on its own but has a log is
    read again with it: a stop while the log was written back leaves exactly that, and SQLite
    reads such a world whole. Nothing here writes: the file and its log may be evidence.
    """

    try:
        if path.stat().st_size == 0:
            return "damaged"
        state: FileState = _read(immutable_uri(path)) if has_database_header(path) else "damaged"
        if state == "damaged" and has_log(path):
            state = _read(read_only_uri(path))
    except FileNotFoundError:
        raise
    except OSError:
        return "held"
    return state


def _read(uri: str) -> FileState:
    try:
        with contextlib.closing(sqlite3.connect(uri, uri=True, timeout=1)) as database:
            database.execute("SELECT value FROM meta WHERE key='owner_sub'").fetchone()
    except sqlite3.Error as error:
        if is_damage(error):
            return "damaged"
        # A sound database that holds no world is nothing to repair or to remove as broken.
        return "healthy" if "no such table" in str(error) else "held"
    return "healthy"


__all__ = ["FileState", "file_state", "world_held"]
