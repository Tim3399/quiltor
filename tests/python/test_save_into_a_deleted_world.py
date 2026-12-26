"""A save that arrives after its world was deleted for good makes no new file (T-230)."""

from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.infrastructure.persistence.sqlite import config, restore, revisions, world_catalog
from tests.python.test_example_world_preview import _Server


class SaveIntoADeletedWorld(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name).resolve()
        environment = patch.dict(
            os.environ, {"QUILTOR_HOST": "127.0.0.1", "QUILTOR_PUBLIC_URL": ""}
        )
        environment.start()
        self.addCleanup(environment.stop)
        self.server = _Server(self.root)
        self.addCleanup(self.temp.cleanup)
        self.addCleanup(self.server.close)
        self.paths = config.SQLitePaths.from_data_directory(self.root)

    def test_a_storyboard_save_is_404_and_leaves_no_file(self) -> None:
        status, payload, _ = self.server.json(
            "POST", "/api/worlds/create", {"title": "Nordhafen", "backupUrl": ""}
        )
        self.assertEqual(200, status, payload)
        world = payload["world"]["id"]
        database = world_catalog.world_db_path(world, paths=self.paths)
        status, stored, _ = self.server.json("GET", f"/api/storyboards?world={world}")
        self.assertEqual(200, status, stored)

        documents = self.server.application.documents
        save = documents.save_with_status

        def deleted_first(*args, **kwargs):
            # After the route found the world, before it writes: the world's files go.
            for suffix in ("", "-wal", "-shm"):
                database.with_name(database.name + suffix).unlink(missing_ok=True)
            return save(*args, **kwargs)

        with patch.object(documents, "save_with_status", deleted_first):
            status, answer, _ = self.server.json("PUT", f"/api/storyboards?world={world}", stored)

        self.assertEqual(404, status, answer)
        self.assertFalse(database.exists())

    def test_the_writers_below_refuse_to_make_the_file_too(self) -> None:
        database = self.root / "gone.sqlite3"
        with self.assertRaises(Exception):  # noqa: B017 - sqlite3 says it in its own words
            revisions.save_with_revision("storyboards", {"boards": [], "nodes": []}, 0, database)
        self.assertFalse(database.exists())
        with self.assertRaises(Exception):  # noqa: B017
            restore.backup_if_due(force=True, db_path=database, backups_dir=self.root / "copies")
        self.assertFalse(database.exists())


if __name__ == "__main__":
    unittest.main()
