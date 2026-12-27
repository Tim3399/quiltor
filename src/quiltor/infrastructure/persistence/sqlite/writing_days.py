"""What was written stays counted when an older state of the world comes back (T-204)."""

from __future__ import annotations

import sqlite3
from pathlib import Path

from quiltor.domain.manuscript.writing_days import joined_writing_days
from quiltor.infrastructure.persistence.sqlite.codec import decode_extra, encode_extra
from quiltor.infrastructure.persistence.sqlite.connection import connection

_LOCKED = (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED)
_KEY = "writingDays"
_READ = "SELECT extra_json FROM manuscript_settings WHERE id=1"


def _days_of(target: Path) -> object:
    """The writing days of the world that is there; None where nothing can be read."""

    if not target.is_file() or target.stat().st_size == 0:
        return None
    try:
        with connection(target, must_exist=True) as opened:
            row = opened.execute(_READ).fetchone()
    except sqlite3.DatabaseError as error:
        # A lock passes. Anything else says that these days cannot be read, now or later, and
        # then those of the restored state count: a restore must not fail because of them.
        if (getattr(error, "sqlite_errorcode", 0) & 0xFF) in _LOCKED:
            raise
        return None
    return decode_extra(row[0]).get(_KEY) if row else None


def carry_writing_days(staged: Path, target: Path) -> None:
    """Give the staged database the days of the world it is about to replace."""

    present = _days_of(target)
    if not present:
        return
    with connection(staged) as database:
        row = database.execute(_READ).fetchone()
        extra = decode_extra(row[0]) if row else {}
        days = joined_writing_days(present, extra.get(_KEY))
        if not days:
            return
        extra[_KEY] = days
        database.execute(
            """
            INSERT INTO manuscript_settings(id,words_json,characters_json,extra_json)
            VALUES(1,'[]','[]',?)
            ON CONFLICT(id) DO UPDATE SET extra_json=excluded.extra_json
            """,
            (encode_extra(extra, set()),),
        )


__all__ = ["carry_writing_days"]
