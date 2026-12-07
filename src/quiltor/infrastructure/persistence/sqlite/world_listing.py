"""Reading a world's list entry without changing its file (D-587).

Listing opens every world, the damaged ones among them. A connection that may write folds a
pending log into the file when it closes and removes the log, which changes the evidence of a
damaged world before anyone has set it aside. This read is read-only: it still sees what the
log holds, and leaves the file and the log as they are.
"""

from __future__ import annotations

import sqlite3
from pathlib import Path

from quiltor.infrastructure.persistence.sqlite.connection import (
    has_database_header,
    immutable_uri,
)


def read_only_uri(path: Path) -> str:
    """Read-only, but not immutable: a pending log is still read."""

    return immutable_uri(path).replace("&immutable=1", "")


def listed_meta(path: Path, keys: tuple[str, ...]) -> dict[str, str]:
    """The `meta` values of a world; FileNotFoundError when the file holds no world."""

    # Opening an empty file turns it into an empty database (T-439); it holds no world.
    if path.stat().st_size == 0:
        raise FileNotFoundError("This world does not exist.")
    if not has_database_header(path):
        raise sqlite3.DatabaseError("file is not a database")
    placeholders = ",".join("?" for _ in keys)
    try:
        database = sqlite3.connect(read_only_uri(path), uri=True, timeout=15)
    except sqlite3.OperationalError as error:
        raise FileNotFoundError("This world does not exist.") from error
    try:
        return dict(
            database.execute(
                f"SELECT key,value FROM meta WHERE key IN ({placeholders})",  # noqa: S608
                keys,
            ).fetchall()
        )
    except sqlite3.OperationalError as error:
        if "no such table: meta" in str(error):
            raise FileNotFoundError("This world does not exist.") from error
        raise
    finally:
        database.close()
