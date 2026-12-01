"""Whether a copy of a world is worth keeping as a backup.

A damaged world that keeps being saved must not push its good backups out of the rotation
(T-439). What is checked is the finished copy, never the live file, and exactly what the
server does to hand the documents out: a world the author can open passes. Text that was
replaced by other valid text is beyond any check.
"""

from __future__ import annotations

import sqlite3
from contextlib import closing
from pathlib import Path
from typing import Literal

from quiltor.application.document_wire_v1 import encode_document_v1
from quiltor.infrastructure.persistence.sqlite import manuscript, story_world, storyboards

CopyHealth = Literal["ok", "damaged", "unknown"]
_DAMAGE_CODES = frozenset({sqlite3.SQLITE_CORRUPT, sqlite3.SQLITE_NOTADB})


def is_damage(error: BaseException) -> bool:
    """Whether a database error means the file itself is broken."""

    if not isinstance(error, sqlite3.Error):
        return False
    # Text that is not UTF-8 surfaces as an OperationalError without a code of its own.
    return (
        getattr(error, "sqlite_errorcode", 0) & 0xFF
    ) in _DAMAGE_CODES or "Could not decode to UTF-8" in str(error)


def copy_health(path: Path) -> CopyHealth:
    """Check a finished copy. "unknown" is a check that could not be made, not damage."""

    # immutable: nothing writes the copy, and no -wal/-shm may appear beside it.
    uri = f"{path.resolve().as_uri()}?mode=ro&immutable=1"
    try:
        with closing(sqlite3.connect(uri, uri=True)) as database:
            database.row_factory = sqlite3.Row
            if [row[0] for row in database.execute("PRAGMA quick_check")] != ["ok"]:
                return "damaged"
            encode_document_v1("manuscript", manuscript.load(conn=database))
            encode_document_v1("figures", story_world.load(conn=database))
            encode_document_v1("storyboards", storyboards.load(conn=database))
    except (sqlite3.Error, OSError) as error:
        return "damaged" if is_damage(error) else "unknown"
    except (ValueError, TypeError, KeyError):
        return "damaged"
    return "ok"


__all__ = ["CopyHealth", "copy_health", "is_damage"]
