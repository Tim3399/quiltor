"""Which map images a world database mentions, wherever it mentions them (D-781).

A sweep that deletes must not know a list of places that may refer to an image: a list goes
stale the day a new place appears. So every text of every table counts, and an image goes only
when its id stands nowhere. The ids are SHA-256 digests; nothing else looks like one by chance.
"""

from __future__ import annotations

import re
import sqlite3
from contextlib import closing
from pathlib import Path

from quiltor.application.place_maps import KeptCopyUnreadable
from quiltor.infrastructure.persistence.sqlite.connection import immutable_uri
from quiltor.infrastructure.persistence.sqlite.schema import holds_world

_IMAGE_ID = re.compile(r"[0-9a-f]{64}")
#: The images themselves; every other table may refer to one.
_IMAGE_TABLE = "place_map_images"
#: Where a saved document keeps a `mapImageId`. A new holder has to be added here, or a save that
#: drops its image does not start the 30 days anew; `test_map_image_sweep` compares the list.
DOCUMENT_TABLES = ("figures", "figure_settings", "manuscript_settings")


def _quoted(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def mentioned_ids(database: sqlite3.Connection) -> set[str]:
    """Every image id that stands in any text of `database`: places, trash and all the rest."""

    tables = [
        row[0]
        for row in database.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        if row[0] != _IMAGE_TABLE
    ]
    found: set[str] = set()
    for table in tables:
        for row in database.execute(f"SELECT * FROM {_quoted(table)}"):  # noqa: S608 - quoted name
            for value in tuple(row):
                if isinstance(value, bytes):
                    value = value.decode("utf-8", errors="replace")
                if isinstance(value, str):
                    found.update(_IMAGE_ID.findall(value))
    return found


def document_ids(database: sqlite3.Connection) -> set[str]:
    """The image ids the saved documents refer to. Cheap enough for every save: only rows that
    carry a reference are read, not the text of the chapters."""

    found: set[str] = set()
    for table in DOCUMENT_TABLES:
        for row in database.execute(
            f"SELECT extra_json FROM {table} WHERE instr(extra_json,'mapImageId')"  # noqa: S608
        ):
            found.update(_IMAGE_ID.findall(row[0]))
    return found


def ids_in_copy(copy: Path) -> set[str]:
    """The ids a finished copy of a world mentions; KeptCopyUnreadable when it cannot say."""

    try:
        with closing(sqlite3.connect(immutable_uri(copy), uri=True)) as database:
            if database.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
                raise KeptCopyUnreadable("A kept copy of the world is damaged.")
            if not holds_world(database):
                raise KeptCopyUnreadable("A kept copy holds no world.")
            return mentioned_ids(database)
    except (OSError, sqlite3.Error) as error:
        raise KeptCopyUnreadable("A kept copy of the world cannot be read.") from error


__all__ = ["DOCUMENT_TABLES", "document_ids", "ids_in_copy", "mentioned_ids"]
