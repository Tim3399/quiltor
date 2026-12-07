"""A world whose file is no readable database: listed, restorable, removable (T-439-2).

What such a world says about itself is gone with its file. Its title, its owner and its last
revisions come from copies the server wrote while the world was readable: the local backups, the
databases of its versions and the evidence T-439-1 kept (`backups/<id>/damaged/`). The damaged
file itself is never read for that, never changed and never deleted on the way to a restore: it
is renamed into the evidence folder first (`world-<time>.sqlite3`, with its log), where the quota
does not count it and only a permanent removal of the world takes it.

A world whose file is missing while such a set-aside file exists is damaged too: a restore that
failed after setting the file aside, or a stop in between, must leave the author a way back
(F-439-15). Nothing else makes that state: a permanent removal and a discarded preview remove
`backups/<id>` before the database.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import logging
import os
import re
import sqlite3
import zlib
from collections.abc import Iterator
from datetime import datetime
from pathlib import Path
from typing import Literal

from quiltor.application.backup_manifest import DATABASE_NAME, validate_manifest
from quiltor.infrastructure.persistence.sqlite import config, world_catalog
from quiltor.infrastructure.persistence.sqlite.connection import has_database_header, immutable_uri
from quiltor.infrastructure.persistence.sqlite.health import is_damage
from quiltor.infrastructure.persistence.sqlite.restore import DAMAGED_DIR
from quiltor.infrastructure.persistence.sqlite.restore_leftovers import (
    remove_restore_leftovers,
)
from quiltor.infrastructure.persistence.sqlite.revision_floor import REVISIONS_NAME, floor_path

_log = logging.getLogger(__name__)

DamageState = Literal["damaged", "set_aside"]
#: What a restore of a damaged world sets the revisions above: the newest of every copy, plus
#: this. A tab that kept the world open before the damage may have saved far past every good
#: copy; its revision must never be the restored one (F2, F-439-18).
REVISION_RESERVE = 1_000_000
_KINDS = ("manuscript", "figures", "storyboards")
_SET_ASIDE = re.compile(r"world-[0-9]{8}-[0-9]{6}-[0-9]{6}\.sqlite3")
_SQLITE_HEADER = b"SQLite format 3\x00"
_DIGEST = re.compile(r"[0-9a-f]{64}")
_unknown_owner_said: set[str] = set()


def _evidence(world_id: str, paths: config.SQLitePaths) -> Path:
    return paths.backups / world_id / DAMAGED_DIR


def set_aside_files(world_id: str, paths: config.SQLitePaths) -> list[Path]:
    try:
        names = os.listdir(_evidence(world_id, paths))
    except OSError:
        return []
    return sorted(_evidence(world_id, paths) / name for name in names if _SET_ASIDE.fullmatch(name))


def _has_copy(world_id: str, paths: config.SQLitePaths) -> bool:
    backups = paths.backups / world_id
    history = paths.data / "history" / world_id / "index.jsonl"
    return history.is_file() or any(backups.glob("backup-*.sqlite3"))


def damage_state(world_id: str, paths: config.SQLitePaths) -> DamageState | None:
    """ "damaged" for a file that cannot be read, "set_aside" for one that was put aside."""

    path = world_catalog.world_db_path(world_id, paths=paths)
    if not path.exists():
        return "set_aside" if set_aside_files(world_id, paths) else None
    if path.stat().st_size == 0:
        # An empty file without any copy is a world whose creation stopped, not a damaged one.
        return "damaged" if _has_copy(world_id, paths) else None
    if not has_database_header(path):
        return "damaged"
    # Read only and immutable: opening it for writing would fold its log into the damaged file
    # and remove the log, which is evidence (T-439-2).
    try:
        with contextlib.closing(sqlite3.connect(immutable_uri(path), uri=True)) as database:
            database.execute("SELECT value FROM meta WHERE key='owner_sub'").fetchone()
    except sqlite3.Error as error:
        return "damaged" if is_damage(error) else None
    return None


def _read_meta(database: sqlite3.Connection) -> dict[str, str]:
    rows = database.execute(
        "SELECT key,value FROM meta WHERE key IN (?,?,?,?,?,?)",
        ("owner_sub", "world_title", "backup_endpoint", *(f"{kind}_revision" for kind in _KINDS)),
    ).fetchall()
    return {str(key): str(value) for key, value in rows if value is not None}


def _file_meta(path: Path) -> dict[str, str] | None:
    try:
        with contextlib.closing(sqlite3.connect(immutable_uri(path), uri=True)) as database:
            return _read_meta(database)
    except (sqlite3.Error, OSError, ValueError):
        return None


def _image_meta(payload: bytes) -> dict[str, str] | None:
    """A version's database read in memory: header bytes 18 and 19 say WAL, which SQLite does
    not open from memory, so they are set to 1. Nothing is written to a disk (N3)."""

    if len(payload) < 100 or payload[:16] != _SQLITE_HEADER:
        return None
    image = bytearray(payload)
    image[18] = image[19] = 1
    try:
        with contextlib.closing(sqlite3.connect(":memory:")) as database:
            database.deserialize(bytes(image))
            return _read_meta(database)
    except (sqlite3.Error, ValueError, OverflowError):
        return None


def _version_databases(world_id: str, paths: config.SQLitePaths) -> Iterator[bytes]:
    """The database of every version, newest first, each once; nothing for what is unreadable."""

    root = paths.data / "history" / world_id
    try:
        index = (root / "index.jsonl").read_bytes()
    except OSError:
        return
    seen: set[str] = set()
    for line in reversed(index.splitlines()):
        try:
            validated = validate_manifest(json.loads(line), expected_world=world_id)
        except (ValueError, TypeError, KeyError):
            continue
        for record in validated.files:
            digest = record.digest
            if record.logical_path != DATABASE_NAME or not _DIGEST.fullmatch(digest):
                continue
            if digest in seen:
                continue
            seen.add(digest)
            payload = _blob(root, digest)
            if payload is not None:
                yield payload


def _blob(root: Path, digest: str) -> bytes | None:
    """A stored file of the history, or None when it is missing or does not match its digest."""

    if not _DIGEST.fullmatch(digest):
        return None
    try:
        payload = zlib.decompress((root / "blobs" / digest[:2] / digest[2:]).read_bytes())
    except (OSError, zlib.error):
        return None
    return payload if hashlib.sha256(payload).hexdigest() == digest else None


def version_is_whole(world_id: str, ref: str, paths: config.SQLitePaths) -> bool:
    """Whether every file of the version `ref` is there and matches its digest (plan 8.1)."""

    root = paths.data / "history" / world_id
    try:
        index = (root / "index.jsonl").read_bytes()
    except OSError:
        return False
    for line in index.splitlines():
        try:
            validated = validate_manifest(json.loads(line), expected_world=world_id)
        except (ValueError, TypeError, KeyError):
            continue
        if validated.identifier == ref:
            return all(_blob(root, record.digest) is not None for record in validated.files)
    return False


def _local_copies(world_id: str, paths: config.SQLitePaths) -> list[Path]:
    backups = paths.backups / world_id
    return sorted(backups.glob("backup-*.sqlite3"), reverse=True)


def copies_meta(
    world_id: str, paths: config.SQLitePaths, *, everything: bool = False
) -> list[dict[str, str]]:
    """What the world's own copies say, newest local backup first.

    For the list only the local backups and the newest version are read (each list asks this
    for every damaged world); `everything` reads every version and the kept evidence too.
    """

    found = [meta for path in _local_copies(world_id, paths) if (meta := _file_meta(path))]
    for payload in _version_databases(world_id, paths):
        meta = _image_meta(payload)
        if meta is not None:
            found.append(meta)
            if not everything:
                break
    if everything:
        for name in ("first.sqlite3", "latest.sqlite3"):
            meta = _file_meta(_evidence(world_id, paths) / name)
            if meta is not None:
                found.append(meta)
    return found


def owner_of(world_id: str, found: list[dict[str, str]]) -> str:
    """The owner the copies agree on. None found, or copies that disagree, is an owner nobody
    but the one local user is: hosted, such a world is nobody's to see (F1)."""

    owners = {meta.get("owner_sub") or config.LOCAL_OWNER for meta in found}
    if len(owners) == 1:
        return owners.pop()
    if world_id not in _unknown_owner_said:
        _unknown_owner_said.add(world_id)
        _log.warning("world.damaged owner_unknown world_id=%s copies=%d", world_id, len(found))
    return config.LOCAL_OWNER


def require_damaged_owner(
    world_id: str, owner_sub: str | None, paths: config.SQLitePaths
) -> DamageState:
    """The state of a damaged world of this account; anything else is "no such world" (404),
    another account's world included, so that the answer says nothing about it."""

    if not world_catalog.WORLD_ID_RE.fullmatch(world_id or ""):
        raise ValueError("Invalid world id.")
    state = damage_state(world_id, paths)
    if state is None:
        raise FileNotFoundError("This world does not exist.")
    owner = owner_of(world_id, copies_meta(world_id, paths))
    if owner_sub is not None and owner != owner_sub:
        raise FileNotFoundError("This world does not exist.")
    return state


def damaged_entry(world_id: str, paths: config.SQLitePaths) -> dict[str, object]:
    found = copies_meta(world_id, paths)
    path = world_catalog.world_db_path(world_id, paths=paths)
    stamped = path if path.exists() else (set_aside_files(world_id, paths) or [path])[-1]
    try:
        updated = datetime.fromtimestamp(stamped.stat().st_mtime).isoformat()
    except OSError:
        updated = datetime.now().isoformat()
    return {
        "id": world_id,
        "title": next((meta["world_title"] for meta in found if meta.get("world_title")), ""),
        "backupUrl": next((m["backup_endpoint"] for m in found if m.get("backup_endpoint")), ""),
        "updated": updated,
        "damaged": True,
        "restorable": _has_copy(world_id, paths),
        "_owner": owner_of(world_id, found),
    }


def list_damaged(
    owner_sub: str | None, unreadable: list[str], paths: config.SQLitePaths
) -> list[dict[str, object]]:
    """The damaged worlds of an account: those the list could not read, and those set aside."""

    candidates = set(unreadable)
    with contextlib.suppress(OSError):
        for name in os.listdir(paths.backups):
            if world_catalog.WORLD_ID_RE.fullmatch(name) and set_aside_files(name, paths):
                candidates.add(name)
    result = []
    for world_id in sorted(candidates):
        if damage_state(world_id, paths) is None:
            continue
        entry = damaged_entry(world_id, paths)
        owner = entry.pop("_owner")
        if owner_sub is None or owner == owner_sub:
            result.append(entry)
    return result


def revision_floor(world_id: str, paths: config.SQLitePaths) -> dict[str, int]:
    """Above every revision any copy of the world ever had, by a wide margin."""

    floor = dict.fromkeys(_KINDS, 0)
    for meta in copies_meta(world_id, paths, everything=True):
        for kind in _KINDS:
            with contextlib.suppress(TypeError, ValueError):
                floor[kind] = max(floor[kind], int(meta.get(f"{kind}_revision", 0)))
    return {kind: value + REVISION_RESERVE for kind, value in floor.items()}


def write_revision_floor(world_id: str, paths: config.SQLitePaths) -> None:
    target = floor_path(world_catalog.world_db_path(world_id, paths=paths))
    target.parent.mkdir(parents=True, exist_ok=True)
    temp = target.with_name(f"{REVISIONS_NAME}.tmp")
    temp.write_text(json.dumps(revision_floor(world_id, paths)), encoding="utf-8")
    os.replace(temp, target)


def put_aside(world_id: str, paths: config.SQLitePaths) -> Path:
    """Rename the damaged file and its log into the evidence folder; never copy, never delete.

    The log goes first: the newest text may be in it. A handle that keeps a file open is waited
    for as on removal and is "busy" after that (N5); what was moved stays where it is, and the
    next attempt puts the file beside it under the same name (F-439-23).
    """

    path = world_catalog.world_db_path(world_id, paths=paths)
    folder = _evidence(world_id, paths)
    folder.mkdir(parents=True, exist_ok=True)
    target = _unfinished(folder) or folder / f"world-{datetime.now():%Y%m%d-%H%M%S-%f}.sqlite3"
    for suffix in ("-wal", "-shm", ""):
        source = Path(f"{path}{suffix}")
        if source.exists():
            world_catalog._retry_while_held(
                lambda source=source, suffix=suffix: os.replace(source, Path(f"{target}{suffix}"))
            )
    return target


def _unfinished(folder: Path) -> Path | None:
    """The newest file set aside only in part: its log or index is there, the file is not."""

    for log in sorted(folder.glob("world-*.sqlite3-*"), reverse=True):
        main = Path(str(log).rsplit("-", 1)[0])
        if _SET_ASIDE.fullmatch(main.name) and not main.exists():
            return main
    return None


def purge_damaged(world_id: str, owner_sub: str | None, paths: config.SQLitePaths) -> bool:
    """Remove a damaged world for good, in the order of a permanent removal: the database last,
    so that a removal that stops halfway leaves the world listed and removable (F3)."""

    require_damaged_owner(world_id, owner_sub, paths)
    path = world_catalog.world_db_path(world_id, paths=paths)
    remove_restore_leftovers(world_id, paths=paths, retry=world_catalog._retry_while_held)
    world_catalog._purge_restore_orphans(world_id, paths=paths)
    world_catalog._remove_world_folders(world_id, paths=paths)
    world_catalog._purge_migration_copies(world_id, paths=paths)
    world_catalog._remove_database_files(path)
    return True


__all__ = [
    "REVISION_RESERVE",
    "copies_meta",
    "damage_state",
    "damaged_entry",
    "list_damaged",
    "purge_damaged",
    "put_aside",
    "require_damaged_owner",
    "revision_floor",
    "set_aside_files",
    "write_revision_floor",
]
