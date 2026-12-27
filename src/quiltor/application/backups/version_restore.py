"""Putting a version from a world's own local history back in place."""

from __future__ import annotations

import uuid
from typing import Any

from quiltor.application.backups.before_restore import adopt_mirrors, keep_before_restore
from quiltor.application.backups.errors import BackupSnapshotNotFound, RestoreAlreadyDone
from quiltor.application.backups.ports import BackupRepository, SnapshotHistory
from quiltor.application.backups.repeats import RestoreRepeats, restore_answer, restore_what
from quiltor.application.backups.types import RestoreRequest, WorldBackupContext
from quiltor.application.documents.ports import DocumentRepository
from quiltor.application.documents.types import DocumentLocation
from quiltor.application.worlds.ports import WorldRepository


def restore_from_history(
    history: SnapshotHistory,
    local: BackupRepository,
    worlds: WorldRepository,
    documents: DocumentRepository,
    repeats: RestoreRepeats,
    context: WorldBackupContext,
    location: DocumentLocation,
    world_id: str,
    owner_sub: str,
    revision_id: str,
    request_key: str | None,
    promote: bool,
) -> dict[str, Any]:
    """Shaped like a restore from the server without the endpoint: the current state is kept
    as "Before restore" first, so the author can go back, and every blob comes from the local
    store (`fetch=None`). A missing blob fails before the swap.
    """
    what = restore_what("version", revision_id)
    receipt, previous_revisions = repeats.begin(location.database, request_key, what, owner_sub)
    if receipt is not None:
        return dict(receipt.answer)
    entry = next(
        (
            candidate
            for candidate in reversed(history.entries(context))
            if revision_id and candidate["id"] == revision_id
        ),
        None,
    )
    if entry is None:
        raise BackupSnapshotNotFound(params={"operation": "restore_version"})
    if documents.exists(location.database):
        keep_before_restore(history, local, context, location)
    answer = restore_answer(entry)
    request = RestoreRequest(request_key, what, answer, promote) if request_key else None
    adopt_mirrors(local, location)
    try:
        history.restore(
            context,
            entry,
            fetch=None,
            prepare=lambda staged: worlds.prepare_restore(
                staged,
                owner_sub,
                previous_revisions,
                uuid.uuid4().hex,
                location.database,
                request,
                keep_writing_days=True,
            ),
            guard=lambda database: worlds.check_restore_target(
                database, owner_sub, previous_revisions, request
            ),
        )
    except RestoreAlreadyDone as done:
        return dict(done.receipt.answer)
    try:
        refreshed = worlds.refresh_mirrors(world_id)
    except Exception:  # noqa: BLE001 - the authoritative restore already committed
        refreshed = False
    return answer if refreshed else {**answer, "warnings": ["backup.mirror_failed"]}


__all__ = ["restore_from_history"]
