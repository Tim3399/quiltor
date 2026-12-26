"""A world whose file is no readable database: listed, restorable, removable (T-439-2).

What such a world says about itself is gone with its file. Its title, its owner and its last
revisions come from copies the server wrote while the world was readable: the local backups, the
databases of its versions and the evidence T-439-1 kept (`backups/<id>/damaged/`). The damaged
file itself is never read for that, never changed and never deleted on the way to a restore: it
is renamed into the evidence folder first (`world-<time>.sqlite3`, with its log), where the quota
does not count it and only a permanent removal of the world takes it.

A world whose file is missing while such a set-aside file exists is damaged too: a restore that
failed after setting the file aside, or a stop in between, must leave the author a way back
(F-439-15). A permanent removal of a damaged world makes that state first, on purpose: the file
that was put aside and checked is what keeps the world listed until everything else is gone.

A file that cannot be read is neither: it is "held", and then nothing is removed, replaced or put
aside (T-522). What another world or account is told stays "no such world".
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import logging
import os
import re
import shutil
import sqlite3
import zlib
from collections.abc import Callable, Iterator
from datetime import datetime
from functools import partial
from pathlib import Path
from typing import Literal

from quiltor.application.backup_manifest import DATABASE_NAME, validate_manifest
from quiltor.application.errors import InvalidWorldId
from quiltor.application.server_time import wire_time, wire_timestamp
from quiltor.infrastructure.persistence.sqlite import config, world_catalog
from quiltor.infrastructure.persistence.sqlite.connection import immutable_uri
from quiltor.infrastructure.persistence.sqlite.restore import DAMAGED_DIR
from quiltor.infrastructure.persistence.sqlite.restore_leftovers import (
    remove_restore_leftovers,
)
from quiltor.infrastructure.persistence.sqlite.revision_floor import REVISIONS_NAME, floor_path
from quiltor.infrastructure.persistence.sqlite.set_aside import (
    NOTE_NAME,
    aside_state,
    evidence_folder,
    put_aside,
    set_aside_files,
)
from quiltor.infrastructure.persistence.sqlite.world_state import (
    file_state,
    holds_no_world,
    is_empty_database,
    world_held,
)

_log = logging.getLogger(__name__)

DamageState = Literal["damaged", "set_aside"]
WorldState = DamageState | Literal["held"]
#: What a restore of a damaged world sets the revisions above: the newest of every copy, plus
#: this. A tab that kept the world open before the damage may have saved far past every good
#: copy; its revision must never be the restored one (F2, F-439-18).
REVISION_RESERVE = 1_000_000
_KINDS = ("manuscript", "figures", "storyboards")
_NOTED = ("owner_sub", "world_title", "backup_endpoint")
_SQLITE_HEADER = b"SQLite format 3\x00"
_DIGEST = re.compile(r"[0-9a-f]{64}")
_unknown_owner_said: set[str] = set()


def _has_copy(world_id: str, paths: config.SQLitePaths) -> bool:
    backups = paths.backups / world_id
    history = paths.data / "history" / world_id / "index.jsonl"
    return history.is_file() or any(backups.glob("backup-*.sqlite3"))


#: Whether files of a world may be moved now, without waiting (T-536); see `WorldFileLocks`.
Moving = Callable[[str], contextlib.AbstractContextManager[bool]]


def damage_state(
    world_id: str, paths: config.SQLitePaths, moving: Moving | None = None
) -> WorldState | None:
    """ "damaged" for a file that is broken, "set_aside" for one that was put aside, "held" for
    one that cannot be read now; None for a sound world and for none at all.

    A sound file that was put aside goes back to its place on the way (under the caller's
    application lock, see `set_aside`). With `moving`, only while no other holder, here or in
    another process, is at work on the world; else it is "held" and nothing moves (T-536)."""

    if moving is not None and _has_set_aside(world_id, paths):
        with moving(world_id) as allowed:
            return _damage_state(world_id, paths) if allowed else "held"
    return _damage_state(world_id, paths)


def _damage_state(world_id: str, paths: config.SQLitePaths) -> WorldState | None:
    path = world_catalog.world_db_path(world_id, paths=paths)
    try:
        state = file_state(path)
        if state == "healthy" and _stands_in_for_one_aside(world_id, path, paths):
            # Out of the way first: a sound file put aside goes back to this place. Only an
            # empty one goes; anything else is kept beside it (F-522-7, D-641).
            if is_empty_database(path):
                world_catalog._remove_database_files(path)
            else:
                _keep_as_orphan(path)
            raise FileNotFoundError(path)
        if state == "damaged" and path.stat().st_size == 0 and not _has_copy(world_id, paths):
            # An empty file without any copy is a world whose creation stopped, not a damaged one.
            return None
    except FileNotFoundError:
        aside = aside_state(world_id, paths)
        return "set_aside" if aside == "damaged" else "held" if aside == "held" else None
    except OSError:
        return "held"
    return None if state == "healthy" else state


def _keep_as_orphan(path: Path) -> None:
    """Rename a file that holds no world, and its logs, to `<name>.orphan-<moment>`.

    The logs go first and the file last: a stop in between leaves the file at the place,
    which the next look judges again, and nothing is lost.
    """

    stamp = f"{datetime.now():%Y%m%d-%H%M%S-%f}"
    for suffix in ("-wal", "-journal", ""):
        source = Path(f"{path}{suffix}")
        if suffix and source.exists() and source.stat().st_size == 0:
            # An empty log holds nothing; a reading may have left it.
            world_catalog._retry_while_held(partial(_unlink, source))
        elif source.exists():
            target = source.with_name(f"{source.name}.orphan-{stamp}")
            world_catalog._retry_while_held(partial(os.rename, source, target))
    world_catalog._retry_while_held(partial(_unlink, Path(f"{path}-shm")))


def _stands_in_for_one_aside(world_id: str, path: Path, paths: config.SQLitePaths) -> bool:
    """A file without a world at the place of one put aside counts as missing: a restore that
    stopped after opening it leaves one (F-522-6). It goes when empty, else is kept aside."""

    return _has_set_aside(world_id, paths) and holds_no_world(path)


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
            meta = _file_meta(evidence_folder(world_id, paths) / name)
            if meta is not None:
                found.append(meta)
    if not world_catalog.world_db_path(world_id, paths=paths).exists():
        note = _read_note(world_id, paths)
        if note is not None:
            found.append(note)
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
    world_id: str,
    owner_sub: str | None,
    paths: config.SQLitePaths,
    moving: Moving | None = None,
) -> DamageState:
    """The state of a damaged world of this account; anything else is "no such world" (404),
    another account's world included, so that the answer says nothing about it. A world that
    cannot be read now is busy (503), and only its owner is told so (T-522)."""

    if not world_catalog.WORLD_ID_RE.fullmatch(world_id or ""):
        raise InvalidWorldId("Invalid world id.")
    state = damage_state(world_id, paths, moving)
    if state is None:
        raise FileNotFoundError("This world does not exist.")
    owner = owner_of(world_id, copies_meta(world_id, paths))
    if owner_sub is not None and owner != owner_sub:
        raise FileNotFoundError("This world does not exist.")
    if state == "held":
        raise world_held()
    return state


def damaged_entry(world_id: str, paths: config.SQLitePaths) -> dict[str, object]:
    found = copies_meta(world_id, paths)
    path = world_catalog.world_db_path(world_id, paths=paths)
    stamped = path if path.exists() else (set_aside_files(world_id, paths) or [path])[-1]
    try:
        updated = wire_timestamp(stamped.stat().st_mtime)
    except OSError:
        updated = wire_time(datetime.now())
    return {
        "id": world_id,
        "title": next((meta["world_title"] for meta in found if meta.get("world_title")), ""),
        "backupUrl": next((m["backup_endpoint"] for m in found if m.get("backup_endpoint")), ""),
        "updated": updated,
        "damaged": True,
        "restorable": _has_copy(world_id, paths),
        "_owner": owner_of(world_id, found),
    }


def missing_worlds(paths: config.SQLitePaths) -> list[str]:
    """The worlds whose file is missing while one was put aside."""

    try:
        names = os.listdir(paths.backups)
    except OSError:
        return []
    return [
        name
        for name in names
        if world_catalog.WORLD_ID_RE.fullmatch(name)
        and _has_set_aside(name, paths)
        and not world_catalog.world_db_path(name, paths=paths).exists()
    ]


def _has_set_aside(world_id: str, paths: config.SQLitePaths) -> bool:
    try:
        return bool(set_aside_files(world_id, paths))
    except OSError:
        return False


def list_damaged(
    owner_sub: str | None,
    unreadable: list[str],
    paths: config.SQLitePaths,
    moving: Moving | None = None,
) -> list[dict[str, object]]:
    """The damaged worlds of an account, of the ids the caller found unreadable or set aside."""

    result = []
    for world_id in sorted(unreadable):
        if damage_state(world_id, paths, moving) not in ("damaged", "set_aside"):
            continue
        entry = damaged_entry(world_id, paths)
        owner = entry.pop("_owner")
        if owner_sub is None or owner == owner_sub:
            result.append(entry)
    return result


def revision_floor(world_id: str, paths: config.SQLitePaths) -> dict[str, int]:
    """Above every revision any copy of the world ever had, by a wide margin. A copy another
    program holds is no copy without revisions: busy, and the restore is tried again. A broken
    one says nothing and stops nothing (T-522)."""

    folder = evidence_folder(world_id, paths)
    index = paths.data / "history" / world_id / "index.jsonl"
    for copy in (
        *_local_copies(world_id, paths),
        folder / "first.sqlite3",
        folder / "latest.sqlite3",
        index,
    ):
        try:
            with copy.open("rb") as file:
                file.read(1)
        except FileNotFoundError:
            continue
        except PermissionError as error:
            raise world_held() from error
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


def _read_note(world_id: str, paths: config.SQLitePaths) -> dict[str, str] | None:
    try:
        value = json.loads((evidence_folder(world_id, paths) / NOTE_NAME).read_text("utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(value, dict):
        return None
    return {key: text for key in _NOTED if isinstance(text := value.get(key), str)}


def _write_note(world_id: str, paths: config.SQLitePaths) -> None:
    """Keep what only the copies say before the first of them goes: without it the account
    neither sees a removal that stopped nor can finish it."""

    found = copies_meta(world_id, paths)
    note = {
        key: value
        for key in _NOTED[1:]
        if (value := next((m[key] for m in found if m.get(key)), ""))
    }
    if len({meta.get("owner_sub") or config.LOCAL_OWNER for meta in found}) == 1:
        note["owner_sub"] = found[0].get("owner_sub") or config.LOCAL_OWNER
    target = evidence_folder(world_id, paths) / NOTE_NAME
    temp = target.with_name(f"{NOTE_NAME}.tmp")
    temp.write_text(json.dumps(note), encoding="utf-8")
    os.replace(temp, target)


def forget_note(world_id: str, paths: config.SQLitePaths) -> None:
    """The world is back: what was noted for its removal is out of date."""

    with contextlib.suppress(OSError):
        (evidence_folder(world_id, paths) / NOTE_NAME).unlink(missing_ok=True)


def sweep_notes(paths: config.SQLitePaths) -> None:
    """At a start: a note beside no file that was put aside is the last trace of a removal that
    was done, and the title of a removed world must not stay. One of a world that is there is
    out of date."""

    for note in paths.backups.glob(f"*/{DAMAGED_DIR}/{NOTE_NAME}*"):
        world_id = note.parent.parent.name
        with contextlib.suppress(OSError):
            path = world_catalog.world_db_path(world_id, paths=paths)
            if not path.exists() and set_aside_files(world_id, paths):
                continue
            note.unlink(missing_ok=True)
            if not path.exists():
                # Only what is empty by now: anything left in there is not this sweep's.
                note.parent.rmdir()
                note.parent.parent.rmdir()


def _remove_entries(folder: Path, keep: Callable[[str], bool]) -> None:
    for name in sorted(os.listdir(folder)):
        entry = folder / name
        if not keep(name):
            action = partial(shutil.rmtree, entry) if entry.is_dir() else partial(_unlink, entry)
            world_catalog._retry_while_held(action)


def _unlink(path: Path) -> None:
    path.unlink(missing_ok=True)


def purge_damaged(world_id: str, owner_sub: str | None, paths: config.SQLitePaths) -> bool:
    """Remove a damaged world for good. A stop anywhere leaves it listed and removable (F3).

    The file is put aside and checked there before anything is deleted, so a world that is held
    or sound loses nothing (T-522). What was put aside goes last: it keeps the world listed.
    """

    if require_damaged_owner(world_id, owner_sub, paths) == "damaged":
        put_aside(world_id, paths)
        # What goes is all that lies there, older files too, so all of it must be broken.
        require_damaged_owner(world_id, owner_sub, paths)
    path = world_catalog.world_db_path(world_id, paths=paths)
    folder = evidence_folder(world_id, paths)
    _write_note(world_id, paths)
    for step in (
        partial(
            remove_restore_leftovers, world_id, paths=paths, retry=world_catalog._retry_while_held
        ),
        partial(world_catalog._purge_restore_orphans, world_id, paths=paths),
        partial(world_catalog._remove_world_folders, world_id, paths=paths, backups=False),
        partial(world_catalog._purge_migration_copies, world_id, paths=paths),
    ):
        if path.exists():
            # Another process restored it meanwhile: what is left is its own again (F-522-3).
            raise world_held()
        step()
    if path.exists():
        raise world_held()
    _remove_entries(folder.parent, lambda name: name == DAMAGED_DIR)
    _remove_entries(folder, lambda name: name == NOTE_NAME or name.startswith("world-"))
    # A log that belongs to no file any more may hold text too.
    for leftover in (Path(f"{path}-wal"), Path(f"{path}-shm")):
        world_catalog._retry_while_held(partial(_unlink, leftover))
    for aside in set_aside_files(world_id, paths):
        world_catalog._remove_database_files(aside)
    world_catalog._retry_while_held(partial(shutil.rmtree, folder.parent))
    return True


__all__ = [
    "REVISION_RESERVE",
    "copies_meta",
    "damage_state",
    "damaged_entry",
    "forget_note",
    "list_damaged",
    "missing_worlds",
    "purge_damaged",
    "put_aside",
    "require_damaged_owner",
    "revision_floor",
    "set_aside_files",
    "sweep_notes",
    "write_revision_floor",
]
