"""The thread that keeps automatic versions of the worlds the author works on (T-233).

A save copies the world into a staging folder where a version is due; the thread compresses the
copy, makes room within the allowance, appends the version and thins the older ones out. Nothing
of a world's history changes before that last step, so a dropped job leaves nothing behind.
"""

from __future__ import annotations

import contextlib
import shutil
import sqlite3
import sys
import threading
import uuid
from collections import deque
from collections.abc import Callable
from contextlib import AbstractContextManager
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path

from quiltor.application.backups import WorldBackupContext
from quiltor.application.backups.types import CopyCheck
from quiltor.application.documents import DocumentLocation
from quiltor.application.observability import StructuredLogger
from quiltor.application.worlds import WorldUseCases
from quiltor.infrastructure.backup import periodic
from quiltor.infrastructure.backup.pruning import Version, WorldVersions, fit
from quiltor.infrastructure.backup.snapshots import SnapshotStore
from quiltor.infrastructure.backup.sync_state import JsonSyncStateStore, UnreadableSyncState
from quiltor.infrastructure.persistence.world_locks import WorldFileLocks, world_key
from quiltor.infrastructure.platform.ports import ProcessLockTimeout

STAGING_NAME = "periodic-staging"
STAGING_LOCK_NAME = "periodic.lock"
MOST_WAITING = 4
LOCAL_ALLOWANCE = 1024 * 1024 * 1024
#: The version that is not made yet, in the plan of what has to go for it.
_NEW = "new"


@dataclass(frozen=True)
class _Job:
    world_id: str
    owner_sub: str
    title: str
    location: DocumentLocation
    folder: Path
    #: The date of the state the copy holds.
    made: datetime
    #: The history as it was when the copy was taken.
    stamp: str


@dataclass(slots=True)
class PeriodicVersions:
    store: SnapshotStore
    sync_states: JsonSyncStateStore
    locks: WorldFileLocks
    lock: AbstractContextManager[object]
    worlds: Callable[[], WorldUseCases]
    logger: StructuredLogger
    check_copy: Callable[[Path], CopyCheck]
    #: The bytes an account's automatic versions may take on a hosted server, 0 for none; None
    #: on a local one, where each world has its own.
    account_allowance: int | None = None
    disk_low: Callable[[int], bool] = lambda _size: False
    now: Callable[[], datetime] = datetime.now
    _token: str = field(default_factory=lambda: uuid.uuid4().hex)
    _waiting: deque[_Job] = field(default_factory=deque)
    _busy: set[str] = field(default_factory=set)
    _changed: threading.Condition = field(default_factory=threading.Condition)
    _thread: threading.Thread | None = None
    _stopping: bool = False
    #: Set by the thread once it holds the lock that keeps its staging folders from a sweep.
    _ready: threading.Event = field(default_factory=threading.Event)
    _locks_work: bool = False

    @property
    def _data(self) -> Path:
        return self.worlds().data_directory

    def stopped(self, world_id: str) -> periodic.Stopped | None:
        """Why automatic versions have stopped for the world, for the Versions dialog."""
        if self.account_allowance == 0:
            return None
        return periodic.stopped(self.store.history_dir / world_id)

    # ------------------------------------------------------------------ the save

    def before_save(
        self, world_id: str, title: str, location: DocumentLocation, owner_sub: str
    ) -> None:
        """Called under the application lock before a save is written; never fails it."""
        try:
            self._before_save(world_id, title, location, owner_sub)
        except Exception as error:  # noqa: BLE001 -- an automatic version never keeps a save out
            self._failed(world_id, error)

    def _before_save(
        self, world_id: str, title: str, location: DocumentLocation, owner_sub: str
    ) -> None:
        if self.account_allowance == 0:
            return
        history = self.store.history_dir / world_id
        now = self.now()
        seen = periodic.last_save(history)
        if not periodic.due(seen, now):
            if seen is not None and now.timestamp() - seen >= periodic.TOUCH_SECONDS:
                periodic.touch(history, now)
            return
        with self._changed:
            if self._stopping or world_id in self._busy or len(self._waiting) >= MOST_WAITING:
                return
        size = periodic.world_bytes(
            location.database, location.manuscript_mirrors, location.story_world_mirrors
        )
        if size > periodic.MOST_BYTES:
            periodic.note_stopped(history, "size")
            return
        if self.disk_low(2 * size) or not periodic.room_on_disk(self._data, size):
            periodic.note_stopped(history, "disk")
            return
        if not self._started():
            periodic.note_stopped(history, "locks")
            return
        folder = self._data / STAGING_NAME / f"{self._token}-{uuid.uuid4().hex}"
        folder.mkdir(parents=True)
        try:
            context = self._context(world_id, title, location)
            periodic.stage(location.database, self.store.mirror_files(context), folder)
            job = _Job(
                world_id,
                owner_sub,
                title,
                location,
                folder,
                datetime.fromtimestamp(seen) if seen is not None else now,
                self.store.history_stamp(context),
            )
        except BaseException:
            shutil.rmtree(folder, ignore_errors=True)
            raise
        periodic.touch(history, now)
        with self._changed:
            self._busy.add(world_id)
            self._waiting.append(job)
            self._changed.notify_all()

    def _context(self, world_id: str, title: str, location: DocumentLocation) -> WorldBackupContext:
        return self.store.context(
            world_id,
            "",
            location.database,
            location.manuscript_mirrors,
            location.story_world_mirrors,
            title,
        )

    # ------------------------------------------------------------------ the thread

    def _started(self) -> bool:
        with self._changed:
            if self._thread is None:
                self._thread = threading.Thread(
                    target=self._run, name="periodic-versions", daemon=True
                )
                self._thread.start()
        self._ready.wait(5)
        return self._locks_work

    def _run(self) -> None:
        lock_file = self._data / STAGING_LOCK_NAME
        try:
            with self.locks.process_locks.hold(
                lock_file, world_key(self._token), timeout=1
            ) as state:
                self._locks_work = state == "held"
                if self._locks_work:
                    self._sweep(lock_file)
                self._ready.set()
                self._work()
        except Exception as error:  # noqa: BLE001 -- housekeeping never ends a server
            self._failed("", error)
        finally:
            self._ready.set()

    def _sweep(self, lock_file: Path) -> None:
        """Remove the staging folders of servers that are gone: their lock is free."""
        root = self._data / STAGING_NAME
        for folder in root.iterdir() if root.is_dir() else ():
            token = folder.name.partition("-")[0]
            if token == self._token:
                continue
            with (
                contextlib.suppress(ProcessLockTimeout),
                self.locks.process_locks.hold(lock_file, world_key(token), timeout=0) as state,
            ):
                if state == "held":
                    shutil.rmtree(folder, ignore_errors=True)

    def _work(self) -> None:
        while True:
            with self._changed:
                while not self._waiting and not self._stopping:
                    self._changed.wait()
                if self._stopping:
                    return
                job = self._waiting.popleft()
            try:
                self._make(job)
            except Exception as error:  # noqa: BLE001 -- the next sitting tries again
                self._failed(job.world_id, error)
            finally:
                shutil.rmtree(job.folder, ignore_errors=True)
                with self._changed:
                    self._busy.discard(job.world_id)
                    self._changed.notify_all()

    def wait_idle(self, timeout: float = 30) -> bool:
        with self._changed:
            return self._changed.wait_for(lambda: not self._busy, timeout)

    def close(self, timeout: float) -> None:
        with self._changed:
            self._stopping = True
            while self._waiting:
                job = self._waiting.popleft()
                shutil.rmtree(job.folder, ignore_errors=True)
                self._busy.discard(job.world_id)
            self._changed.notify_all()
            thread = self._thread
        if thread is not None:
            thread.join(timeout=timeout)

    # ------------------------------------------------------------------ one version

    def _make(self, job: _Job) -> None:
        history = self.store.history_dir / job.world_id
        check = self.check_copy(job.folder / periodic.DATABASE_NAME)
        if check.health == "damaged":
            self.logger.event(
                "warning", "world.damaged", world_id=job.world_id, **check.log_fields()
            )
            return
        files = periodic.staged_files(job.folder)
        staged = job.folder / "blobs"
        digests = periodic.compress(files, staged)
        context = self._context(job.world_id, job.title, job.location)
        if self.store.newest_holds(context, digests):
            return
        try:
            own = self._versions(context)
            others = [self._versions(other) for other in self._other_worlds(job)]
        except UnreadableSyncState as error:
            self.logger.event("warning", "history.sync_state_unreadable", file=str(error))
            periodic.note_stopped(history, "data")
            return
        if own is None:
            periodic.note_stopped(history, "data")
            return
        new = {
            digest: (staged / digest).stat().st_size
            for digest in set(digests.values())
            if digest not in own[0].sizes
        }
        planned = WorldVersions(
            job.world_id,
            [*own[0].versions, Version(_NEW, job.made, frozenset(new))],
            {**own[0].sizes, **new},
            frozenset({*own[0].protected, _NEW}),
        )
        known = [other for other in others if other is not None]
        allowance = LOCAL_ALLOWANCE if self.account_allowance is None else self.account_allowance
        removed, used = fit([planned, *(view for view, _ in known)], allowance, self.now())
        for view, stamp in known:
            self._thin(self._context_of(view.name), removed[view.name], stamp)
        with self.locks.changing_history(job.world_id) as free:
            if not free:
                return
            with self.lock:
                # An unchanged stamp is an unchanged index: what the newest version holds
                # was compared above and is not read again under the application lock.
                if not self._alive(job) or self.store.history_stamp(context) != job.stamp:
                    return
                if used <= allowance:
                    self.store.append_periodic(context, files, staged, job.made)
                    periodic.note_stopped(history, None)
                else:
                    periodic.note_stopped(history, "space")
            gone = removed[job.world_id] - {_NEW}
            # What was the newest until now thins like any other from here on.
            now_held = self._versions(context)
            if now_held is not None:
                view, stamp = now_held
                gone |= fit([view], sys.maxsize, self.now())[0][job.world_id]
                self._apply(context, gone - set(view.protected), stamp)

    def _versions(self, context: WorldBackupContext) -> tuple[WorldVersions, str] | None:
        """The automatic versions of a world as `fit` reads them, and the stamp of the history."""
        referenced = self.sync_states.referenced_versions(context.root.name)
        stamp = self.store.history_stamp(context, referenced)
        found = self.store.automatic_versions(context)
        if found is None:
            return None
        automatic, protected = found
        only, sizes = self.store.periodic_holdings(context, self.store.entries(context))
        versions = [
            Version(
                entry["id"],
                datetime.fromisoformat(entry["created"]).replace(tzinfo=None),
                only[entry["id"]],
            )
            for entry in automatic
        ]
        view = WorldVersions(context.root.name, versions, sizes, protected | referenced)
        return view, stamp

    def _context_of(self, world_id: str) -> WorldBackupContext:
        return self._context(world_id, "", self.worlds().paths_for(world_id).documents)

    def _other_worlds(self, job: _Job) -> list[WorldBackupContext]:
        """The account's other worlds, which share its allowance; none on a local server."""
        if self.account_allowance is None:
            return []
        worlds = self.worlds()
        with self.lock:
            owned = [*worlds.list(job.owner_sub), *worlds.list_trash(job.owner_sub)]
        return [self._context_of(world["id"]) for world in owned if world["id"] != job.world_id]

    def _thin(self, context: WorldBackupContext, gone: set[str], stamp: str) -> None:
        if not gone:
            return
        with self.locks.changing_history(context.root.name) as free:
            if free:
                self._apply(context, gone, stamp)

    def _apply(self, context: WorldBackupContext, gone: set[str], stamp: str) -> None:
        referenced = self.sync_states.referenced_versions(context.root.name)
        self.store.apply_pruning(context, gone, stamp, referenced)

    def _alive(self, job: _Job) -> bool:
        """Whether the world is still there and well: one that has become damaged or held since
        the save gets nothing written into its history."""
        return any(
            world["id"] == job.world_id and not (world.get("damaged") or world.get("held"))
            for world in self.worlds().list(job.owner_sub)
        )

    def _failed(self, world_id: str, error: Exception) -> None:
        # sqlite3 errors and the file system's: the message may name a path, the type does not.
        kind = "database" if isinstance(error, sqlite3.Error) else type(error).__name__
        self.logger.event("warning", "history.periodic_failed", world_id=world_id, error_type=kind)
