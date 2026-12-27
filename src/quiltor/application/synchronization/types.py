"""Values crossing the synchronization boundary."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Literal, NotRequired, TypedDict

from quiltor.application.backup_manifest import SyncHead
from quiltor.application.backups.types import RemoteAccount
from quiltor.domain.json_values import JsonObject

SyncState = Literal["synced", "conflict", "unlinked", "local-pending", "remote-pending"]

SyncWarning = Literal["sync.state_not_saved"]


class PendingPush(TypedDict):
    """A version sent to the server whose head may or may not have moved."""

    expectedGeneration: int
    snapshotId: str
    fingerprint: str


class PendingPull(TypedDict):
    """A version of the server that is being put in place of the world."""

    restoreId: str
    generation: int
    snapshotId: str
    targetFingerprint: str
    safetySnapshotId: str
    previousRevisions: dict[str, int]


class SavedSync(TypedDict, total=False):
    """What was kept of the last synchronization. It comes from a file, so any field may be
    missing or hold something else: whoever relies on one checks it."""

    baseGeneration: int
    baseSnapshotId: str | None
    baseFingerprint: str
    lastSyncedAt: str
    pending: PendingPush
    pendingPull: PendingPull


class SyncAnswer(TypedDict):
    """How a world stands beside the server (contracts/backup/sync-v1.md)."""

    ok: Literal[True]
    configured: Literal[True]
    endpoint: str
    mode: Literal["manual"]
    state: SyncState
    localFingerprint: str
    baseGeneration: int | None
    # A conflict the server found passes its head on as it came.
    remote: SyncHead | Mapping[str, object]
    lastSyncedAt: str | None
    account: RemoteAccount
    reloadRequired: NotRequired[bool]
    localSnapshotId: NotRequired[str]
    warnings: NotRequired[list[SyncWarning]]


class SyncPreview(TypedDict):
    ok: Literal[True]
    generation: int
    snapshotId: str
    documents: dict[str, JsonObject]


__all__ = [
    "PendingPull",
    "PendingPush",
    "SavedSync",
    "SyncAnswer",
    "SyncPreview",
    "SyncState",
    "SyncWarning",
]
