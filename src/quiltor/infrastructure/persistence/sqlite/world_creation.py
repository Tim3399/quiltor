"""What a new world holds when it is made (T-431): its marks, its title, one empty chapter."""

from __future__ import annotations

import sqlite3
import uuid

from quiltor.infrastructure.persistence.sqlite import config

MAX_TITLE_LENGTH = 100


def populate_new_world(
    database: sqlite3.Connection,
    *,
    title: str,
    repository: str,
    owner_sub: str | None,
    preview_created_at: str = "",
) -> None:
    """What a new world holds: its marks, its title and one empty chapter. `title` and
    `repository` are already normalized."""
    if preview_created_at:
        database.executemany(
            "INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)",
            (
                (config.PREVIEW_KEY, preview_created_at),
                (config.ORIGIN_KEY, config.EXAMPLE_ORIGIN),
            ),
        )
    database.execute(
        "INSERT OR REPLACE INTO meta(key,value) VALUES('world_title',?)",
        (title,),
    )
    if repository:
        database.execute(
            "INSERT OR REPLACE INTO meta(key,value) VALUES('backup_endpoint',?)",
            (repository,),
        )
    if owner_sub is not None:
        database.execute(
            "INSERT OR REPLACE INTO meta(key,value) VALUES('owner_sub',?)",
            (owner_sub,),
        )
    chapter_id = uuid.uuid4().hex
    database.execute(
        "INSERT INTO chapters(id,position,title,body,note) VALUES(?,0,'','','')",
        (chapter_id,),
    )
    database.execute(
        """
        INSERT INTO manuscript_tree_items(
          id,parent_folder_id,kind,chapter_id,folder_id,position,extra_json
        ) VALUES(?,NULL,'chapter',?,NULL,0,'{}')
        """,
        (f"chapter:{chapter_id}", chapter_id),
    )


def free_title(title: str, taken: set[str]) -> str:
    """`title`, or `title (n)` with the smallest n >= 2 no other world has."""

    if title not in taken:
        return title
    number = 2
    while True:
        suffix = f" ({number})"
        candidate = title[: MAX_TITLE_LENGTH - len(suffix)].rstrip() + suffix
        if candidate not in taken:
            return candidate
        number += 1


__all__ = ["MAX_TITLE_LENGTH", "free_title", "populate_new_world"]
