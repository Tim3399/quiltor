"""A world that is made for one request, found again when the same request comes back (T-431).

The world's id is computed from the account, the kind of request and the client's key, so the
repeat of a request whose answer was lost meets the world the first one made. Its title and
the like are the request's "fingerprint": the same key with other data is a conflict, not the
old world.

Publishing never writes onto a file that exists. The data is staged in a file of its own and
then given its final name by a call that refuses an existing name: a hard link, and where the
file system has none (exFAT, FAT32, some network shares) a rename on Windows or an exclusive
claim file elsewhere. Nothing takes a claim away from whoever made it; a claim a crash left
behind blocks that one key and ends in `WorldRequestClaimed`. Nothing here sleeps, so nothing
waits while the application lock is held.

`owner_sub` of `None` and `""` are the same account here, in the id and in the match. A world
made without an owner is stamped with `config.LOCAL_OWNER` by the schema, and the catalog
reads an empty owner as that one (`world_catalog.get_world_owner`, `list_worlds`), so the match
reads it the same way; `LOCAL_OWNER` is not part of the id, though: an unowned request and one
made as the local owner are different requests that happen to meet the same owner.
"""

from __future__ import annotations

import hashlib
import os
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any

from quiltor.application.server_time import wire_time, wire_timestamp
from quiltor.application.worlds.errors import ConflictingWorldRequest, WorldRequestClaimed
from quiltor.infrastructure.persistence.sqlite import config, world_catalog
from quiltor.infrastructure.persistence.sqlite.connection import connection
from quiltor.infrastructure.persistence.sqlite.schema import initialize
from quiltor.infrastructure.platform.system import RENAME_REFUSES_EXISTING_TARGET

SCOPE_CREATE = "create"
SCOPE_PROJECT = "project"
SCOPE_KEY = "request_scope"
KEY_KEY = "request_key"
FINGERPRINT_KEY = "request_fingerprint"
_STAMP_KEYS = (SCOPE_KEY, KEY_KEY, FINGERPRINT_KEY)


def request_world_id(owner_sub: str | None, scope: str, key: str) -> str:
    """The id of the world a request makes: stable for the same account, kind and key."""

    return hashlib.sha256(f"{owner_sub or ''}\0{scope}\0{key}".encode()).hexdigest()[:32]


def owner_matches(stored: str | None, owner_sub: str | None) -> bool:
    """Whether a world stamped with `stored` belongs to `owner_sub`, read as the catalog does."""
    return (stored or config.LOCAL_OWNER) == (owner_sub or config.LOCAL_OWNER)


def fingerprint_of(*parts: str) -> str:
    return hashlib.sha256("\0".join(parts).encode()).hexdigest()


def stamp_requested_world(database: Any, scope: str, key: str, fingerprint: str) -> None:
    database.executemany(
        "INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)",
        ((SCOPE_KEY, scope), (KEY_KEY, key), (FINGERPRINT_KEY, fingerprint)),
    )


def find_requested_world(
    paths: config.SQLitePaths,
    owner_sub: str | None,
    scope: str,
    key: str,
    fingerprint: str,
) -> dict[str, str] | None:
    """The world this request already made, or None when it has not made one.

    Raises ConflictingWorldRequest when the id is taken by a world that is not this request's:
    another fingerprint, another account, or a world nobody stamped. A world that was renamed
    since is still this request's (the fingerprint is what the request carried, stamped when
    the world was made). One that is in the trash raises WorldRequestClaimed, which the client
    answers with a new key; a world whose removal has begun (T-435) is to be read the same way.
    """

    world_id = request_world_id(owner_sub, scope, key)
    path = world_catalog.world_db_path(world_id, paths=paths)
    if not path.exists():
        return None
    wanted = (*_STAMP_KEYS, "world_title", "backup_endpoint", "owner_sub", "deleted_at")
    try:
        with world_catalog.open_existing(path) as database:
            values = dict(
                database.execute(
                    "SELECT key,value FROM meta WHERE key IN (?,?,?,?,?,?,?)",
                    wanted,
                ).fetchall()
            )
    except FileNotFoundError:
        return None
    if (
        values.get(SCOPE_KEY) != scope
        or values.get(KEY_KEY) != key
        or values.get(FINGERPRINT_KEY) != fingerprint
        or not owner_matches(values.get("owner_sub"), owner_sub)
    ):
        raise ConflictingWorldRequest("This request key was already used for something else.")
    if values.get("deleted_at"):
        # The world is this request's, but the author has put it in the trash since: answering
        # with it would hand back a world that cannot be opened. The client takes a new key.
        raise WorldRequestClaimed("The world of this request is in the trash.")
    return {
        "id": world_id,
        "title": values.get("world_title", ""),
        "backupUrl": values.get("backup_endpoint", ""),
        "updated": wire_timestamp(path.stat().st_mtime),
    }


def requested_world_exists(
    paths: config.SQLitePaths, owner_sub: str | None, scope: str, key: str
) -> bool:
    """Whether a world of this account was made for this key; no answer is derived from it."""

    return world_catalog.world_db_path(
        request_world_id(owner_sub, scope, key), paths=paths
    ).exists()


def publish_exclusively(staged: Path, final: Path) -> bool:
    """Give `staged` the name `final`, unless that name exists.

    True: `final` now holds the staged data. False: `final` existed and was not touched.
    Other failures (a full disk, no permission) are raised. `staged` is the caller's to clean
    up: after a hard link both names exist.
    """

    try:
        os.link(staged, final)
        return True
    except FileExistsError:
        return False
    except OSError:
        pass  # no hard links here
    if RENAME_REFUSES_EXISTING_TARGET:
        return _publish_by_rename(staged, final)
    return _publish_with_claim(staged, final)


def _publish_by_rename(staged: Path, final: Path) -> bool:
    """Windows: `os.rename` refuses an existing target, which is the whole exclusivity."""

    try:
        os.rename(staged, final)
        return True
    except FileExistsError:
        return False


def _publish_with_claim(staged: Path, final: Path) -> bool:
    """Elsewhere a rename overwrites. A claim file is the one thing that is created exclusively,
    and only its maker ever replaces `final` or removes it."""

    claim = final.with_name(f".{final.stem}.claim")
    try:
        descriptor = os.open(claim, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
    except FileExistsError as error:
        raise WorldRequestClaimed("Another publisher holds this request's claim.") from error
    os.close(descriptor)
    try:
        if final.exists():
            return False
        os.replace(staged, final)
        return True
    finally:
        claim.unlink(missing_ok=True)


def create_fingerprint(title: str, backup_url: str) -> str:
    """What makes two "create a world" requests the same request: the title and sync target
    as the world would carry them. ValueError for what `create_world` would refuse."""

    clean, repository = world_catalog.normalize_create_arguments(title, backup_url)
    return fingerprint_of(clean, repository)


def create_requested_world(
    paths: config.SQLitePaths,
    title: str,
    backup_url: str,
    owner_sub: str | None,
    key: str,
) -> dict[str, str]:
    """Make the world for this request, or answer with the one it already made.

    The caller has looked for an earlier world (`find_requested_world`) and checked the quota
    in that order; this still meets a world another publisher made in between.
    """

    clean, repository = world_catalog.normalize_create_arguments(title, backup_url)
    fingerprint = fingerprint_of(clean, repository)
    paths.worlds.mkdir(parents=True, exist_ok=True)
    world_id = request_world_id(owner_sub, SCOPE_CREATE, key)
    final = world_catalog.world_db_path(world_id, paths=paths)
    staged = paths.worlds / f".{world_id}.{uuid.uuid4().hex}.importing.sqlite3"
    try:
        initialize(staged)
        with connection(staged) as database:
            world_catalog.populate_new_world(
                database, title=clean, repository=repository, owner_sub=owner_sub
            )
            stamp_requested_world(database, SCOPE_CREATE, key, fingerprint)
        with connection(staged) as database:
            database.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        try:
            published = publish_exclusively(staged, final)
        except WorldRequestClaimed:
            # Without hard links another publisher holds the claim. It may have finished
            # meanwhile, so look for its world before giving up: "already there" is the
            # better answer, and `found is None` below is the claim that stays.
            published = False
    finally:
        for candidate in (Path(f"{staged}-wal"), Path(f"{staged}-shm"), staged):
            candidate.unlink(missing_ok=True)
    if published:
        return {
            "id": world_id,
            "title": clean,
            "backupUrl": repository,
            "updated": wire_time(datetime.now()),
        }
    found = find_requested_world(paths, owner_sub, SCOPE_CREATE, key, fingerprint)
    if found is None:  # it was there a moment ago and is gone again
        raise WorldRequestClaimed("The world of this request disappeared while it was made.")
    return found


__all__ = [
    "FINGERPRINT_KEY",
    "KEY_KEY",
    "SCOPE_CREATE",
    "SCOPE_KEY",
    "SCOPE_PROJECT",
    "create_fingerprint",
    "create_requested_world",
    "find_requested_world",
    "fingerprint_of",
    "owner_matches",
    "publish_exclusively",
    "request_world_id",
    "requested_world_exists",
    "stamp_requested_world",
]
