"""A server version fetched ahead of a restore, so the restore needs no network (T-525)."""

from __future__ import annotations

import contextlib
from collections.abc import Callable, Generator
from dataclasses import dataclass
from typing import Any

from quiltor.application.backup_manifest import BackupContractError
from quiltor.application.backups.errors import (
    BackupGatewayError,
    BackupRestoreFailed,
    BackupServerAnswer,
    BackupServerFailed,
    BackupSnapshotNotFound,
)
from quiltor.application.backups.ports import RemoteBackupGateway, SnapshotHistory
from quiltor.application.backups.types import BackupAuthorization, WorldBackupContext
from quiltor.application.errors import ApplicationUnavailable
from quiltor.application.synchronization.errors import SyncGatewayFailure

#: What a check of the manifest and its files says when the backup server sent them wrong.
SERVER_CONTENT_CODES = frozenset(
    {
        "invalid_backup_manifest",
        "unsupported_backup_format",
        "backup_content_integrity",
        "backup_content_unavailable",
        "backup_id_mismatch",
        "backup_world_mismatch",
        "backup_path_collision",
    }
)


@contextlib.contextmanager
def server_content() -> Generator[None]:
    """A manifest or file from the backup server that fails its check is the server's fault
    (T-537); what fails on this machine, a link in the path or a target that is no world,
    is not, and stays a failed restore (F-537-3)."""
    try:
        yield
    except BackupContractError as exc:
        if exc.code in SERVER_CONTENT_CODES:
            raise BackupGatewayError(params={"operation": "restore_remote"}) from exc
        raise BackupRestoreFailed() from exc


@dataclass(frozen=True)
class RemoteStock:
    """A server version ready to restore without the network: its manifest entry and the
    files the local history did not hold, each checked against the manifest."""

    entry: dict[str, Any]
    blobs: dict[str, bytes]
    kind: str = ""

    def read(self, digest: str) -> bytes:
        """A file of the version. One gone from the history since it was fetched fails before
        the swap, as a race on this machine the author may simply repeat (F-537-7)."""
        try:
            return self.blobs[digest]
        except KeyError:
            raise ApplicationUnavailable(params={"operation": "restore_remote"}) from None


def pick_snapshot(available: list[dict[str, Any]], snapshot_id: str) -> dict[str, Any]:
    """The newest version whose id is or starts with `snapshot_id`; the newest of all without
    one."""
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


def remote_kind(
    remote: RemoteBackupGateway,
    history: SnapshotHistory,
    context: WorldBackupContext,
    entry: dict[str, Any],
    authorization: BackupAuthorization,
) -> str:
    """Who named this version, as the endpoint has it; "" where it says nothing (T-163).
    It is only asked where its answer could be used."""
    if not history.takes_label(entry):
        return ""
    try:
        return remote.label(context, str(entry["id"]), authorization)
    except (BackupServerAnswer, BackupServerFailed, BackupContractError, SyncGatewayFailure):
        return ""  # an endpoint without labels, none for this version, or not reached


class RemoteVersions:
    def __init__(self, remote: RemoteBackupGateway, history: SnapshotHistory) -> None:
        self._remote = remote
        self._history = history

    def prepare(
        self, context: WorldBackupContext, snapshot_id: str, authorization: BackupAuthorization
    ) -> RemoteStock:
        """Everything a restore from the server needs, fetched and checked, holding no lock and
        writing nothing. `context` comes from the caller's lock: making it here could bring
        back the folders of a world removed meanwhile."""
        entry = pick_snapshot(self._remote.snapshots(context, authorization), snapshot_id)
        blobs = self._history.gather(
            context,
            entry,
            lambda digest: self._remote.fetch_blob(context, digest, authorization),
        )
        return RemoteStock(entry, blobs, self.kind(context, entry, authorization))

    def kind(
        self,
        context: WorldBackupContext,
        entry: dict[str, Any],
        authorization: BackupAuthorization,
    ) -> str:
        return remote_kind(self._remote, self._history, context, entry, authorization)

    def source(
        self,
        context: WorldBackupContext,
        snapshot_id: str,
        authorization: BackupAuthorization | None,
        stock: RemoteStock | None,
    ) -> tuple[dict[str, Any], Callable[[str], bytes], str]:
        """The version to restore and how to read its files: from `stock` without the
        network, else from the server. Who named it is only known from `stock`: the caller
        holds the application lock here, so it asks afterwards."""
        if stock is not None:
            return stock.entry, stock.read, stock.kind
        if authorization is None:
            raise BackupSnapshotNotFound(params={"operation": "restore"})
        entry = pick_snapshot(self._remote.snapshots(context, authorization), snapshot_id)
        return (
            entry,
            lambda digest: self._remote.fetch_blob(context, digest, authorization),
            "",
        )
