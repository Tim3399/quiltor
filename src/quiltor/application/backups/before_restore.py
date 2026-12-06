"""What a restore keeps of the world it is about to replace (T-439)."""

from __future__ import annotations

from quiltor.application.backups.ports import BackupRepository, SnapshotHistory
from quiltor.application.backups.types import WorldBackupContext
from quiltor.application.documents.types import DocumentLocation
from quiltor.application.errors import WorldDamaged


def keep_before_restore(
    history: SnapshotHistory,
    local: BackupRepository,
    context: WorldBackupContext,
    location: DocumentLocation,
) -> None:
    """Keep the current state. A damaged one is put aside instead of becoming the newest
    version, and must not keep the author from restoring."""
    try:
        history.commit(
            context, "Before restore", push=False, authorization=None, kind="before-restore"
        )
    except WorldDamaged:
        local.keep_damaged(location.database, location.backups)


__all__ = ["keep_before_restore"]
