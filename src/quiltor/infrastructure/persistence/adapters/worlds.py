"""SQLite adapter for the world catalogue and ownership port."""

from __future__ import annotations

import builtins
import contextlib
import logging
import sqlite3
import time
from collections.abc import Iterable, Mapping
from pathlib import Path
from typing import Any

from quiltor.application.backups.errors import BackupRestoreFailed, RestoreTargetChanged
from quiltor.application.backups.types import CopyCheck, RestoreRequest
from quiltor.application.documents import DocumentLocation
from quiltor.application.errors import InvalidWorldId, RequestInvalid, WorldDamaged
from quiltor.application.observability import StructuredLogger
from quiltor.application.worlds import OpenedWorld, WorldPaths, WorldRestore, WorldSummary
from quiltor.domain.manuscript import chapters_in_tree_order
from quiltor.infrastructure.persistence import mirror, world_request
from quiltor.infrastructure.persistence.installing import restore_failed
from quiltor.infrastructure.persistence.mirror_adoption import adopt_mirrors
from quiltor.infrastructure.persistence.sqlite import (
    config,
    damaged_worlds,
    restore,
    restore_receipts,
    revisions,
    schema,
    story_world,
    world_catalog,
    world_purge,
    writing_days,
)
from quiltor.infrastructure.persistence.sqlite import manuscript as manuscript_store
from quiltor.infrastructure.persistence.sqlite.connection import connection
from quiltor.infrastructure.persistence.sqlite.health import is_damage
from quiltor.infrastructure.persistence.sqlite.purge_mark import PURGE_STARTED_KEY
from quiltor.infrastructure.persistence.sqlite.set_aside import set_aside_files
from quiltor.infrastructure.persistence.sqlite.world_state import (
    file_state,
    holds_no_world,
    world_held,
)
from quiltor.infrastructure.persistence.sqlite.world_title import carry_title
from quiltor.infrastructure.persistence.world_locks import WorldFileLocks

_log = logging.getLogger(__name__)

# The restore that put this database in place, and whether its mirrors still show the one
# before it (T-436). Both are written into the staged database, so they are the world's from
# the moment it is there.
_RESTORE_ID = "restore_id"
_MIRRORS_STALE = "mirrors_stale"

# How long a list waits for worlds another program holds, for all of them together.
_HELD_WAIT_SECONDS = 1.5
_HELD_PAUSE_SECONDS = 0.1


def _meta(database: Path, key: str) -> str:
    with connection(database, must_exist=True) as opened:
        row = opened.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
    return row[0] if row and row[0] else ""


def _mirrors_are_stale(database: Path) -> bool:
    return bool(_meta(database, _MIRRORS_STALE))


def _refresh_mirrors(location: DocumentLocation) -> bool:
    """Rewrite the Markdown mirrors from the migrated or restored database.

    A migration can change notes (schema 15 appends card texts to their elements' notes), and
    the mirrors are otherwise only written when a document is saved. They are derived files: a
    failure here is logged and never keeps the world from opening.
    """

    try:
        mirror.mirror_text(
            chapters_in_tree_order(manuscript_store.load(location.database)),
            manuscript_dir=location.manuscript_mirrors,
        )
        mirror.mirror_profiles(
            story_world.load(location.database), profile_dir=location.story_world_mirrors
        )
    except Exception:  # noqa: BLE001 - derived files must not block opening a migrated world
        _log.warning(
            "The Markdown mirrors could not be refreshed after a migration.", exc_info=True
        )
        return False
    return True


def _summary(record: Mapping[str, Any]) -> WorldSummary:
    return WorldSummary(
        id=record["id"],
        title=record["title"],
        backup_url=record.get("backupUrl", ""),
        updated=record.get("updated", ""),
        deleted_at=record.get("deletedAt", ""),
        origin=record.get("origin", ""),
        preview=bool(record.get("previewCreatedAt")),
        purge_started=bool(record.get("purgeStarted")),
        damaged=bool(record.get("damaged")),
        held=bool(record.get("held")),
        restorable=bool(record.get("restorable")),
    )


class SQLiteWorldRepository:
    def __init__(
        self,
        paths: config.SQLitePaths,
        structured_logger: StructuredLogger | None = None,
        world_locks: WorldFileLocks | None = None,
        *,
        open_wait: float = 0,
    ) -> None:
        self.paths = paths
        # How long an opening waits for another process: 0 where a caller may hold app.lock
        # (the web app, which waits before it takes app.lock instead); the MCP server waits.
        self._open_wait = open_wait
        self._structured_logger = structured_logger
        # The worlds' locks across processes (T-536); None in a host that is alone by design.
        self._world_locks = world_locks
        self._moving = world_locks.moving if world_locks is not None else None
        # Owner and list entry of every world as last read. Used only to show a world whose file
        # is held right now; never to decide what may be done with it (T-522).
        self._last_read: dict[str, tuple[str, dict[str, str]]] = {}
        # Held worlds the list has waited for already. It waits under the application lock, so a
        # file that stays unreadable must not cost every list, and every save behind it, again.
        self._waited_for: set[str] = set()

    @property
    def data_directory(self) -> Path:
        return self.paths.data

    @property
    def worlds_directory(self) -> Path:
        return self.paths.worlds

    def prepare(self) -> None:
        self.paths.data.mkdir(parents=True, exist_ok=True)
        self.paths.backups.mkdir(parents=True, exist_ok=True)
        self.paths.worlds.mkdir(parents=True, exist_ok=True)
        schema.initialize(self.paths.database)
        damaged_worlds.sweep_notes(self.paths)
        # Previews nobody changed or discarded: a crash, a closed laptop, a lost beacon.
        world_catalog.discard_expired_previews(paths=self.paths)

    def is_valid_id(self, world_id: str) -> bool:
        return world_catalog.WORLD_ID_RE.fullmatch(world_id or "") is not None

    def list(self, owner_sub: str | None = None) -> list[WorldSummary]:
        records, unreadable, held = self._read_list(owner_sub, deleted=False)
        damaged = damaged_worlds.list_damaged(owner_sub, unreadable, self.paths, self._moving)
        return [_summary(record) for record in (*records, *damaged, *held)]

    def _read_list(
        self, owner_sub: str | None, *, deleted: bool
    ) -> tuple[builtins.list[dict[str, str]], builtins.list[str], builtins.list[dict[str, Any]]]:
        """The worlds that can be read, the ids of the others, and the entries of those held by
        another program. Under the caller's application lock: a sound file that was put aside
        goes back to its place here."""

        unreadable: list[str] = []
        records = world_catalog.list_worlds(
            owner_sub=owner_sub,
            paths=self.paths,
            deleted=deleted,
            unreadable=unreadable,
            seen=self._last_read,
        )
        unreadable += damaged_worlds.missing_worlds(self.paths)
        states = self._states(unreadable)
        # Readable by now, or back at its place: it belongs in the list like any other.
        readable = frozenset(world_id for world_id, state in states.items() if state is None)
        if readable:
            # A sound file whose log another program holds reads as sound alone, and not with
            # its log: it is held, not gone (F-522-1).
            still: list[str] = []
            records += world_catalog.list_worlds(
                owner_sub=owner_sub,
                paths=self.paths,
                deleted=deleted,
                unreadable=still,
                only=readable,
                seen=self._last_read,
            )
            # Only a file that is sound alone: an empty one, which nothing can read, stays out.
            sound = [world_id for world_id in still if self._sound_alone(world_id)]
            states.update(dict.fromkeys(sound, "held"))
        held = [
            entry
            for world_id, state in states.items()
            if state == "held" and (entry := self._held_entry(world_id, owner_sub, deleted))
        ]
        return records, [world_id for world_id in unreadable if states[world_id]], held

    def _sound_alone(self, world_id: str) -> bool:
        path = world_catalog.world_db_path(world_id, paths=self.paths)
        try:
            # A sound file that holds no world is not one another program holds (F-522-5).
            return file_state(path) == "healthy" and not holds_no_world(path)
        except FileNotFoundError:
            return False

    def _states(
        self, unreadable: builtins.list[str]
    ) -> dict[str, damaged_worlds.WorldState | None]:
        """The state of every world the list could not read, waiting a moment for held ones."""

        def look(ids: Iterable[str]) -> dict[str, damaged_worlds.WorldState | None]:
            return {
                world_id: damaged_worlds.damage_state(world_id, self.paths, self._moving)
                for world_id in ids
            }

        states = look(unreadable)
        self._waited_for.intersection_update(unreadable)
        deadline = time.monotonic() + _HELD_WAIT_SECONDS
        while (
            waiting := [
                world_id
                for world_id, state in states.items()
                if state == "held" and world_id not in self._waited_for
            ]
        ) and time.monotonic() < deadline:
            time.sleep(_HELD_PAUSE_SECONDS)
            states.update(look(waiting))
        self._waited_for.update(waiting)
        return states

    def _held_entry(
        self, world_id: str, owner_sub: str | None, deleted: bool
    ) -> dict[str, Any] | None:
        """A held world as it was last read, or as its copies describe it. Only the world itself
        knows that it is in the trash; before it was read once it is listed among the others."""

        if world_id in self._last_read:
            owner, entry = self._last_read[world_id]
            if entry.get("previewCreatedAt"):
                return None
        else:
            found = damaged_worlds.damaged_entry(world_id, self.paths)
            owner = str(found["_owner"])
            entry = {key: str(found[key]) for key in ("id", "title", "backupUrl", "updated")}
        if (owner_sub is not None and owner != owner_sub) or bool(
            entry.get("deletedAt")
        ) != deleted:
            return None
        return {**entry, "held": True}

    def _remember(self, world_id: str) -> None:
        """Read a world's entry again after it went to the trash, came back, or went for good."""

        self._last_read.pop(world_id, None)
        # Listing makes a missing folder, and `is_gone` would take the empty one for an answer.
        if self.paths.worlds.is_dir():
            world_catalog.list_worlds(
                paths=self.paths, only=frozenset({world_id}), seen=self._last_read
            )

    def bring_back(self, world_id: str) -> bool:
        """Put the sound file of a world back that a stop left put aside; whether the world is
        at its place now. Under the caller's application lock. OSError (busy) while it is held.

        An open tab saves into such a world before anyone has looked at the list: it must not be
        told that its world is gone."""

        if not self.is_valid_id(world_id):
            return False
        path = world_catalog.world_db_path(world_id, paths=self.paths)
        held = damaged_worlds.damage_state(world_id, self.paths, self._moving) == "held"
        if not path.exists() and held:
            raise world_held()
        return path.exists()

    def purge_damaged(self, world_id: str, owner_sub: str) -> bool:
        removed = damaged_worlds.purge_damaged(world_id, owner_sub, self.paths)
        self._last_read.pop(world_id, None)
        return removed

    def is_gone(self, world_id: str) -> bool:
        # Without the folder itself (its drive is away) nothing is known about the world.
        return (
            self.is_valid_id(world_id)
            and self.paths.worlds.is_dir()
            and not world_catalog.world_db_path(world_id, paths=self.paths).exists()
            and not set_aside_files(world_id, self.paths)
        )

    # The way back to a damaged world (T-439-2): by its id, never by opening it.
    def require_damaged_owner(self, world_id: str, owner_sub: str) -> str:
        return damaged_worlds.require_damaged_owner(world_id, owner_sub, self.paths, self._moving)

    def damage_state(self, world_id: str) -> str | None:
        return damaged_worlds.damage_state(world_id, self.paths, self._moving)

    def damaged_details(self, world_id: str) -> dict[str, str]:
        entry = damaged_worlds.damaged_entry(world_id, self.paths)
        return {"title": str(entry["title"]), "backupUrl": str(entry["backupUrl"])}

    def write_revision_floor(self, world_id: str) -> None:
        damaged_worlds.write_revision_floor(world_id, self.paths)

    def forget_removal(self, world_id: str) -> None:
        damaged_worlds.forget_note(world_id, self.paths)

    def put_aside(self, world_id: str) -> Path:
        return damaged_worlds.put_aside(world_id, self.paths)

    def check_local_backup(self, name: str, backups: Path) -> None:
        try:
            with restore.staged_backup(name, backups):
                pass
        except ValueError as error:
            raise BackupRestoreFailed() from error

    def check_version(self, world_id: str, ref: str) -> None:
        if not damaged_worlds.version_is_whole(world_id, ref, self.paths):
            raise BackupRestoreFailed()

    def list_trash(self, owner_sub: str) -> list[WorldSummary]:
        records, _, held = self._read_list(owner_sub, deleted=True)
        return [_summary(record) for record in (*records, *held)]

    def list_previews(self, owner_sub: str) -> builtins.list[WorldSummary]:
        records = world_catalog.list_worlds(owner_sub, paths=self.paths, preview=True)
        return [_summary(record) for record in records]

    def create(
        self, title: str, backup_url: str, owner_sub: str, request_key: str | None = None
    ) -> WorldSummary:
        if request_key is not None:
            return _summary(
                world_request.create_requested_world(
                    self.paths, title, backup_url, owner_sub, request_key
                )
            )
        return _summary(
            world_catalog.create_world(title, backup_url, owner_sub=owner_sub, paths=self.paths)
        )

    def find_requested(
        self, title: str, backup_url: str, owner_sub: str, request_key: str
    ) -> WorldSummary | None:
        found = world_request.find_requested_world(
            self.paths,
            owner_sub,
            world_request.SCOPE_CREATE,
            request_key,
            world_request.create_fingerprint(title, backup_url),
        )
        return _summary(found) if found else None

    def create_preview(self, title: str, owner_sub: str) -> WorldSummary:
        created = world_catalog.create_world(
            title, "", owner_sub=owner_sub, paths=self.paths, preview=True
        )
        self._remember(created["id"])  # held later, it must not be listed as a world
        return _summary(created)

    def require_owner(self, world_id: str, owner_sub: str | None) -> None:
        world_catalog.require_owner(world_id, owner_sub, paths=self.paths)

    def discard_preview(self, world_id: str, owner_sub: str | None) -> None:
        try:
            world_catalog.discard_preview_world(world_id, owner_sub=owner_sub, paths=self.paths)
        except sqlite3.Error as error:
            # It cannot say that it is a preview, so it stays; opening a new one goes on (T-522).
            raise RequestInvalid("This preview cannot be read.") from error

    def expired_previews(self) -> list[str]:
        return world_catalog.expired_previews(paths=self.paths)

    def finish_promotion(self, world_id: str) -> WorldSummary:
        self._last_read.pop(world_id, None)  # a world now: it is listed while it is held
        promoted = world_catalog.finish_promotion(world_id, paths=self.paths)
        self._remember(world_id)
        return _summary(promoted)

    def rename(self, world_id: str, title: str, owner_sub: str) -> WorldSummary:
        renamed = world_catalog.rename_world(world_id, title, owner_sub, paths=self.paths)
        self._remember(world_id)
        return _summary(renamed)

    def set_backup_url(self, world_id: str, backup_url: str) -> str:
        return world_catalog.set_backup_url(world_id, backup_url, paths=self.paths)

    def open(self, world_id: str, owner_sub: str | None = None) -> OpenedWorld:
        # Opening migrates, so creates a database that is missing: never while another process
        # removes the world (T-536). A world held so is busy, like one another program holds.
        reading = (
            self._world_locks.reading(world_id, wait=self._open_wait)
            if self._world_locks is not None and self.is_valid_id(world_id)
            else contextlib.nullcontext()
        )
        try:
            with reading:
                return self._open(world_id, owner_sub)
        except sqlite3.Error as error:
            if is_damage(error):
                if self._structured_logger is not None:
                    self._structured_logger.event(
                        "warning",
                        "world.damaged",
                        world_id=world_id,
                        **CopyCheck("damaged", "open", error).log_fields(),
                    )
                raise WorldDamaged() from error
            raise

    def _open(self, world_id: str, owner_sub: str | None) -> OpenedWorld:
        if not self.is_valid_id(world_id):
            raise InvalidWorldId("Invalid world id.")
        owner = world_catalog.get_world_owner(world_id, paths=self.paths)
        if owner is None:
            raise FileNotFoundError("This world does not exist.")
        if owner_sub is not None and owner != owner_sub:
            raise PermissionError("This world belongs to a different account.")
        paths = self.paths_for(world_id)
        migrated = schema.initialize(paths.documents.database)
        if migrated or _mirrors_are_stale(paths.documents.database):
            self.refresh_mirrors(world_id)
        unreadable: list[str] = []
        record = next(
            (
                world
                # None: a preview of the example world is opened by its id too, and says so.
                for world in world_catalog.list_worlds(
                    owner_sub=owner_sub,
                    paths=self.paths,
                    preview=None,
                    unreadable=unreadable,
                    only=frozenset({world_id}),  # the other worlds are not read (T-552)
                )
            ),
            None,
        )
        if record is None and world_id in unreadable:
            # It was read a moment ago: held since, not gone.
            raise world_held()
        if record is None:
            raise FileNotFoundError("This world does not exist.")
        return OpenedWorld(_summary(record), paths)

    def paths_for(self, world_id: str) -> WorldPaths:
        if not self.is_valid_id(world_id):
            raise InvalidWorldId("Invalid world id.")
        manuscripts = self.paths.data / "manuscripts" / world_id
        story_worlds = self.paths.data / "profiles" / world_id
        manuscripts.mkdir(parents=True, exist_ok=True)
        story_worlds.mkdir(parents=True, exist_ok=True)
        return WorldPaths(
            DocumentLocation(
                database=world_catalog.world_db_path(world_id, paths=self.paths),
                backups=self.paths.data / "backups" / world_id,
                manuscript_mirrors=manuscripts,
                story_world_mirrors=story_worlds,
            )
        )

    def delete(self, world_id: str, owner_sub: str) -> bool:
        changed = world_catalog.delete_world(world_id, owner_sub=owner_sub, paths=self.paths)
        self._remember(world_id)
        return changed

    def restore(self, world_id: str, owner_sub: str) -> WorldRestore:
        restored = world_catalog.restore_world(world_id, owner_sub=owner_sub, paths=self.paths)
        self._remember(world_id)
        return restored

    def purge(self, world_id: str, owner_sub: str, deleted_at: str | None = None) -> bool:
        removed = world_purge.purge_world(
            world_id, owner_sub=owner_sub, paths=self.paths, deleted_at=deleted_at
        )
        self._remember(world_id)
        return removed

    def assign_owner(self, world_id: str, owner_sub: str) -> None:
        path = world_catalog.world_db_path(world_id, paths=self.paths)
        with connection(path) as database:
            database.execute(
                "INSERT OR REPLACE INTO meta(key,value) VALUES('owner_sub',?)",
                (owner_sub,),
            )

    def prepare_restore(
        self,
        staged: Path,
        owner_sub: str,
        previous_revisions: dict[str, int],
        restore_id: str,
        target: Path,
        request: RestoreRequest | None = None,
        *,
        older_state: bool = True,
        keep_writing_days: bool = False,
    ) -> None:
        """Make a staged database the one that becomes the world: everything the world must
        say about itself is in it before it is put in place, in the same step (T-436)."""
        schema.initialize(staged)
        revisions.advance_restore_revisions(
            previous_revisions, db_path=staged, older_state=older_state
        )
        with connection(staged) as database:
            database.executemany(
                "INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)",
                (("owner_sub", owner_sub), (_RESTORE_ID, restore_id), (_MIRRORS_STALE, "1")),
            )
            # The mark of an interrupted permanent deletion belongs to the file it was in.
            database.execute("DELETE FROM meta WHERE key=?", (PURGE_STARTED_KEY,))
        restore_receipts.carry_receipts(staged, target, request)
        if keep_writing_days:
            writing_days.carry_writing_days(staged, target)
            carry_title(staged, target)

    def check_restore_target(
        self,
        database: Path,
        owner_sub: str,
        previous_revisions: dict[str, int] | None,
        request: RestoreRequest | None = None,
    ) -> None:
        """Refuse to write into a world that is another account's, or that changed since it
        was kept as a version (`previous_revisions`; None for a deliberate way back)."""
        if database.is_file() and database.stat().st_size == 0:
            # Opening it would make an empty database of it (T-439-2).
            raise restore_failed()
        try:
            with connection(database, must_exist=True) as opened:
                # One moment: a restore that commits in between has a receipt and other revisions.
                opened.execute("BEGIN")
                row = opened.execute("SELECT value FROM meta WHERE key='owner_sub'").fetchone()
                if (row[0] if row and row[0] else config.LOCAL_OWNER) != owner_sub:
                    raise PermissionError("This world belongs to a different account.")
                # Before the revisions: a restore that was done meanwhile has raised them.
                restore_receipts.refuse_if_done(opened, request)
                current = {
                    kind: revisions.revision(kind, opened) for kind in previous_revisions or {}
                }
        except sqlite3.DatabaseError as error:
            # A database that is no world, or one that cannot say whose world it is.
            if "no such table" in str(error) or is_damage(error):
                raise restore_failed() from error
            raise
        if previous_revisions is not None and current != previous_revisions:
            raise RestoreTargetChanged()

    def is_restored(self, world_id: str, restore_id: str) -> bool:
        """Whether the world is what this very restore put in place."""
        path = world_catalog.world_db_path(world_id, paths=self.paths)
        return _meta(path, _RESTORE_ID) == restore_id

    def refresh_mirrors(self, world_id: str) -> bool:
        """Write the Markdown mirrors from the database; a failure is retried on opening."""
        location = self.paths_for(world_id).documents
        if not _refresh_mirrors(location):
            return False
        with connection(location.database, must_exist=True) as database:
            database.execute("DELETE FROM meta WHERE key=?", (_MIRRORS_STALE,))
        return True

    def adopt_mirrors(self, world_id: str) -> None:
        """Before a restore: adopt the mirrors that are still what the database gives."""
        location = self.paths_for(world_id).documents
        adopt_mirrors(location.database, location.manuscript_mirrors, location.story_world_mirrors)

    def finalize_restore(
        self,
        world_id: str,
        owner_sub: str,
        previous_revisions: dict[str, int],
    ) -> None:
        path = world_catalog.world_db_path(world_id, paths=self.paths)
        schema.initialize(path)
        revisions.advance_restore_revisions(previous_revisions, db_path=path)
        self.assign_owner(world_id, owner_sub)


__all__ = ["SQLiteWorldRepository"]
