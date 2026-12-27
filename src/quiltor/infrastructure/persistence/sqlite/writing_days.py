"""What was written stays counted when an older state of the world comes back (T-204, T-489)."""

from __future__ import annotations

import sqlite3
from pathlib import Path

from quiltor.domain.manuscript.writing_days import joined_writing
from quiltor.infrastructure.persistence.sqlite.codec import decode_extra, encode_extra
from quiltor.infrastructure.persistence.sqlite.connection import connection

_LOCKED = (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED)
_KEYS = ("writingDays", "writingGarden")
_READ = "SELECT extra_json FROM manuscript_settings WHERE id=1"


def _writing_of(target: Path) -> dict[str, object] | None:
    """The days and the garden of the world that is there; None where nothing can be read."""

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
    extra = decode_extra(row[0]) if row else {}
    if row and not extra and row[0].strip() != "{}":
        return None
    return {key: extra[key] for key in _KEYS if key in extra}


def carry_writing_days(staged: Path, target: Path) -> None:
    """Give the staged database the days and the garden of the world it is about to replace."""

    present = _writing_of(target)
    if present is None:
        return
    with connection(staged) as database:
        row = database.execute(_READ).fetchone()
        extra = decode_extra(row[0]) if row else {}
        joined = joined_writing(present, extra)
        if all(extra.get(key) == joined.get(key) for key in _KEYS):
            return
        for key in _KEYS:
            extra.pop(key, None)
        extra.update(joined)
        database.execute(
            """
            INSERT INTO manuscript_settings(id,words_json,characters_json,extra_json)
            VALUES(1,'[]','[]',?)
            ON CONFLICT(id) DO UPDATE SET extra_json=excluded.extra_json
            """,
            (encode_extra(extra, set()),),
        )


__all__ = ["carry_writing_days"]
