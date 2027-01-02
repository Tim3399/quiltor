"""Renaming a world (T-655): who may, which titles, and what carries the new one."""

from __future__ import annotations

import io
import json
import unittest
import zipfile
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import cast

import _isolation  # noqa: F401

from quiltor.application.backups import BackupAuthorization
from quiltor.application.synchronization import SynchronizationUseCases
from quiltor.infrastructure.backup.snapshots import SnapshotStore
from quiltor.infrastructure.backup.sync_state import JsonSyncStateStore
from quiltor.infrastructure.persistence.adapters.documents import SQLiteDocumentRepository
from quiltor.infrastructure.persistence.adapters.worlds import SQLiteWorldRepository
from quiltor.infrastructure.persistence.sqlite import config
from tests.python.test_audit268_authz_routes import TwoAccountsTests
from tests.python.test_cloud_sync_application import _Remote
from tests.python.test_server_logging import _LiveServer


class RenameRouteTests(_LiveServer):
    def post(self, path: str, body: object) -> tuple[int, dict]:
        status, _, raw = self.request("POST", path, body)
        return status, json.loads(raw)

    def rename(self, title: object) -> tuple[int, dict]:
        return self.post("/api/worlds/rename", {"id": self.world_id, "title": title})

    def title(self) -> str:
        worlds = json.loads(self.request("GET", "/api/worlds")[2])["worlds"]
        return next(world["title"] for world in worlds if world["id"] == self.world_id)

    def manuscript(self) -> dict:
        return json.loads(self.request("GET", f"/api/manuscript?world={self.world_id}")[2])

    def test_the_new_title_is_answered_and_listed(self):
        status, body = self.rename("  Der   Hafen ")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["world"]["id"], self.world_id)
        self.assertEqual(body["world"]["title"], "Der Hafen")
        self.assertEqual(self.title(), "Der Hafen")

    def test_an_empty_too_long_or_missing_title_is_refused_and_changes_nothing(self):
        before = self.title()
        for title in ("", " \t ", "x" * 101, None, 5):
            with self.subTest(title=str(title)[:10]):
                status, body = self.rename(title)
                self.assertEqual(status, 400, body)
                self.assertEqual(body["error"]["code"], "request.invalid")
                self.assertEqual(body["error"]["params"]["field"], "title")
                self.assertEqual(self.title(), before)

    def test_a_world_in_the_trash_is_not_renamed(self):
        self.post("/api/worlds/delete", {"id": self.world_id})
        self.assertEqual(self.rename("Neu")[0], 404)

    def test_a_window_with_an_outdated_state_loses_no_text(self):
        """Window A has loaded, window B renames, A saves what it had; then B, which never saw
        that text, renames again."""
        opened = self.manuscript()
        self.assertEqual(self.rename("Aus dem zweiten Fenster")[0], 200)
        opened["payload"]["chapters"][0]["body"] = "Im ersten Fenster geschrieben"
        status, _, raw = self.request(
            "POST",
            f"/api/manuscript?world={self.world_id}",
            opened,
            {"If-Match": f'"{opened["revision"]}"'},
        )
        self.assertEqual(status, 200, raw[:400])
        self.assertEqual(self.rename("Noch einmal")[0], 200)
        chapter = self.manuscript()["payload"]["chapters"][0]
        self.assertEqual(chapter["body"], "Im ersten Fenster geschrieben")
        self.assertEqual(self.title(), "Noch einmal")

    def test_a_version_and_the_project_export_carry_the_new_title(self):
        self.rename("Der Hafen")
        status, body = self.post("/api/backup", {"worldId": self.world_id, "message": "Stand"})
        self.assertEqual(status, 200, body)
        index = (
            Path(self.application.application.worlds.data_directory)
            / "history"
            / self.world_id
            / "index.jsonl"
        )
        self.assertEqual(
            json.loads(index.read_text(encoding="utf-8").splitlines()[-1])["title"], "Der Hafen"
        )
        status, _, raw = self.request("GET", f"/api/project-transfer/export?world={self.world_id}")
        self.assertEqual(status, 200)
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            self.assertEqual(json.loads(archive.read("manifest.json"))["title"], "Der Hafen")

    def test_a_renamed_preview_of_the_example_world_is_a_world_of_its_own(self):
        preview = self.post("/api/worlds/open-example", {"lang": "de"})[1]["world"]
        status, body = self.post("/api/worlds/rename", {"id": preview["id"], "title": "Meine"})
        self.assertEqual(status, 200, body)
        self.assertNotIn("preview", body["world"])
        discarded = self.post("/api/worlds/discard-preview", {"id": preview["id"]})[1]
        self.assertIs(discarded["discarded"], False)


class RenameOwnerTests(TwoAccountsTests):
    def test_another_account_may_not_rename_the_world(self):
        status, _ = self.as_bob(
            "POST", "/api/worlds/rename", {"id": self.alices_world, "title": "Bobs Name"}
        )[:2]
        self.assertEqual(status, 403)
        world = self.application.application.worlds.open(self.alices_world)
        self.assertEqual(world.summary.title, "Alices Welt")


class RenameSyncTests(unittest.TestCase):
    def test_a_rename_is_uploaded_and_reaches_the_other_device(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        remote = _Remote()
        documents = SQLiteDocumentRepository()
        authorization = BackupAuthorization(remote.default_endpoint(), "token")
        world_id, devices = "", []
        for name in ("a", "b"):
            root = Path(folder.name).resolve() / name
            worlds = SQLiteWorldRepository(config.SQLitePaths.from_data_directory(root))
            worlds.prepare()
            if world_id:
                # The same world on a second device, as a restore from the server makes it.
                made = worlds.create("Welt", remote.default_endpoint(), "owner").id
                first = worlds.paths_for(made).documents.database
                first.rename(first.with_name(f"{world_id}.sqlite3"))
            else:
                world_id = worlds.create("Welt", remote.default_endpoint(), "owner").id
            history = SnapshotStore(root / "history", remote)
            sync = SynchronizationUseCases(
                worlds, documents, history, remote, JsonSyncStateStore(root / "sync")
            )
            devices.append((worlds, history, sync))

        def context(device: int):
            worlds, history, _ = devices[device]
            opened = worlds.open(world_id, "owner")
            place = opened.paths.documents
            return history.context(
                world_id,
                opened.summary.backup_url,
                place.database,
                place.manuscript_mirrors,
                place.story_world_mirrors,
                title=opened.summary.title,
            )

        def synchronize(device: int, action: str = "sync", **shown):
            sync = cast(SynchronizationUseCases, devices[device][2])
            return sync.synchronize(context(device), "owner", authorization, action, **shown)

        synchronize(0)
        status = devices[1][2].status(context(1), "owner", authorization)
        synchronize(
            1,
            "use-remote",
            expected_generation=status["remote"]["generation"],
            expected_local_fingerprint=status["localFingerprint"],
        )
        devices[0][0].rename(world_id, "Der Hafen", "owner")
        self.assertEqual(synchronize(0)["state"], "synced")
        self.assertEqual(synchronize(1)["state"], "synced")
        self.assertEqual(devices[1][0].open(world_id, "owner").summary.title, "Der Hafen")


if __name__ == "__main__":
    unittest.main()
