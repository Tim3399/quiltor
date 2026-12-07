"""What a restore keeps of the world it is about to replace (T-439)."""

from __future__ import annotations

import contextlib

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


def adopt_mirrors(local: BackupRepository, location: DocumentLocation) -> None:
    """The mirror ledger's first run needs the state before the restore (T-438). Derived
    files never keep the author from restoring."""
    with contextlib.suppress(Exception):
        local.adopt_mirrors(
            location.database, location.manuscript_mirrors, location.story_world_mirrors
        )


__all__ = ["adopt_mirrors", "keep_before_restore"]
