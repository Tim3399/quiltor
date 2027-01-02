"""Changing the title of a world, and keeping it when an older state comes back (T-655)."""

from __future__ import annotations

import sqlite3
from pathlib import Path

from quiltor.infrastructure.persistence.sqlite import config
from quiltor.infrastructure.persistence.sqlite.connection import connection

_LOCKED = (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED)
_READ = "SELECT value FROM meta WHERE key='world_title'"
_WRITE = "INSERT OR REPLACE INTO meta(key,value) VALUES('world_title',?)"


def write_title(database: sqlite3.Connection, title: str) -> None:
    """Give an opened world its normalized title. No document and no revision changes, so a
    window that still shows the old title goes on saving. A renamed preview of the example
    world is the author's own from then on."""

    database.execute("BEGIN IMMEDIATE")
    trashed = database.execute("SELECT value FROM meta WHERE key='deleted_at'").fetchone()
    if trashed and trashed[0]:
        raise FileNotFoundError("This world does not exist.")
    database.execute(_WRITE, (title,))
    database.execute("DELETE FROM meta WHERE key=?", (config.PREVIEW_KEY,))


def carry_title(staged: Path, target: Path) -> None:
    """Give the staged database the title of the world it is about to replace: an older state
    of the text does not take a rename back. Without a readable title there, its own stays."""

    if not target.is_file() or target.stat().st_size == 0:
        return
    try:
        with connection(target, must_exist=True) as present:
            row = present.execute(_READ).fetchone()
    except sqlite3.DatabaseError as error:
        if (getattr(error, "sqlite_errorcode", 0) & 0xFF) in _LOCKED:
            raise
        return
    if row and row[0]:
        with connection(staged) as database:
            database.execute(_WRITE, (row[0],))


__all__ = ["carry_title", "write_title"]
