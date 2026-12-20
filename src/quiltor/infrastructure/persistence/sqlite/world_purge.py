"""The permanent removal of a world in the trash, in the order that survives a stop (T-435).

The world is marked, its write-ahead log is folded into the database, what an unfinished restore
left goes, the folders and migration copies go, and the database goes last. Whatever ends the call before the end leaves the world in
the trash with all of its text; the same call finishes the job, and restoring says it was begun.
The marks, the listing and the restoring are in `world_catalog`.
"""

from __future__ import annotations

import contextlib
import errno
import json
import sqlite3
from pathlib import Path

from quiltor.application.errors import InvalidWorldId
from quiltor.infrastructure.persistence.sqlite import config, world_catalog
from quiltor.infrastructure.persistence.sqlite.connection import connect
from quiltor.infrastructure.persistence.sqlite.purge_mark import (
    PURGE_STARTED_KEY,
    purge_marker_fits,
)
from quiltor.infrastructure.persistence.sqlite.restore_leftovers import (
    LeftoverBusy,
    remove_restore_leftovers,
)

# How long a lock held by someone else is waited for while the application lock is held for a
# permanent removal: a request behind it must not stand still for the 15 s a save may wait.
_PURGE_WAIT_SECONDS = 2.0


def purge_world(
    world_id: str,
    owner_sub: str | None = None,
    *,
    paths: config.SQLitePaths,
    wait: float | None = None,
    deleted_at: str | None = None,
) -> bool:
    """Permanently remove a trashed world and all of its local resources.

    A world that is already gone is where the caller wanted it: returns False. A world that
    is alive (not in the trash) is never removed here and stays a ValueError.

    The order is what makes a removal that stops halfway harmless (T-435): the world is marked,
    its write-ahead log is folded into the database, then the folders and migration copies go,
    and the database goes last. Whatever ends the call before the end leaves the world in the
    trash with all of its text; the same call finishes the job, and restoring says it was begun.

    `deleted_at` names the trash entry the caller means (D-410). A request that arrives after the
    world was restored, or restored and trashed again, finds that entry gone and changes nothing:
    returns False. Without it (an older client) any trash entry of the world is meant.
    """

    wait = _PURGE_WAIT_SECONDS if wait is None else wait
    if not world_catalog.WORLD_ID_RE.fullmatch(world_id):
        raise InvalidWorldId("Invalid world identifier.")
    if not world_catalog.world_db_path(world_id, paths=paths).exists():
        return False
    expected = deleted_at or None
    if expected is not None:
        world_catalog.require_owner(world_id, owner_sub, paths=paths)
        if not world_catalog._is_trashed(world_catalog.world_db_path(world_id, paths=paths)):
            return False
    path = world_catalog._require_trashed_world(world_id, owner_sub, paths=paths)
    fresh = _mark_purge_started(world_id, path, wait, expected)
    if fresh is None:
        return False
    # What an unfinished restore of v3.26.2 left is found through the history, so it goes before
    # the history does; a leftover that cannot go stops the call while the history is still there.
    try:
        remove_restore_leftovers(world_id, paths=paths, retry=world_catalog._retry_while_held)
    except LeftoverBusy as error:
        if fresh and not error.removed_any:
            _take_mark_back(path, wait)
        raise
    world_catalog._purge_restore_orphans(world_id, paths=paths)
    world_catalog._remove_world_folders(world_id, paths=paths)
    world_catalog._purge_migration_copies(world_id, paths=paths)
    _check_still_in_the_trash(world_id, path, wait)
    world_catalog._remove_database_files(path)
    return True


def _busy(error: sqlite3.OperationalError) -> OSError | None:
    """A lock someone else holds, as the 503 "busy" the API knows; None for any other error."""

    if "locked" in str(error) or "busy" in str(error):
        return OSError(errno.EBUSY, "The database of this world is in use.")
    return None


def _mark_purge_started(
    world_id: str, path: Path, wait: float, expected: str | None = None
) -> bool | None:
    """Step 1 and 2: the mark, committed, and the log folded into the database.

    Returns whether this call set the mark; None when the world is not in the trash as the
    entry `expected` (D-410), and then nothing is written. Read and mark are one transaction, so
    no restore comes in between (F-441-4).

    The fold is a condition of "the text is whole": without it the newest text can sit only in
    the `-wal` file, which is removed before the database. If it cannot be done (a reader holds
    the log) nothing has been removed by this call, the mark is taken back if this call set it
    and the call answers "busy". A mark an earlier call left stays: it may have removed something.
    """

    try:
        with contextlib.closing(connect(path, must_exist=True, timeout=wait)) as database:
            database.execute("BEGIN IMMEDIATE")
            row = database.execute("SELECT value FROM meta WHERE key='deleted_at'").fetchone()
            deleted_at = row[0] if row and row[0] else ""
            if expected is not None and deleted_at != expected:
                database.rollback()
                return None
            earlier = database.execute(
                "SELECT value FROM meta WHERE key=?", (PURGE_STARTED_KEY,)
            ).fetchone()
            # A mark an earlier call left stays whatever this call does: something may be gone.
            fresh = not purge_marker_fits(world_id, deleted_at, earlier[0] if earlier else None)
            mark = json.dumps({"id": world_id, "deletedAt": deleted_at})
            database.execute(
                "INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)",
                (PURGE_STARTED_KEY, mark),
            )
            database.commit()
            if _fold_log(database):
                if fresh:
                    database.execute("DELETE FROM meta WHERE key=?", (PURGE_STARTED_KEY,))
                    database.commit()
                raise OSError(errno.EBUSY, "The database of this world is in use.")
            return fresh
    except sqlite3.OperationalError as error:
        busy = _busy(error)
        if busy is None:
            raise
        raise busy from error


def _take_mark_back(path: Path, wait: float) -> None:
    """Nothing was removed by the call that set the mark: the world is only in the trash again."""

    with contextlib.closing(connect(path, must_exist=True, timeout=wait)) as database:
        database.execute("DELETE FROM meta WHERE key=?", (PURGE_STARTED_KEY,))
        database.commit()


def _fold_log(database: sqlite3.Connection) -> bool:
    """Fold the write-ahead log into the database and empty it; True when a reader kept it."""

    return bool(database.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0])


def _check_still_in_the_trash(world_id: str, path: Path, wait: float) -> None:
    """Step 4: another process may have restored the world while the folders were removed.

    Then the database stays, with its text, and this call ends as "busy". The window that is
    left (between this check and the removal) is a few milliseconds.
    """

    try:
        with contextlib.closing(connect(path, must_exist=True, timeout=wait)) as database:
            database.execute("BEGIN IMMEDIATE")
            rows = dict(
                database.execute(
                    "SELECT key,value FROM meta WHERE key IN ('deleted_at', ?)",
                    (PURGE_STARTED_KEY,),
                ).fetchall()
            )
            database.rollback()
    except sqlite3.OperationalError as error:
        busy = _busy(error)
        if busy is None:
            raise
        raise busy from error
    deleted_at = rows.get("deleted_at") or ""
    if not deleted_at or not purge_marker_fits(world_id, deleted_at, rows.get(PURGE_STARTED_KEY)):
        raise OSError(errno.EBUSY, "This world was restored while it was being removed.")


__all__ = ["purge_world"]
