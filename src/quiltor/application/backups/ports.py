"""Ports required by local and remote backup use cases."""

from __future__ import annotations

from collections.abc import Callable
from contextlib import AbstractContextManager
from pathlib import Path
from typing import Any, Literal, Protocol

from quiltor.application.backups.types import (
    BackupAuthorization,
    RestoreLookup,
    RestoreRequest,
    WorldBackupContext,
)

# Who named a snapshot (contracts/persistence/history-labels). The store keeps it
# beside the history; the client words every kind but "manual" itself.
SnapshotKind = Literal[
    "manual",
    "automatic",
    "changes",
    "before-restore",
    "cloud-sync",
    "before-cloud-sync",
    "cloud-sync-conflict",
]


class BackupRepository(Protocol):
    @property
    def interval_seconds(self) -> int: ...
    @property
    def keep(self) -> int: ...
    def backup_if_due(self, database: Path, backups: Path) -> str | None:
        """ "ok" or "damaged" when a copy was made and checked."""
        ...

    def keep_damaged(self, database: Path, backups: Path) -> None: ...
    def list_local(self, backups: Path) -> list[dict[str, Any]]: ...
    def preview_local(self, name: str, backups: Path) -> dict[str, Any]: ...
    def restore_local(
        self,
        name: str,
        database: Path,
        backups: Path,
        previous_revisions: dict[str, int],
        request: RestoreRequest | None = None,
    ) -> None: ...
    def find_restore(
        self, database: Path, key: str, owner_sub: str | None = None
    ) -> RestoreLookup: ...
    # The manuscript state; its chapters are written in tree order (`chapters_in_tree_order`).
    # remember=False: a first run whose adoption failed leaves the ledger missing (F-438-5).
    def mirror_manuscript(
        self, manuscript: dict[str, Any], destination: Path, *, remember: bool = True
    ) -> None: ...
    def mirror_story_world(
        self, state: dict[str, Any], destination: Path, *, remember: bool = True
    ) -> None: ...
    def adopt_mirrors(self, database: Path, manuscripts: Path, story_world: Path) -> None: ...
    def safe_name(self, title: str) -> str: ...


class SnapshotHistory(Protocol):
    def context(
        self,
        world_id: str,
        endpoint_url: str,
        database: Path,
        manuscripts: Path,
        profiles: Path,
        title: str = "",
    ) -> WorldBackupContext: ...
    def world_copy_staging(self) -> AbstractContextManager[str]: ...
    # `context` is positional-only: SnapshotStore names it `ctx`, and no caller passes it
    # by keyword.
    def status(self, context: WorldBackupContext, /) -> dict[str, Any]: ...
    def entries(self, context: WorldBackupContext, /) -> list[dict[str, Any]]: ...
    def kinds(self, context: WorldBackupContext, /, entries: list[dict[str, Any]]) -> list[str]: ...
    def upload(
        self,
        context: WorldBackupContext,
        /,
        entry: dict[str, Any],
        authorization: BackupAuthorization,
    ) -> str | None: ...
    def commit(
        self,
        context: WorldBackupContext,
        /,
        message: str,
        push: bool,
        authorization: BackupAuthorization | None = None,
        *,
        kind: SnapshotKind = "manual",
    ) -> dict[str, Any]: ...
    def name_newest(self, context: WorldBackupContext, /, name: str) -> None: ...
    def adopt_label(
        self, context: WorldBackupContext, /, entry: dict[str, Any], kind: str
    ) -> None: ...
    def gather(
        self,
        context: WorldBackupContext,
        /,
        entry: dict[str, Any],
        fetch: Callable[[str], bytes],
    ) -> dict[str, bytes]: ...
    def restore(
        self,
        context: WorldBackupContext,
        /,
        entry: dict[str, Any],
        fetch: Callable[[str], bytes] | None = None,
        *,
        prepare: Callable[[Path], None] | None = None,
        guard: Callable[[Path], None] | None = None,
    ) -> dict[str, Any]: ...


class RemoteBackupGateway(Protocol):
    def default_endpoint(self) -> str: ...
    def push(
        self,
        context: WorldBackupContext,
        entry: dict[str, Any],
        read_blob: Callable[[str], bytes],
        authorization: BackupAuthorization,
    ) -> None: ...
    def put_label(
        self,
        context: WorldBackupContext,
        snapshot_id: str,
        kind: str,
        authorization: BackupAuthorization,
    ) -> None: ...
    def label(
        self,
        context: WorldBackupContext,
        snapshot_id: str,
        authorization: BackupAuthorization,
    ) -> str: ...
    def worlds(self, endpoint: str, authorization: BackupAuthorization) -> list[dict[str, Any]]: ...
    def snapshots(
        self, context: WorldBackupContext, authorization: BackupAuthorization
    ) -> list[dict[str, Any]]: ...
    def fetch_blob(
        self,
        context: WorldBackupContext,
        digest: str,
        authorization: BackupAuthorization,
    ) -> bytes: ...
    def account(self, endpoint: str, authorization: BackupAuthorization) -> dict[str, Any]: ...
    def sync_head(
        self, context: WorldBackupContext, authorization: BackupAuthorization
    ) -> dict[str, Any]: ...
    def compare_and_set_head(
        self,
        context: WorldBackupContext,
        expected_generation: int,
        snapshot_id: str,
        authorization: BackupAuthorization,
    ) -> dict[str, Any]: ...


class BackupLoginGateway(Protocol):
    def status(self, endpoint: str) -> dict[str, Any]: ...
    def begin(self, endpoint: str, redirect_uri: str, ui_locale: str | None = None) -> str: ...
    def sign_out(self, endpoint: str) -> None: ...
    def complete(self, code: str, state: str, redirect_uri: str) -> None: ...
    def access_token(self, endpoint: str, *, retry_now: bool = False) -> str: ...


__all__ = ["BackupLoginGateway", "BackupRepository", "RemoteBackupGateway", "SnapshotHistory"]
