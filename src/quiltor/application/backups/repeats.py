"""Recognising a restore that is asked for a second time with the same key (T-446)."""

from __future__ import annotations

import hashlib
import time
from collections import OrderedDict
from collections.abc import Callable, Mapping
from pathlib import Path

from quiltor.application.backup_manifest import SnapshotManifest
from quiltor.application.backups.errors import ConflictingRestoreRequest, RestoreTargetChanged
from quiltor.application.backups.ports import BackupRepository
from quiltor.application.backups.types import RestoreAnswer, RestoreReceipt
from quiltor.application.documents.ports import DocumentRepository
from quiltor.application.server_time import wire_time

_KEPT = 64
_KEPT_SECONDS = 3600.0


def restore_what(way: str, target: str) -> str:
    """What a key stands for: the way of restoring and what is restored."""

    return hashlib.sha256(f"{way}\0{target}".encode()).hexdigest()


class FirstSights:
    """The revisions a world had when a key was first seen, for as long as this process runs.

    A first attempt that failed leaves no receipt. When somebody saved since, its repeat must
    not succeed over that save.
    """

    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._seen: OrderedDict[tuple[Path, str], tuple[float, dict[str, int]]] = OrderedDict()

    def check(self, database: Path, key: str, revisions: Mapping[str, int]) -> None:
        now = self._clock()
        while self._seen and next(iter(self._seen.values()))[0] <= now - _KEPT_SECONDS:
            self._seen.popitem(last=False)
        first = self._seen.get((database, key))
        if first is None:
            self._seen[(database, key)] = (now, dict(revisions))
            if len(self._seen) > _KEPT:
                self._seen.popitem(last=False)
        elif first[1] != dict(revisions):
            raise RestoreTargetChanged()


class RestoreRepeats:
    """What a restore asked for with a key starts from: its receipt, or revisions to check."""

    def __init__(self, local: BackupRepository, documents: DocumentRepository) -> None:
        self._local = local
        self._documents = documents
        self._first_sights = FirstSights()

    def begin(
        self, database: Path, key: str | None, what: str, owner_sub: str | None = None
    ) -> tuple[RestoreReceipt | None, dict[str, int]]:
        if key is not None:
            found = self._local.find_restore(database, key, owner_sub)
            if found.receipt is not None:
                if found.receipt.what != what:
                    raise ConflictingRestoreRequest()
                return found.receipt, found.revisions or {}
            if found.revisions is not None:
                self._first_sights.check(database, key, found.revisions)
                return None, found.revisions
        return None, self._documents.revision_checkpoint(database)

    def receipt(self, database: Path, key: str | None, what: str) -> RestoreReceipt | None:
        """Only the receipt, nothing remembered: the look before a route decides anything."""
        found = self._local.find_restore(database, key).receipt if key is not None else None
        if found is not None and found.what != what:
            raise ConflictingRestoreRequest()
        return found


def restore_answer(entry: SnapshotManifest, *, dated: bool = False) -> RestoreAnswer:
    """What a restore answers, known before it begins: the receipt is written with the world.
    Dated, it names the version's moment with the server's offset (F-R2-2)."""

    answer: RestoreAnswer = {
        "ok": True,
        "restored": entry["id"],
        "files": len(entry.get("files", {})),
    }
    return {**answer, "created": wire_time(entry.get("created", ""))} if dated else answer


__all__ = ["FirstSights", "RestoreRepeats", "restore_answer", "restore_what"]
