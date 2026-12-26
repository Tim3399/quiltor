"""Trash commands name a goal state, so a repeat after a lost answer is not an error (T-431-A).

Delete, restore and purge answer `{"ok": true}` the first time and `{"ok": true, "already":
true}` when the world is already where the caller wanted it. A repeat writes nothing, so no
document revision moves a second time. What stays an error: restoring a world that is gone
for good, purging a world that is alive, a world of another account.
"""

from __future__ import annotations

import contextlib
import os
import sqlite3
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.infrastructure.persistence.sqlite import config, world_catalog
from tests.python.test_example_world_preview import _Server

OK = {"ok": True}
ALREADY = {"ok": True, "already": True}


class WorldTrashIdempotencyTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        environment = patch.dict(
            os.environ, {"QUILTOR_HOST": "127.0.0.1", "QUILTOR_PUBLIC_URL": ""}
        )
        environment.start()
        self.addCleanup(environment.stop)
        self.server = _Server(self.root)
        self.addCleanup(self.temp.cleanup)
        self.addCleanup(self.server.close)
        self.paths = config.SQLitePaths.from_data_directory(self.root)

    def _create(self, title: str = "Nordhafen") -> str:
        status, payload, _ = self.server.json(
            "POST", "/api/worlds/create", {"title": title, "backupUrl": ""}
        )
        self.assertEqual(status, 200, payload)
        return payload["world"]["id"]

    def _command(self, name: str, world_id: str):
        status, payload, _ = self.server.json("POST", f"/api/worlds/{name}", {"id": world_id})
        return status, payload

    def _ids(self, path: str) -> list[str]:
        return [w["id"] for w in self.server.json("GET", path)[1]["worlds"]]

    def _revision(self, world_id: str) -> int:
        database = world_catalog.world_db_path(world_id, paths=self.paths)
        with contextlib.closing(sqlite3.connect(database)) as connection:
            rows = connection.execute(
                "SELECT value FROM meta WHERE key IN "
                "('manuscript_revision','figures_revision','storyboards_revision')"
            ).fetchall()
            return sum(int(value) for (value,) in rows)

    def test_a_repeated_delete_says_already_and_the_world_stays_in_the_trash(self) -> None:
        world = self._create()
        self.assertEqual(self._command("delete", world), (200, OK))
        self.assertEqual(self._command("delete", world), (200, ALREADY))
        self.assertEqual(self._ids("/api/worlds"), [])
        self.assertEqual(self._ids("/api/worlds/trash"), [world])

    def test_a_repeated_restore_says_already_and_the_world_stays_listed(self) -> None:
        world = self._create()
        self._command("delete", world)
        self.assertEqual(self._command("restore", world), (200, OK))
        self.assertEqual(self._command("restore", world), (200, ALREADY))
        self.assertEqual(self._ids("/api/worlds"), [world])
        self.assertEqual(self._ids("/api/worlds/trash"), [])

    def test_a_repeated_purge_says_already_and_nothing_is_left(self) -> None:
        world = self._create()
        self._command("delete", world)
        self.assertEqual(self._command("purge", world), (200, OK))
        self.assertEqual(self._command("purge", world), (200, ALREADY))
        self.assertEqual(self._ids("/api/worlds/trash"), [])
        self.assertFalse(world_catalog.world_db_path(world, paths=self.paths).exists())

    def test_a_repeat_moves_no_document_revision(self) -> None:
        world = self._create()
        self._command("delete", world)
        trashed = self._revision(world)
        self._command("delete", world)
        self.assertEqual(self._revision(world), trashed)
        self._command("restore", world)
        restored = self._revision(world)
        self.assertGreater(restored, trashed)
        self._command("restore", world)
        self.assertEqual(self._revision(world), restored)

    def test_what_cannot_come_back_or_is_alive_stays_an_error(self) -> None:
        gone = self._create("Weg")
        self._command("delete", gone)
        self._command("purge", gone)
        self.assertEqual(self._command("restore", gone)[0], 404)
        alive = self._create("Lebt")
        status, _ = self._command("purge", alive)
        self.assertEqual(status, 400)
        self.assertEqual(self._ids("/api/worlds"), [alive])
        self.assertEqual(self._command("restore", "0" * 31)[0], 400)

    def _simultaneously(self, name: str, world: str) -> list[tuple[int, dict]]:
        """The same command twice at the same moment, as two tabs or a retry would send it."""
        answers: list[tuple[int, dict]] = []
        barrier = threading.Barrier(2)

        def call() -> None:
            barrier.wait()
            answers.append(self._command(name, world))

        threads = [threading.Thread(target=call) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=20)
        return answers

    def test_two_simultaneous_commands_change_the_world_exactly_once(self) -> None:
        for name, prepare in (("delete", False), ("restore", True), ("purge", True)):
            with self.subTest(name):
                world = self._create(name)
                if prepare:
                    self._command("delete", world)
                answers = self._simultaneously(name, world)
                self.assertEqual([status for status, _ in answers], [200, 200], answers)
                # One answer is the change, the other says it was already there.
                self.assertCountEqual([body for _, body in answers], [OK, ALREADY])


if __name__ == "__main__":
    unittest.main()
