"""A world held by another Quiltor process on the same data folder (T-536, N8).

A helper process holds the world's byte in `lifecycle.lock` as a second Quiltor would. Fixed
cases, not rounds of chance: S2 (a permanent removal against a restore from the trash) and S3 (a
damaged world's removal against its restore) are what the measurement found or could not reach.
"""

from __future__ import annotations

import os
import shutil
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.bootstrap.application import build_mcp_application_services, build_observability
from quiltor.infrastructure.persistence.sqlite import config, world_catalog
from quiltor.infrastructure.persistence.world_locks import (
    LOCK_FILE_NAME,
    MOVES_FILE_NAME,
    world_key,
)
from tests.python.test_damaged_world_recovery import TEXT, _settle, _World
from tests.python.test_example_world_preview import _Server
from tests.python.test_process_locks import Helper


class WorldHeldByAnotherProcessTests(_World, unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        environment = patch.dict(
            os.environ, {"QUILTOR_HOST": "127.0.0.1", "QUILTOR_PUBLIC_URL": ""}
        )
        environment.start()
        self.addCleanup(environment.stop)
        self.data = Path(self.temp.name)
        self.server = _Server(self.data)
        self.addCleanup(self.server.close)
        # Not about automatic versions: the worker lists the worlds as well, and that list may
        # put a file back before the other process holds it (T-233).
        self.server.application.periodic_versions = None
        self.paths = config.SQLitePaths.from_data_directory(self.data)
        self._make()

    def _other_process(self, *, shared: bool = False, file: str = LOCK_FILE_NAME) -> Helper:
        helper = Helper(self.data / file, world_key(self.world), shared=shared)
        self.addCleanup(helper.kill)
        self.assertEqual(helper.answer, "held")
        return helper

    def _post(self, path: str, body: dict) -> tuple[int, str]:
        status, answer, _ = self.server.json("POST", path, body)
        error = answer.get("error") if isinstance(answer, dict) else None
        return status, (error or {}).get("code", "")

    def _in_trash(self) -> bool:
        _, answer, _ = self.server.json("GET", "/api/worlds/trash")
        return self.world in {world["id"] for world in answer["worlds"]}

    def _timed(self, path: str, body: dict) -> tuple[int, str, float]:
        started = time.monotonic()
        status, code = self._post(path, body)
        return status, code, time.monotonic() - started

    # S2 ---------------------------------------------------------------------------------
    def test_a_permanent_removal_waits_for_another_process_then_answers_busy(self) -> None:
        self.assertEqual(self._post("/api/worlds/delete", {"id": self.world})[0], 200)
        before = sorted(p.name for p in self.data.rglob("*") if self.world in p.name)
        helper = self._other_process()
        status, code, took = self._timed("/api/worlds/purge", {"id": self.world})
        self.assertEqual((status, code), (503, "storage.locked"))
        self.assertGreater(took, 1.0, "it waited for the other process first")
        self.assertTrue(self._in_trash())
        self.assertEqual(
            sorted(p.name for p in self.data.rglob("*") if self.world in p.name), before
        )
        self.assertEqual(self._text(), TEXT)
        helper.release()
        self.assertEqual(self._post("/api/worlds/purge", {"id": self.world})[0], 200)

    def test_a_restore_from_the_trash_waits_for_another_process_then_answers_busy(self) -> None:
        self.assertEqual(self._post("/api/worlds/delete", {"id": self.world})[0], 200)
        helper = self._other_process()
        self.assertEqual(
            self._post("/api/worlds/restore", {"id": self.world}), (503, "storage.locked")
        )
        self.assertTrue(self._in_trash())
        helper.release()
        self.assertEqual(self._post("/api/worlds/restore", {"id": self.world})[0], 200)
        self.assertFalse(self._in_trash())

    # S3 ---------------------------------------------------------------------------------
    def test_a_damaged_world_is_neither_removed_nor_restored_while_another_process_holds_it(
        self,
    ) -> None:
        backup = self._keep_backup()
        damaged = self._damage("header")
        helper = self._other_process()
        self.assertEqual(
            self._post("/api/worlds/purge-damaged", {"id": self.world}), (503, "storage.locked")
        )
        status, answer, _ = self._restore("local", backup)
        self.assertEqual((status, answer["error"]["code"]), (503, "storage.locked"))
        self.assertEqual(self.database.read_bytes(), damaged)
        self.assertEqual(self._set_aside(), [])
        helper.release()
        self.assertEqual(self._restore("local", backup)[0], 200)
        self.assertEqual(self._text(), TEXT)

    def test_a_removal_waits_for_a_process_that_only_reads_the_world(self) -> None:
        self._other_process(shared=True)
        self.assertEqual(
            self._post("/api/worlds/delete", {"id": self.world}), (503, "storage.locked")
        )
        self.assertFalse(self._in_trash())
        self.assertEqual(self._text(), TEXT)

    def test_opening_a_world_waits_for_another_process_like_any_other_request(self) -> None:
        # F-536-10: the open route and the MCP server waited 0 s, every other way 1.55 s.
        self._other_process()
        status, code, took = self._timed("/api/worlds/open", {"id": self.world})
        self.assertEqual((status, code), (503, "storage.locked"))
        self.assertGreater(took, 1.0, "the open route waits like the others")
        worlds = build_mcp_application_services(build_observability(), self.paths).worlds
        started = time.monotonic()
        with self.assertRaises(OSError):
            worlds.open(self.world)
        self.assertGreater(time.monotonic() - started, 1.0, "the MCP server waits as well")

    def test_asking_for_the_backup_login_of_a_world_another_process_reads_does_not_wait(
        self,
    ) -> None:
        self._other_process(shared=True)
        started = time.monotonic()
        status, _, _ = self.server.json("GET", f"/api/backup/login?world={self.world}")
        self.assertEqual(status, 200)
        self.assertLess(time.monotonic() - started, 1.0, "a lookup holds the world shared")

    # what stays as it was ----------------------------------------------------------------
    def test_two_processes_open_and_save_the_same_world_at_once(self) -> None:
        self._other_process(shared=True)
        started = time.monotonic()
        self._save_text("Beide Prozesse lesen dieselbe Welt.")
        self.assertLess(time.monotonic() - started, 1.0, "a shared hold never waits")

    def test_a_world_another_process_changes_is_busy_for_a_save_and_nothing_else(self) -> None:
        self._other_process()
        status, answer, _ = self.server.json("GET", f"/api/manuscript?world={self.world}")
        self.assertEqual((status, answer["error"]["code"]), (503, "storage.locked"))
        status, answer, _ = self.server.json("GET", f"/api/manuscript?world={self.neighbour}")
        self.assertEqual(status, 200)

    # the list and the MCP server ---------------------------------------------------------
    def test_the_list_moves_nothing_back_while_another_process_moves_the_world(self) -> None:
        _settle(self.database)
        aside = self.backups / "damaged" / "world-20260101-000000-000000.sqlite3"
        aside.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(self.database, aside)
        helper = self._other_process(file=MOVES_FILE_NAME)
        self.assertTrue(self._listed()[self.world].get("held"))
        self.assertFalse(self.database.exists())
        self.assertTrue(aside.exists())
        helper.release()
        self.assertNotIn("held", self._listed()[self.world])
        self.assertTrue(self.database.exists())
        self.assertEqual(self._text(), TEXT)

    def test_the_mcp_server_does_not_open_a_world_another_process_removes(self) -> None:
        worlds = build_mcp_application_services(build_observability(), self.paths).worlds
        helper = self._other_process()
        with self.assertRaises(OSError) as raised:
            worlds.open(self.world)
        self.assertEqual(raised.exception.errno, 16)  # EBUSY: busy, try again
        helper.release()
        self.assertEqual(worlds.open(self.world).summary.title, "Kaputte Welt")
        self.assertTrue(world_catalog.world_db_path(self.world, paths=self.paths).exists())


if __name__ == "__main__":
    unittest.main()
