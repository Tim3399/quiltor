"""Backup history, remote synchronization, restore, and login orchestration."""

from __future__ import annotations

import contextlib
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from quiltor.application.backups.before_restore import adopt_mirrors, keep_before_restore
from quiltor.application.backups.errors import (
    BackupSnapshotNotFound,
    RestoreAlreadyDone,
)
from quiltor.application.backups.ports import (
    BackupLoginGateway,
    BackupRepository,
    RemoteBackupGateway,
    SnapshotHistory,
)
from quiltor.application.backups.repeats import RestoreRepeats, restore_answer, restore_what
from quiltor.application.backups.types import (
    BackupAuthorization,
    RestoreReceipt,
    RestoreRequest,
    WorldBackupContext,
)
from quiltor.application.documents.ports import DocumentRepository
from quiltor.application.documents.types import DocumentLocation
from quiltor.application.telemetry import UseCaseObserver
from quiltor.application.worlds.ports import WorldRepository


@dataclass(frozen=True)
class RemoteStock:
    """A server version ready to restore without the network (T-525): its manifest entry and
    the files the local history did not hold, each checked against the manifest."""

    entry: dict[str, Any]
    blobs: dict[str, bytes]


def _pick(available: list[dict[str, Any]], snapshot_id: str) -> dict[str, Any]:
    if not available:
        raise BackupSnapshotNotFound(params={"operation": "restore"})
    entry = (
        next(
            (
                snapshot
                for snapshot in reversed(available)
                if snapshot["id"] == snapshot_id or snapshot["id"].startswith(snapshot_id)
            ),
            None,
        )
        if snapshot_id
        else available[-1]
    )
    if entry is None:
        raise BackupSnapshotNotFound(params={"operation": "restore"})
    return entry


class BackupUseCases:
    def __init__(
        self,
        worlds: WorldRepository,
        documents: DocumentRepository,
        local_backups: BackupRepository,
        history: SnapshotHistory,
        remote: RemoteBackupGateway,
        login: BackupLoginGateway,
        observer: UseCaseObserver,
    ) -> None:
        self._worlds = worlds
        self._documents = documents
        self._local = local_backups
        self._history = history
        self._remote = remote
        self._login = login
        self._observer = observer
        self._repeats = RestoreRepeats(local_backups, documents)

    def list_local(self, backups: Path) -> list[dict[str, Any]]:
        return self._local.list_local(backups)

    def preview_local(self, name: str, location: DocumentLocation) -> dict[str, Any]:
        with self._observer.observe("backup", "preview_local"):
            return self._local.preview_local(name, location.backups)

    def storage_location(self, location: DocumentLocation) -> dict[str, Any]:
        backups = self._local.list_local(location.backups)
        return {
            "databasePath": str(location.database),
            "backupDirectory": str(location.backups),
            "lastSuccessfulBackup": backups[0]["created"] if backups else None,
            "scope": "application-host",
            "canOpenFolder": False,
            "intervalSeconds": self._local.interval_seconds,
            "keep": self._local.keep,
        }

    def restore_local(
        self, name: str, location: DocumentLocation, request_key: str | None = None
    ) -> dict[str, Any]:
        with self._observer.observe("backup", "restore_local"):
            what = restore_what("local", name)
            receipt, checkpoint = self._repeats.begin(location.database, request_key, what)
            if receipt is not None:
                return dict(receipt.answer)
            request = RestoreRequest(request_key, what, {"ok": True}) if request_key else None
            adopt_mirrors(self._local, location)
            try:
                self._local.restore_local(
                    name, location.database, location.backups, checkpoint, request
                )
            except RestoreAlreadyDone as done:
                return dict(done.receipt.answer)
            try:
                manuscript = self._documents.load("manuscript", location.database)
                story_world = self._documents.load("figures", location.database)
                self._local.mirror_manuscript(manuscript, location.manuscript_mirrors)
                self._local.mirror_story_world(story_world, location.story_world_mirrors)
            except Exception:  # noqa: BLE001 - the authoritative restore already committed
                return {"ok": True, "warnings": ["backup.mirror_failed"]}
            return {"ok": True}

    def context(
        self,
        world_id: str,
        endpoint_url: str,
        location: DocumentLocation,
        *,
        title: str = "",
    ) -> WorldBackupContext:
        return self._history.context(
            world_id,
            endpoint_url,
            location.database,
            location.manuscript_mirrors,
            location.story_world_mirrors,
            title=title,
        )

    def status(self, context: WorldBackupContext) -> dict[str, Any]:
        return self._history.status(context)

    def commit(
        self,
        context: WorldBackupContext,
        message: str,
        push: bool,
        authorization: BackupAuthorization | None = None,
    ) -> dict[str, Any]:
        with self._observer.observe("backup", "commit"):
            return self._history.commit(context, message, push, authorization)

    def default_endpoint(self) -> str:
        return self._remote.default_endpoint()

    def list_remote_worlds(
        self, endpoint: str, authorization: BackupAuthorization
    ) -> list[dict[str, Any]]:
        with self._observer.observe("backup", "list_remote_worlds"):
            return self._remote.worlds(endpoint, authorization)

    def endpoint_for_world(self, world_id: str, owner_sub: str) -> str:
        opened = self._worlds.open(world_id, owner_sub)
        return opened.summary.backup_url or self.default_endpoint()

    def restore_remote(
        self,
        world_id: str,
        owner_sub: str,
        snapshot_id: str,
        endpoint: str,
        authorization: BackupAuthorization | None,
        request_key: str | None = None,
        *,
        stock: RemoteStock | None = None,
    ) -> dict[str, Any]:
        """`stock` (from `prepare_remote`) restores without the network; without it the list
        and the files are fetched here, and `authorization` is needed."""
        with self._observer.observe("backup", "restore_remote"):
            try:
                return self._restore_remote(
                    world_id, owner_sub, snapshot_id, endpoint, authorization, request_key, stock
                )
            except RestoreAlreadyDone as done:
                return self._remote_answer(world_id, owner_sub, done.receipt)

    def _remote_answer(
        self, world_id: str, owner_sub: str, receipt: RestoreReceipt
    ) -> dict[str, Any]:
        """A receipt holds no title; the restored world has it."""
        title = self._worlds.open(world_id, owner_sub).summary.title
        return {**receipt.answer, "title": title}

    def _restore_remote(
        self,
        world_id: str,
        owner_sub: str,
        snapshot_id: str,
        endpoint: str,
        authorization: BackupAuthorization | None,
        request_key: str | None,
        stock: RemoteStock | None = None,
    ) -> dict[str, Any]:
        database = self._worlds.paths_for(world_id).documents.database
        what = restore_what("server", snapshot_id)
        receipt, previous_revisions = self._repeats.begin(database, request_key, what, owner_sub)
        if receipt is not None:
            return self._remote_answer(world_id, owner_sub, receipt)
        try:
            opened = self._worlds.open(world_id, owner_sub)
        except FileNotFoundError:
            opened = None
        paths = opened.paths if opened is not None else self._worlds.paths_for(world_id)
        location = paths.documents
        context = self.context(
            world_id,
            endpoint,
            location,
            title=opened.summary.title if opened is not None else "",
        )
        if self._documents.exists(location.database):
            keep_before_restore(self._history, self._local, context, location)
        if stock is not None:
            entry = stock.entry
            blobs = stock.blobs

            def fetch(digest: str) -> bytes:
                return blobs[digest]  # a file gone from the history since fails before the swap

        else:
            if authorization is None:
                raise BackupSnapshotNotFound(params={"operation": "restore"})
            entry = _pick(self._remote.snapshots(context, authorization), snapshot_id)
            remote_authorization = authorization

            def fetch(digest: str) -> bytes:
                return self._remote.fetch_blob(context, digest, remote_authorization)

        answer = {**restore_answer(entry), "created": entry.get("created", "")}
        request = RestoreRequest(request_key, what, answer) if request_key else None
        adopt_mirrors(self._local, location)
        self._history.restore(
            context,
            entry,
            fetch=fetch,
            prepare=lambda staged: self._worlds.prepare_restore(
                staged,
                owner_sub,
                previous_revisions,
                uuid.uuid4().hex,
                location.database,
                request,
            ),
            guard=lambda database: self._worlds.check_restore_target(
                database, owner_sub, previous_revisions, request
            ),
        )
        # Derived files; what fails here is written when the world is opened.
        with contextlib.suppress(Exception):  # the authoritative restore already committed
            self._worlds.refresh_mirrors(world_id)
        return {**answer, "title": entry.get("title", "")}

    def prepare_remote(
        self, context: WorldBackupContext, snapshot_id: str, authorization: BackupAuthorization
    ) -> RemoteStock:
        """Everything a restore from the server needs, fetched and checked, holding no lock and
        writing nothing (T-525). `context` comes from the caller's lock: making it here could
        bring back the folders of a world removed meanwhile."""
        with self._observer.observe("backup", "prepare_remote"):
            entry = _pick(self._remote.snapshots(context, authorization), snapshot_id)
            blobs = self._history.gather(
                context,
                entry,
                lambda digest: self._remote.fetch_blob(context, digest, authorization),
            )
            return RemoteStock(entry, blobs)

    def version_restored(
        self, location: DocumentLocation, revision_id: str, request_key: str | None
    ) -> RestoreReceipt | None:
        """The receipt of this very request, for what a route does before a restore begins."""
        what = restore_what("version", revision_id)
        return self._repeats.receipt(location.database, request_key, what)

    def restore_version(
        self,
        context: WorldBackupContext,
        location: DocumentLocation,
        world_id: str,
        owner_sub: str,
        revision_id: str,
        request_key: str | None = None,
        promote: bool = False,
    ) -> dict[str, Any]:
        """Put a version from the world's own local history back in place.

        Shaped like _restore_remote without the endpoint: the current state is kept
        as "Before restore" first, so the author can go back, and every blob comes
        from the local store (`fetch=None`). A missing blob fails before the swap.
        """
        with self._observer.observe("backup", "restore_version"):
            what = restore_what("version", revision_id)
            receipt, previous_revisions = self._repeats.begin(
                location.database, request_key, what, owner_sub
            )
            if receipt is not None:
                return dict(receipt.answer)
            entry = next(
                (
                    candidate
                    for candidate in reversed(self._history.entries(context))
                    if revision_id and candidate["id"] == revision_id
                ),
                None,
            )
            if entry is None:
                raise BackupSnapshotNotFound(params={"operation": "restore_version"})
            if self._documents.exists(location.database):
                keep_before_restore(self._history, self._local, context, location)
            answer = restore_answer(entry)
            request = RestoreRequest(request_key, what, answer, promote) if request_key else None
            adopt_mirrors(self._local, location)
            try:
                self._history.restore(
                    context,
                    entry,
                    fetch=None,
                    prepare=lambda staged: self._worlds.prepare_restore(
                        staged,
                        owner_sub,
                        previous_revisions,
                        uuid.uuid4().hex,
                        location.database,
                        request,
                    ),
                    guard=lambda database: self._worlds.check_restore_target(
                        database, owner_sub, previous_revisions, request
                    ),
                )
            except RestoreAlreadyDone as done:
                return dict(done.receipt.answer)
            try:
                refreshed = self._worlds.refresh_mirrors(world_id)
            except Exception:  # noqa: BLE001 - the authoritative restore already committed
                refreshed = False
            return answer if refreshed else {**answer, "warnings": ["backup.mirror_failed"]}

    def login_status(self, endpoint: str) -> dict[str, Any]:
        return self._login.status(endpoint)

    def begin_login(self, endpoint: str, redirect_uri: str) -> str:
        return self._login.begin(endpoint, redirect_uri)

    def end_login(self, endpoint: str) -> None:
        self._login.sign_out(endpoint)

    def complete_login(self, code: str, state: str, redirect_uri: str) -> None:
        self._login.complete(code, state, redirect_uri)

    def access_token(self, endpoint: str, *, retry_now: bool = False) -> str:
        return self._login.access_token(endpoint, retry_now=retry_now)


__all__ = ["BackupUseCases"]
