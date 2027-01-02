"""Content-addressed storage for the images a place's maps are drawn on."""

from __future__ import annotations

import hashlib
import sqlite3
from collections.abc import Iterable
from datetime import datetime
from pathlib import Path

from quiltor.application.place_maps import MapImage, MapImageContent
from quiltor.domain.story_world.place_map_image import ImageFormat
from quiltor.infrastructure.persistence.sqlite.connection import connect, connection
from quiltor.infrastructure.persistence.sqlite.map_image_references import (
    document_ids,
    mentioned_ids,
)

#: Since when this world notes in `created_at` when an image was dropped (D-781).
_WATCHED_KEY = "map_images_watched_since"


def digest(payload: bytes) -> str:
    """The id an image is stored under: the lowercase SHA-256 of its bytes."""

    return hashlib.sha256(payload).hexdigest()


def _now() -> str:
    """With its zone: a synchronized world carries the time to another device."""

    return datetime.now().astimezone().isoformat()


def store(
    payload: bytes,
    image_format: ImageFormat,
    db_path: Path | None = None,
) -> MapImage:
    """Keep `payload`, or recognise that it is already kept.

    Storing is idempotent because the id is the digest: dropping the same map
    onto two places costs one row, and a repeated upload after a failed save
    cannot leave a second copy behind. The repeat only starts the grace period
    anew: `created_at` is when the image was last stored, or dropped by a save.
    """

    image_id = digest(payload)
    with connection(db_path) as database:
        database.execute(
            """
            INSERT INTO place_map_images(id,mime,width,height,byte_size,created_at,data)
            VALUES(?,?,?,?,?,?,?)
            ON CONFLICT(id) DO UPDATE SET created_at=excluded.created_at
            """,
            (
                image_id,
                image_format.mime,
                image_format.width,
                image_format.height,
                len(payload),
                _now(),
                payload,
            ),
        )
    return MapImage(
        id=image_id,
        mime=image_format.mime,
        width=image_format.width,
        height=image_format.height,
        byte_size=len(payload),
    )


def content(image_id: str, db_path: Path | None = None) -> MapImageContent | None:
    database = connect(db_path)
    try:
        row = database.execute(
            "SELECT mime,data FROM place_map_images WHERE id=?", (image_id,)
        ).fetchone()
    finally:
        database.close()
    if row is None:
        return None
    return MapImageContent(id=image_id, mime=row[0], data=bytes(row[1]))


def dimensions(ids: Iterable[str], db_path: Path | None = None) -> dict[str, tuple[int, int]]:
    """The pixel size of every stored image among `ids`, in one query."""

    wanted = sorted(set(ids))
    if not wanted:
        return {}
    placeholders = ",".join("?" * len(wanted))
    database = connect(db_path)
    try:
        rows = database.execute(
            f"SELECT id,width,height FROM place_map_images WHERE id IN ({placeholders})",  # noqa: S608 - only "?" placeholders are joined in
            wanted,
        ).fetchall()
    finally:
        database.close()
    return {row[0]: (row[1], row[2]) for row in rows}


def catalog(db_path: Path | None = None) -> list[MapImage]:
    """Every stored image, without its bytes."""

    database = connect(db_path)
    try:
        rows = database.execute(
            "SELECT id,mime,width,height,byte_size FROM place_map_images ORDER BY created_at,id"
        ).fetchall()
    finally:
        database.close()
    return [
        MapImage(id=row[0], mime=row[1], width=row[2], height=row[3], byte_size=row[4])
        for row in rows
    ]


def note_dropped(database: sqlite3.Connection, dropped: set[str]) -> None:
    """Restart the grace period of images a save has just stopped referring to."""

    moment = _now()
    database.executemany(
        "UPDATE place_map_images SET created_at=? WHERE id=?",
        [(moment, image_id) for image_id in sorted(dropped)],
    )


def _moment(text: str) -> datetime | None:
    """A stored time; without a zone it is local. None when it is not a time."""

    try:
        return datetime.fromisoformat(text).astimezone()
    except (OverflowError, ValueError):
        return None


def _watched_since(database: sqlite3.Connection) -> datetime | None:
    """Since when the times in this database count; None when they do not yet.

    Versions before 3.27 did not note when an image was dropped, and a restored version
    carries the times of the past: neither may shorten the grace period.
    """

    values = dict(
        database.execute(
            "SELECT key,value FROM meta WHERE key IN (?,'last_restore_at')", (_WATCHED_KEY,)
        ).fetchall()
    )
    watched = _moment(values.get(_WATCHED_KEY, ""))
    restored = values.get("last_restore_at", "")
    if watched is None or not restored:
        return watched
    moment = _moment(restored)
    return None if moment is None else max(watched, moment)


def _due(database: sqlite3.Connection, since: datetime) -> set[str]:
    """Images nothing in this world refers to, and nothing has since `since` or longer."""

    watched = _watched_since(database)
    if watched is None or watched > since:
        return set()
    old = {
        row[0]
        for row in database.execute("SELECT id,created_at FROM place_map_images")
        if (moment := _moment(row[1])) is not None and moment <= since
    }
    # The full look reads every text of the world; most openings end at the cheap one.
    if old:
        old -= document_ids(database)
    if old:
        old -= mentioned_ids(database)
    return old


def unreferenced(database_path: Path, *, since: datetime, now: datetime) -> set[str]:
    """`_due`; the first look at a world with an unused image only starts its grace period."""

    with connection(database_path, must_exist=True) as database:
        if _watched_since(database) is None:
            stored = {row[0] for row in database.execute("SELECT id FROM place_map_images")}
            if stored - document_ids(database):
                database.execute(
                    "INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)",
                    (_WATCHED_KEY, now.isoformat()),
                )
            return set()
        return _due(database, since)


def prune_unreferenced(candidates: set[str], database_path: Path, *, since: datetime) -> int:
    """Delete those of `candidates` this world still does not refer to.

    The look and the deletion are one transaction, so a save in between is either seen here or
    comes after.
    """

    with connection(database_path, must_exist=True) as database:
        database.execute("BEGIN IMMEDIATE")
        doomed = sorted(candidates & _due(database, since))
        database.executemany(
            "DELETE FROM place_map_images WHERE id=?", [(image_id,) for image_id in doomed]
        )
    return len(doomed)


__all__ = [
    "catalog",
    "content",
    "digest",
    "dimensions",
    "note_dropped",
    "prune_unreferenced",
    "store",
    "unreferenced",
]
