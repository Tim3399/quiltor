"""Backup history, remote synchronization, restore, and login orchestration."""

from __future__ import annotations

import contextlib
import uuid
from contextlib import AbstractContextManager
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
from quiltor.application.backups.remote_stock import RemoteStock, RemoteVersions, server_content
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
        self._versions = RemoteVersions(remote, history)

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
        restored: list[tuple[WorldBackupContext, dict[str, Any]]] | None = None,
    ) -> dict[str, Any]:
        """`stock` (from `prepare_remote`) restores without the network; without it the list
        and the files are fetched here, and `authorization` is needed. `restored` is then told
        which version was taken over, for `adopt_remote_label`."""
        with self._observer.observe("backup", "restore_remote"):
            try:
                return self._restore_remote(
                    world_id,
                    owner_sub,
                    snapshot_id,
                    endpoint,
                    authorization,
                    request_key,
                    stock,
                    restored,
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
        restored: list[tuple[WorldBackupContext, dict[str, Any]]] | None = None,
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
        entry, fetch, kind = self._versions.source(context, snapshot_id, authorization, stock)

        answer = restore_answer(entry, dated=True)
        request = RestoreRequest(request_key, what, answer) if request_key else None
        adopt_mirrors(self._local, location)
        with server_content():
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
        self._history.adopt_label(context, entry, kind)
        if stock is None and restored is not None:
            restored.append((context, entry))
        # Derived files; what fails here is written when the world is opened.
        with contextlib.suppress(Exception):  # the authoritative restore already committed
            self._worlds.refresh_mirrors(world_id)
        return {**answer, "title": entry.get("title", "")}

    def adopt_remote_label(
        self,
        context: WorldBackupContext,
        entry: dict[str, Any],
        authorization: BackupAuthorization,
        locked: AbstractContextManager[Any],
    ) -> None:
        """Ask who named a restored version and record it. It waits for the endpoint, so the
        caller holds no lock; `locked` is taken for the writing alone (T-163)."""
        kind = self._versions.kind(context, entry, authorization)
        with locked:
            self._history.adopt_label(context, entry, kind)

    def prepare_remote(
        self, context: WorldBackupContext, snapshot_id: str, authorization: BackupAuthorization
    ) -> RemoteStock:
        """See RemoteVersions.prepare (T-525)."""
        with self._observer.observe("backup", "prepare_remote"):
            return self._versions.prepare(context, snapshot_id, authorization)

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

    def begin_login(self, endpoint: str, redirect_uri: str, ui_locale: str | None = None) -> str:
        return self._login.begin(endpoint, redirect_uri, ui_locale)

    def end_login(self, endpoint: str) -> None:
        self._login.sign_out(endpoint)

    def complete_login(self, code: str, state: str, redirect_uri: str) -> None:
        self._login.complete(code, state, redirect_uri)

    def access_token(self, endpoint: str, *, retry_now: bool = False) -> str:
        return self._login.access_token(endpoint, retry_now=retry_now)


__all__ = ["BackupUseCases"]
