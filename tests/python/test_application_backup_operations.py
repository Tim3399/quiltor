"""Backup orchestration stays usable through application ports on a fresh machine."""

from __future__ import annotations

import tempfile
import unittest
from collections.abc import Callable
from pathlib import Path
from typing import Any, cast
from unittest.mock import MagicMock

import _isolation  # noqa: F401

from quiltor.application.backup_manifest import SnapshotManifest
from quiltor.application.backups import BackupUseCases, WorldBackupContext
from quiltor.application.backups.ports import SnapshotHistory
from quiltor.application.backups.remote_stock import RemoteVersions
from quiltor.application.documents import DocumentLocation
from quiltor.application.synchronization.errors import SyncGatewayFailure
from quiltor.application.telemetry import UseCaseObserver
from quiltor.application.worlds import WorldPaths, WorldRepository
from tests.python.narrowing import present


class _FreshWorlds:
    def __init__(self, root: Path) -> None:
        self.data_directory = root
        self.worlds_directory = root / "worlds"
        self.finalized: tuple[str, str, dict[str, int]] | None = None

    def is_valid_id(self, world_id: str) -> bool:
        return world_id == "remote-world"

    def open(self, world_id: str, owner_sub: str | None = None):
        raise FileNotFoundError("fresh machine")

    def paths_for(self, world_id: str) -> WorldPaths:
        return WorldPaths(
            DocumentLocation(
                database=self.worlds_directory / f"{world_id}.sqlite3",
                backups=self.data_directory / "backups" / world_id,
                manuscript_mirrors=self.data_directory / "manuscripts" / world_id,
                story_world_mirrors=self.data_directory / "profiles" / world_id,
            )
        )

    def prepare_restore(
        self,
        staged: Path,
        owner_sub: str,
        previous_revisions: dict[str, int],
        restore_id: str,
        target: Path,
        request: Any = None,
        *,
        older_state: bool = True,
        keep_writing_days: bool = False,
    ) -> None:
        assert keep_writing_days, "what was written stays counted (T-204)"
        assert older_state, "a restore brings an older state back"
        assert restore_id
        self.finalized = (staged.name, owner_sub, previous_revisions)

    def refresh_mirrors(self, world_id: str) -> bool:
        return True


class _Snapshots:
    def __init__(self) -> None:
        self.restored: tuple[WorldBackupContext, dict, Callable[[str], bytes] | None] | None = None
        self.adopted: list[tuple[str, str]] = []

    def takes_label(self, entry: dict) -> bool:
        return True

    def adopt_label(self, context: WorldBackupContext, entry: dict, kind: str) -> None:
        self.adopted.append((entry["id"], kind))

    def context(
        self,
        world_id: str,
        endpoint_url: str,
        database: Path,
        manuscripts: Path,
        profiles: Path,
        title: str = "",
    ) -> WorldBackupContext:
        return WorldBackupContext(
            Path("history"), database, manuscripts, profiles, endpoint_url, title
        )

    def restore(
        self, context: WorldBackupContext, entry: dict, fetch=None, *, prepare=None, guard=None
    ) -> dict:
        self.restored = (context, entry, fetch)
        assert prepare is not None and guard is not None
        prepare(Path("staged.sqlite3"))
        return {"snapshot": entry["id"]}

    def commit(self, context, message, push, authorization=None, *, kind="manual") -> dict:
        raise AssertionError("a fresh world must not create a pre-restore snapshot")


class _RecordingSnapshots(_Snapshots):
    def __init__(self) -> None:
        super().__init__()
        self.commits: list[tuple[str, str]] = []

    def commit(self, context, message, push, authorization=None, *, kind="manual") -> dict:
        self.commits.append((message, kind))
        return {"ok": True}


class ApplicationBackupOperationTests(unittest.TestCase):
    def test_remote_restore_does_not_require_a_preexisting_local_world(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            worlds = _FreshWorlds(Path(directory))
            snapshots = _Snapshots()
            remote = MagicMock()
            remote.snapshots.return_value = [
                {"id": "snapshot-1", "title": "Remote title", "created": "now"}
            ]
            remote.fetch_blob.return_value = b"blob"
            documents = MagicMock()
            documents.exists.return_value = False
            documents.revision_checkpoint.return_value = {
                "manuscript": 0,
                "figures": 0,
            }
            # Partial fakes: only what restore_remote reaches is implemented.
            backups = BackupUseCases(
                cast(WorldRepository, worlds),
                documents,
                MagicMock(),
                cast(SnapshotHistory, snapshots),
                remote,
                MagicMock(),
                UseCaseObserver(MagicMock(), MagicMock()),
            )

            remote.label.return_value = "manual"
            restored: list = []
            result = backups.restore_remote(
                "remote-world",
                "restoring-owner",
                "snapshot",
                "https://backup.test",
                MagicMock(),
                restored=restored,
            )
            # The restore runs under the application lock: who named it is asked afterwards.
            remote.label.assert_not_called()
            documents.exists.return_value = True  # the world is restored by now
            for context, entry in restored:
                backups.adopt_remote_label(context, entry, MagicMock(), MagicMock())
            self.assertEqual(snapshots.adopted[-1], ("snapshot-1", "manual"))

            self.assertEqual(
                worlds.finalized,
                (
                    "staged.sqlite3",
                    "restoring-owner",
                    {"manuscript": 0, "figures": 0},
                ),
            )
            self.assertEqual(result.get("restored"), "snapshot-1")
            self.assertEqual(result.get("title"), "Remote title")
            context, _, fetch = present(snapshots.restored)
            self.assertEqual(context.endpoint_url, "https://backup.test")
            self.assertEqual(present(fetch)("digest"), b"blob")

    def test_restoring_over_an_existing_world_labels_the_safety_snapshot(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            worlds = _FreshWorlds(Path(directory))
            snapshots = _RecordingSnapshots()
            remote = MagicMock()
            remote.snapshots.return_value = [
                {"id": "snapshot-1", "title": "Remote title", "created": "now"}
            ]
            documents = MagicMock()
            documents.exists.return_value = True
            documents.revision_checkpoint.return_value = {"manuscript": 0}
            backups = BackupUseCases(
                cast(WorldRepository, worlds),
                documents,
                MagicMock(),
                cast(SnapshotHistory, snapshots),
                remote,
                MagicMock(),
                UseCaseObserver(MagicMock(), MagicMock()),
            )

            backups.restore_remote(
                "remote-world", "owner", "snapshot", "https://backup.test", MagicMock()
            )

            self.assertEqual(snapshots.commits, [("Before restore", "before-restore")])

    def test_a_version_fetched_beforehand_keeps_the_label_it_came_with(self) -> None:
        history, remote = MagicMock(), MagicMock()
        history.takes_label.return_value = True
        remote.snapshots.return_value = [{"id": "snapshot-1", "created": "now"}]
        remote.label.return_value = "manual"
        versions = RemoteVersions(remote, history)

        stock = versions.prepare(MagicMock(), "snapshot", MagicMock())

        self.assertEqual(versions.source(MagicMock(), "snapshot", None, stock)[2], "manual")
        remote.label.side_effect = SyncGatewayFailure("sync.unavailable", status=502)
        self.assertEqual(versions.prepare(MagicMock(), "snapshot", MagicMock()).kind, "")

    def test_a_label_is_not_written_for_a_world_removed_meanwhile(self) -> None:
        history, documents, remote = MagicMock(), MagicMock(), MagicMock()
        history.takes_label.return_value = True
        remote.label.return_value = "manual"
        backups = BackupUseCases(
            MagicMock(),
            documents,
            MagicMock(),
            history,
            remote,
            MagicMock(),
            UseCaseObserver(MagicMock(), MagicMock()),
        )
        documents.exists.return_value = False

        backups.adopt_remote_label(
            MagicMock(), cast(SnapshotManifest, {"id": "snapshot-1"}), MagicMock(), MagicMock()
        )

        history.adopt_label.assert_not_called()


if __name__ == "__main__":
    unittest.main()
