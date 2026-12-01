"""SQLite-backed world catalogue and ownership metadata."""

from __future__ import annotations

import contextlib
import errno
import json
import re
import shutil
import sqlite3
import time
import uuid
from collections.abc import Callable, Iterator
from datetime import datetime, timedelta
from pathlib import Path

from quiltor.application.worlds.types import WorldRestore
from quiltor.infrastructure.persistence.sqlite import config
from quiltor.infrastructure.persistence.sqlite.connection import connect, connection
from quiltor.infrastructure.persistence.sqlite.schema import initialize

# World ids are uuid.uuid4().hex: lowercase hexadecimal, exactly 32 chars.
WORLD_ID_RE = re.compile(r"[0-9a-f]{32}")
# Where a world came from (T-214, D-127 addendum). Set when a preview of the example world is
# made and never removed; a world without the key is the user's own.
ORIGIN_KEY = "origin"
EXAMPLE_ORIGIN = "example"
# An unchanged preview left behind (a crash, a lost beacon) is removed after this long (F20).
PREVIEW_LIFETIME = timedelta(hours=24)
MAX_TITLE_LENGTH = 100
# Set when a permanent removal begins, so that one that stopped halfway can be told from a world
# that was only put in the trash. It names the world and the moment it went to the trash; a
# value that does not fit the database it sits in counts for nothing (T-435).
PURGE_STARTED_KEY = "purge_started"
_LISTED_KEYS = (
    "world_title",
    "backup_endpoint",
    "owner_sub",
    "deleted_at",
    ORIGIN_KEY,
    PURGE_STARTED_KEY,
)
# How long a lock held by someone else is waited for while the application lock is held for a
# permanent removal: a request behind it must not stand still for the 15 s a save may wait.
_PURGE_WAIT_SECONDS = 2.0


def world_db_path(world_id: str, *, paths: config.SQLitePaths) -> Path:
    return paths.worlds / f"{world_id}.sqlite3"


# A file another handle still holds open cannot be removed on Windows; the handle is usually
# a request that is about to finish (the page's own beacon, a read in flight). These waits add
# up to about 1.5 s, which is longer than any such request takes and short enough to answer.
_REMOVE_RETRY_DELAYS = (0.05, 0.1, 0.2, 0.4, 0.8)


@contextlib.contextmanager
def _open_existing(path: Path) -> Iterator[sqlite3.Connection]:
    """A world's database, never made on the way: a missing one, or one that holds no world
    (a file removed or half-removed meanwhile), is FileNotFoundError."""

    try:
        with connection(path, must_exist=True) as database:
            yield database
    except sqlite3.OperationalError as error:
        message = str(error)
        if "unable to open database file" in message or "no such table: meta" in message:
            raise FileNotFoundError("This world does not exist.") from error
        raise


# For the request bookkeeping next door (world_request): the same never-making read.
open_existing = _open_existing


def get_world_owner(world_id: str, *, paths: config.SQLitePaths) -> str | None:
    """The owner of a world, or None when there is no such world (any more).

    A world that exists but cannot be read raises the sqlite error: that is a storage
    failure, and it must not be mistaken for a world that belongs to somebody else.
    """

    path = world_db_path(world_id, paths=paths)
    if not path.exists():
        return None
    try:
        with _open_existing(path) as database:
            row = database.execute("SELECT value FROM meta WHERE key='owner_sub'").fetchone()
    except FileNotFoundError:
        return None
    return row[0] if row and row[0] else config.LOCAL_OWNER


def _require_owner(world_id: str, owner_sub: str | None, *, paths: config.SQLitePaths) -> None:
    owner = get_world_owner(world_id, paths=paths)
    if owner is None:
        raise FileNotFoundError("This world does not exist.")
    if owner_sub is not None and owner != owner_sub:
        raise PermissionError("This world belongs to a different account.")


def list_worlds(
    owner_sub: str | None = None,
    *,
    paths: config.SQLitePaths,
    deleted: bool = False,
    preview: bool | None = False,
) -> list[dict[str, str]]:
    """The caller's worlds, the user's own first and those from the example world after.

    `preview` picks the previews of the example world: False (the world list, the trash, MCP)
    leaves them out, True gives only them (the cleanup), None gives both (opening a world by
    its id, which must find a preview too).
    """
    paths.worlds.mkdir(parents=True, exist_ok=True)
    candidates = [
        (path.stem, path)
        for path in sorted(paths.worlds.glob("*.sqlite3"))
        if WORLD_ID_RE.fullmatch(path.stem)
    ]
    result = []
    for world_id, path in candidates:
        if not path.exists():
            continue
        # Another request may remove a world while this one lists them -- a discarded preview,
        # a purge. That world is simply no longer listed; it must neither be made again as an
        # empty file nor take the other worlds down with it (T-234: opening a world looks it up
        # here, and a neighbour vanishing mid-list made the open answer 404).
        try:
            with _open_existing(path) as database:
                meta = dict(
                    database.execute(
                        "SELECT key,value FROM meta WHERE key IN (?,?,?,?,?,?,?)",
                        (*_LISTED_KEYS, config.PREVIEW_KEY),
                    ).fetchall()
                )
            updated = datetime.fromtimestamp(path.stat().st_mtime).isoformat()
        except (FileNotFoundError, sqlite3.Error):
            continue
        if owner_sub is not None and (meta.get("owner_sub") or config.LOCAL_OWNER) != owner_sub:
            continue
        deleted_at = meta.get("deleted_at") or ""
        if bool(deleted_at) != deleted:
            continue
        preview_created_at = meta.get(config.PREVIEW_KEY) or ""
        if preview is not None and bool(preview_created_at) != preview:
            continue
        origin = meta.get(ORIGIN_KEY) or ""
        purge_started = bool(deleted_at) and purge_marker_fits(
            world_id, deleted_at, meta.get(PURGE_STARTED_KEY)
        )
        result.append(
            {
                "id": world_id,
                "title": meta.get("world_title") or world_id,
                "backupUrl": meta.get("backup_endpoint") or "",
                "updated": updated,
                **({"deletedAt": deleted_at} if deleted_at else {}),
                **({"origin": origin} if origin else {}),
                **({"purgeStarted": True} if purge_started else {}),
                **({"previewCreatedAt": preview_created_at} if preview_created_at else {}),
            }
        )
    # Stable: the order within each group stays the one the files have.
    result.sort(key=lambda world: world.get("origin") == EXAMPLE_ORIGIN)
    return result


def normalize_backup_url(value: str) -> str:
    """Accept HTTPS endpoints and explicit HTTP loopback development endpoints."""

    url = value.strip().removesuffix("/")
    if not url:
        return ""
    match = re.fullmatch(
        r"(https?)://([A-Za-z0-9.-]+)(?::(\d+))?(/[A-Za-z0-9_./-]*)?",
        url,
    )
    if not match:
        raise ValueError("Enter a valid backup endpoint URL, e.g. https://backup.example.com")
    scheme, host = match.group(1), match.group(2)
    if scheme == "http" and host not in ("localhost", "127.0.0.1", "::1"):
        raise ValueError("Use https:// for a remote backup endpoint.")
    return url


def normalize_create_arguments(title: str, backup_url: str) -> tuple[str, str]:
    """The title and sync target a new world is made with, or ValueError."""
    clean = " ".join(title.split()).strip()
    if not clean or len(clean) > MAX_TITLE_LENGTH:
        raise ValueError("The world title must contain between 1 and 100 characters.")
    return clean, normalize_backup_url(backup_url)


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
                (ORIGIN_KEY, EXAMPLE_ORIGIN),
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


def create_world(
    title: str,
    backup_url: str = "",
    owner_sub: str | None = None,
    *,
    paths: config.SQLitePaths,
    preview: bool = False,
) -> dict[str, str]:
    """Make a world. With `preview` it is a preview of the example world: hidden from the
    list and marked as coming from the example world, both written before anything else so
    the world is never listed unmarked."""
    clean, repository = normalize_create_arguments(title, backup_url)
    paths.worlds.mkdir(parents=True, exist_ok=True)
    world_id = uuid.uuid4().hex
    path = world_db_path(world_id, paths=paths)
    initialize(path)
    created_at = datetime.now().astimezone().isoformat() if preview else ""
    with connection(path) as database:
        populate_new_world(
            database,
            title=clean,
            repository=repository,
            owner_sub=owner_sub,
            preview_created_at=created_at,
        )
    return {
        "id": world_id,
        "title": clean,
        "backupUrl": repository,
        "updated": datetime.now().isoformat(),
        **({"origin": EXAMPLE_ORIGIN, "previewCreatedAt": created_at} if preview else {}),
    }


def set_backup_url(
    world_id: str,
    backup_url: str,
    *,
    paths: config.SQLitePaths,
) -> str:
    """Store a world's own sync target; an empty value removes it.

    Returns the stored, normalized value. The caller has already resolved the
    world for its owner, so no ownership check happens here.
    """

    if not WORLD_ID_RE.fullmatch(world_id):
        raise ValueError("Invalid world identifier.")
    path = world_db_path(world_id, paths=paths)
    if not path.exists():
        raise FileNotFoundError("This world does not exist.")
    repository = normalize_backup_url(backup_url)
    with connection(path) as database:
        if repository:
            database.execute(
                "INSERT OR REPLACE INTO meta(key,value) VALUES('backup_endpoint',?)",
                (repository,),
            )
        else:
            database.execute("DELETE FROM meta WHERE key='backup_endpoint'")
    return repository


def delete_world(
    world_id: str,
    owner_sub: str | None = None,
    *,
    paths: config.SQLitePaths,
) -> bool:
    """Move a world to its owner's persistent trash.

    A preview of the example world is discarded instead: it holds none of the author's work,
    and in the trash it would be listed nowhere and never swept.

    The goal is a state, not a step (T-431): a world that is already in the trash, or already
    gone, is where the caller wanted it. Returns whether this call changed anything; an
    answer lost on the way back must not turn the repeat into an error. Nothing is written
    then, so no revision moves a second time.
    """

    if not WORLD_ID_RE.fullmatch(world_id):
        raise ValueError("Invalid world identifier.")
    path = world_db_path(world_id, paths=paths)
    if not path.exists():
        return False
    _require_owner(world_id, owner_sub, paths=paths)
    if _preview_created_at(path):
        _remove_world_files(world_id, path, paths=paths)
        return True
    with _open_existing(path) as database:
        deleted_row = database.execute("SELECT value FROM meta WHERE key='deleted_at'").fetchone()
        if deleted_row and deleted_row[0]:
            return False
        database.execute(
            "INSERT OR REPLACE INTO meta(key,value) VALUES('deleted_at',?)",
            (datetime.now().astimezone().isoformat(),),
        )
        _advance_document_revisions(database)
    return True


def restore_world(
    world_id: str,
    owner_sub: str | None = None,
    *,
    paths: config.SQLitePaths,
) -> WorldRestore:
    """Restore a trashed world without changing its identity or resources.

    A world that is not in the trash is already restored: nothing changed, nothing written. A
    world that is gone for good stays FileNotFoundError, because it cannot come back.

    `purge_interrupted` is true for the call that took a begun permanent removal back: the
    mark goes in the same transaction as the trash mark, so exactly one call can say so.
    """

    path = _require_world(world_id, owner_sub, paths=paths)
    with connection(path) as database:
        row = database.execute("SELECT value FROM meta WHERE key='deleted_at'").fetchone()
        deleted_at = row[0] if row and row[0] else ""
        if not deleted_at:
            return WorldRestore(False)
        marker = database.execute(
            "SELECT value FROM meta WHERE key=?", (PURGE_STARTED_KEY,)
        ).fetchone()
        interrupted = purge_marker_fits(world_id, deleted_at, marker[0] if marker else None)
        database.execute("DELETE FROM meta WHERE key='deleted_at'")
        database.execute("DELETE FROM meta WHERE key=?", (PURGE_STARTED_KEY,))
        _advance_document_revisions(database)
    return WorldRestore(True, interrupted)


def purge_marker_fits(world_id: str, deleted_at: str, value: str | None) -> bool:
    """Whether a purge mark belongs to this world in the trash as it went there.

    A mark that names another id (a database copied from another world) or another moment (the
    world was restored by a version that does not know the mark, and trashed again) counts for
    nothing.
    """

    if not value:
        return False
    try:
        mark = json.loads(value)
    except ValueError:
        return False
    return (
        isinstance(mark, dict)
        and mark.get("id") == world_id
        and mark.get("deletedAt") == deleted_at
    )


def purge_world(
    world_id: str,
    owner_sub: str | None = None,
    *,
    paths: config.SQLitePaths,
    wait: float = _PURGE_WAIT_SECONDS,
) -> bool:
    """Permanently remove a trashed world and all of its local resources.

    A world that is already gone is where the caller wanted it: returns False. A world that
    is alive (not in the trash) is never removed here and stays a ValueError.

    The order is what makes a removal that stops halfway harmless (T-435): the world is marked,
    its write-ahead log is folded into the database, then the folders and migration copies go,
    and the database goes last. Whatever ends the call before the end leaves the world in the
    trash with all of its text; the same call finishes the job, and restoring says it was begun.
    """

    if not WORLD_ID_RE.fullmatch(world_id):
        raise ValueError("Invalid world identifier.")
    if not world_db_path(world_id, paths=paths).exists():
        return False
    path = _require_trashed_world(world_id, owner_sub, paths=paths)
    _mark_purge_started(world_id, path, wait)
    _remove_world_folders(world_id, paths=paths)
    _purge_migration_copies(world_id, paths=paths)
    _check_still_in_the_trash(world_id, path, wait)
    _remove_database_files(path)
    return True


def _busy(error: sqlite3.OperationalError) -> OSError | None:
    """A lock someone else holds, as the 503 "busy" the API knows; None for any other error."""

    if "locked" in str(error) or "busy" in str(error):
        return OSError(errno.EBUSY, "The database of this world is in use.")
    return None


def _mark_purge_started(world_id: str, path: Path, wait: float) -> None:
    """Step 1 and 2: the mark, committed, and the log folded into the database.

    The fold is a condition of "the text is whole": without it the newest text can sit only in
    the `-wal` file, which is removed before the database. If it cannot be done (a reader holds
    the log) nothing has been removed by this call, the mark is taken back if this call set it
    and the call answers "busy". A mark an earlier call left stays: it may have removed something.
    """

    try:
        with contextlib.closing(connect(path, must_exist=True, timeout=wait)) as database:
            row = database.execute("SELECT value FROM meta WHERE key='deleted_at'").fetchone()
            deleted_at = row[0] if row and row[0] else ""
            earlier = database.execute(
                "SELECT value FROM meta WHERE key=?", (PURGE_STARTED_KEY,)
            ).fetchone()
            # A mark an earlier call left stays whatever this call does: something may be gone.
            fresh = not purge_marker_fits(world_id, deleted_at, earlier[0] if earlier else None)
            mark = json.dumps({"id": world_id, "deletedAt": deleted_at})
            database.execute(
                "INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)", (PURGE_STARTED_KEY, mark)
            )
            database.commit()
            if _fold_log(database):
                if fresh:
                    database.execute("DELETE FROM meta WHERE key=?", (PURGE_STARTED_KEY,))
                    database.commit()
                raise OSError(errno.EBUSY, "The database of this world is in use.")
    except sqlite3.OperationalError as error:
        busy = _busy(error)
        if busy is None:
            raise
        raise busy from error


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


def _remove_database_files(path: Path) -> None:
    """The log and the shared-memory file, then the database itself: last, because it is what
    keeps a removal that stopped before here finishable and the world's text whole."""

    for database_file in (Path(f"{path}-wal"), Path(f"{path}-shm"), path):
        _retry_while_held(lambda database_file=database_file: database_file.unlink(missing_ok=True))


def _retry_while_held(action: Callable[[], None]) -> None:
    """Run a removal again while the file is held open; give up as "busy", not "forbidden".

    Windows answers an unlink of an open file with PermissionError, which the API reports as
    403 "belongs to a different account". Nothing here is about ownership, so what remains
    after the last try is EBUSY (503, storage.locked): the caller may try again.
    """

    for delay in (*_REMOVE_RETRY_DELAYS, None):
        try:
            action()
            return
        except PermissionError as error:
            if delay is None:
                raise OSError(errno.EBUSY, "A file of this world is still in use.") from error
            time.sleep(delay)


def _remove_world_folders(world_id: str, *, paths: config.SQLitePaths) -> None:
    for directory in (
        paths.backups / world_id,
        paths.data / "history" / world_id,
        paths.data / "manuscripts" / world_id,
        paths.data / "profiles" / world_id,
    ):
        with contextlib.suppress(FileNotFoundError):
            _retry_while_held(lambda directory=directory: shutil.rmtree(directory))


def _remove_world_files(world_id: str, path: Path, *, paths: config.SQLitePaths) -> None:
    """Everything of a world that holds none of the author's work (a preview): folders, then
    the migration copies, then the database files, the database last."""
    _remove_world_folders(world_id, paths=paths)
    # The migration copies hold the whole old world, text included. So they go first and the
    # database goes last, because it is what marks the world as not yet removed: whatever stops
    # this function before the end (a copy a handle still holds, a crash) leaves the world in the
    # trash with its database, where the same call can finish the job (T-435).
    _purge_migration_copies(world_id, paths=paths)
    _remove_database_files(path)


def _preview_created_at(path: Path) -> str:
    with _open_existing(path) as database:
        row = database.execute(
            "SELECT value FROM meta WHERE key=?", (config.PREVIEW_KEY,)
        ).fetchone()
    return row[0] if row and row[0] else ""


def discard_preview_world(
    world_id: str,
    owner_sub: str | None = None,
    *,
    paths: config.SQLitePaths,
) -> None:
    """Remove a preview of the example world and everything it left on disk.

    Only a preview: a world that has become real raises ValueError and stays, whoever asks.
    Unlike purge_world it needs no trash, because a preview never passes through it.
    """

    if not WORLD_ID_RE.fullmatch(world_id):
        raise ValueError("Invalid world identifier.")
    path = world_db_path(world_id, paths=paths)
    if not path.exists():
        raise FileNotFoundError("This world does not exist.")
    _require_owner(world_id, owner_sub, paths=paths)
    if not _preview_created_at(path):
        raise ValueError("Only a preview of the example world can be discarded.")
    _remove_world_files(world_id, path, paths=paths)


def discard_expired_previews(
    *,
    paths: config.SQLitePaths,
    now: datetime | None = None,
    lifetime: timedelta = PREVIEW_LIFETIME,
) -> list[str]:
    """Remove every unchanged preview older than `lifetime`, of every owner. Returns the ids."""

    moment = now or datetime.now().astimezone()
    removed = []
    for world in list_worlds(None, paths=paths, preview=True):
        try:
            created = datetime.fromisoformat(world["previewCreatedAt"])
            expired = moment - created >= lifetime
        except (TypeError, ValueError):
            expired = True  # a mark nobody can read is no reason to keep a preview forever
        if not expired:
            continue
        # A file another process holds open (Windows) or one already gone is skipped; the
        # next sweep tries again. Opening a new preview must not fail over an old one.
        with contextlib.suppress(OSError, ValueError):
            discard_preview_world(world["id"], paths=paths)
            removed.append(world["id"])
    return removed


def finish_promotion(world_id: str, *, paths: config.SQLitePaths) -> dict[str, str]:
    """Make a former preview a real world with a name of its own; returns its record.

    The route write that changed it has usually deleted the mark already, in its own
    transaction; deleting it again here is harmless. The title gets the first free number
    "(2)", "(3)" ... when another world of the same owner already has it, trashed ones
    included, so restoring one never yields two of a name (F21). Callers hold the
    application lock, so two previews becoming real at once are numbered one after the other.
    """

    path = world_db_path(world_id, paths=paths)
    owner = get_world_owner(world_id, paths=paths)
    if owner is None:
        raise FileNotFoundError("This world does not exist.")
    with connection(path) as database:
        database.execute("DELETE FROM meta WHERE key=?", (config.PREVIEW_KEY,))
        row = database.execute("SELECT value FROM meta WHERE key='world_title'").fetchone()
    current = row[0] if row and row[0] else world_id
    taken = {
        world["title"]
        for deleted in (False, True)
        for world in list_worlds(owner, paths=paths, deleted=deleted)
        if world["id"] != world_id
    }
    title = free_title(current, taken)
    if title != current:
        with connection(path) as database:
            database.execute(
                "INSERT OR REPLACE INTO meta(key,value) VALUES('world_title',?)", (title,)
            )
    record = next(
        world for world in list_worlds(owner, paths=paths, preview=None) if world["id"] == world_id
    )
    return record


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


def _advance_document_revisions(database: sqlite3.Connection) -> None:
    for kind in ("manuscript", "figures", "storyboards"):
        key = f"{kind}_revision"
        row = database.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
        current = int(row[0]) if row else 0
        database.execute(
            "INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)",
            (key, str(current + 1)),
        )


def _purge_migration_copies(world_id: str, *, paths: config.SQLitePaths) -> None:
    # What `schema.initialize` leaves behind: the finished copy and the `.tmp` an interrupted
    # migration was still writing (`schema.py`, `safety_temp`), each with its WAL, SHM and
    # journal files. The id stays exact: another world's copy must never match.
    copy_name = re.compile(
        rf"{re.escape(world_id)}\.pre-migration-v[0-9]+-"
        r"[0-9]{8}-[0-9]{6}-[0-9]{6}\.(?:sqlite3|tmp)(?:-(?:wal|shm|journal))?"
    )
    for candidate in paths.worlds.glob(f"{world_id}.pre-migration-v*"):
        if copy_name.fullmatch(candidate.name):
            _retry_while_held(lambda candidate=candidate: candidate.unlink(missing_ok=True))


def _require_world(world_id: str, owner_sub: str | None, *, paths: config.SQLitePaths) -> Path:
    if not WORLD_ID_RE.fullmatch(world_id):
        raise ValueError("Invalid world identifier.")
    path = world_db_path(world_id, paths=paths)
    if not path.exists():
        raise FileNotFoundError("This world does not exist.")
    _require_owner(world_id, owner_sub, paths=paths)
    return path


def _is_trashed(path: Path) -> bool:
    with _open_existing(path) as database:
        deleted_row = database.execute("SELECT value FROM meta WHERE key='deleted_at'").fetchone()
    return bool(deleted_row and deleted_row[0])


def _require_trashed_world(
    world_id: str,
    owner_sub: str | None,
    *,
    paths: config.SQLitePaths,
) -> Path:
    path = _require_world(world_id, owner_sub, paths=paths)
    if not _is_trashed(path):
        raise ValueError("Only trashed worlds can be restored or permanently deleted.")
    return path


__all__ = [
    "EXAMPLE_ORIGIN",
    "ORIGIN_KEY",
    "PREVIEW_LIFETIME",
    "WORLD_ID_RE",
    "create_world",
    "delete_world",
    "discard_expired_previews",
    "discard_preview_world",
    "finish_promotion",
    "free_title",
    "get_world_owner",
    "list_worlds",
    "normalize_backup_url",
    "purge_world",
    "restore_world",
    "set_backup_url",
    "world_db_path",
]
