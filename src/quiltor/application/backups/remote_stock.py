"""A server version fetched ahead of a restore, so the restore needs no network (T-525)."""

from __future__ import annotations

import contextlib
from collections.abc import Callable, Generator
from dataclasses import dataclass
from typing import Any

from quiltor.application.backup_manifest import BackupContractError
from quiltor.application.backups.errors import BackupGatewayError, BackupSnapshotNotFound
from quiltor.application.backups.ports import RemoteBackupGateway, SnapshotHistory
from quiltor.application.backups.types import BackupAuthorization, WorldBackupContext


@contextlib.contextmanager
def server_content() -> Generator[None]:
    """The manifest and every file it names came from the backup server: what fails their
    check is the server's fault, not the author's request (T-537)."""
    try:
        yield
    except BackupContractError as exc:
        raise BackupGatewayError(params={"operation": "restore_remote"}) from exc


@dataclass(frozen=True)
class RemoteStock:
    """A server version ready to restore without the network: its manifest entry and the
    files the local history did not hold, each checked against the manifest."""

    entry: dict[str, Any]
    blobs: dict[str, bytes]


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
        return RemoteStock(entry, blobs)

    def source(
        self,
        context: WorldBackupContext,
        snapshot_id: str,
        authorization: BackupAuthorization | None,
        stock: RemoteStock | None,
    ) -> tuple[dict[str, Any], Callable[[str], bytes]]:
        """The version to restore and how to read its files: from `stock` without the
        network, else from the server."""
        if stock is not None:
            blobs = stock.blobs
            # A file gone from the history since fails before the swap.
            return stock.entry, lambda digest: blobs[digest]
        if authorization is None:
            raise BackupSnapshotNotFound(params={"operation": "restore"})
        entry = pick_snapshot(self._remote.snapshots(context, authorization), snapshot_id)
        return entry, lambda digest: self._remote.fetch_blob(context, digest, authorization)
