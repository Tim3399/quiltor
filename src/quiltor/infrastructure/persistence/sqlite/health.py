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
from typing import cast

from quiltor.application.backups.types import CopyCheck
from quiltor.application.document_wire_v1 import DocumentKind, encode_document_v1
from quiltor.infrastructure.persistence.sqlite import manuscript, story_world, storyboards
from quiltor.infrastructure.persistence.sqlite.connection import immutable_uri

_DAMAGE_CODES = frozenset({sqlite3.SQLITE_CORRUPT, sqlite3.SQLITE_NOTADB})


def is_damage(error: BaseException) -> bool:
    """Whether a database error means the file itself is broken."""

    if not isinstance(error, sqlite3.Error):
        return False
    # Text that is not UTF-8 surfaces as an OperationalError without a code of its own.
    return (
        getattr(error, "sqlite_errorcode", 0) & 0xFF
    ) in _DAMAGE_CODES or "Could not decode to UTF-8" in str(error)


def check_copy(path: Path) -> CopyCheck:
    """Check a finished copy. "unknown" is a check that could not be made, not damage.

    The reason names the step that failed, never what the world holds.
    """

    step = "open"
    try:
        with closing(sqlite3.connect(immutable_uri(path), uri=True)) as database:
            database.row_factory = sqlite3.Row
            step = "quick_check"
            if [row[0] for row in database.execute("PRAGMA quick_check")] != ["ok"]:
                return CopyCheck("damaged", step)
            for step, load in (
                ("manuscript", manuscript.load),
                ("figures", story_world.load),
                ("storyboards", storyboards.load),
            ):
                encode_document_v1(cast(DocumentKind, step), load(conn=database))
    except (sqlite3.Error, OSError) as error:
        return CopyCheck("damaged" if is_damage(error) else "unknown", step, error)
    except (ValueError, TypeError, KeyError) as error:
        return CopyCheck("damaged", step, error)
    return CopyCheck("ok")


__all__ = ["check_copy", "is_damage"]
