"""Thinning out a history: what goes, in which order, and who is held apart (T-233 R9, R12)."""

from __future__ import annotations

import json
import os
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.infrastructure.backup.snapshots import _manifest_digests
from quiltor.infrastructure.persistence import staging_sweep
from quiltor.infrastructure.persistence.sqlite import config
from quiltor.infrastructure.persistence.world_locks import (
    LOCK_FILE_NAME,
    WorldFileLocks,
    world_key,
)
from quiltor.infrastructure.platform import system
from quiltor.infrastructure.platform.adapters import no_follow
from quiltor.infrastructure.platform.adapters import process_locks as adapter
from tests.python.test_backup_snapshots import SnapshotStoreCase
from tests.python.test_damaged_world_recovery import _World
from tests.python.test_example_world_preview import _Server
from tests.python.test_process_locks import Helper


class ApplyTests(SnapshotStoreCase):
    def setUp(self):
        super().setUp()
        self.ctx = self._world("w1")
        self.ids = []
        for text in ("one", "two", "three"):
            self._write(self.ctx, text)
            self.store.commit(self.ctx, text, False, kind="periodic")
            self.ids.append(self.store.entries(self.ctx)[-1]["id"])

    def _blobs(self):
        return {p.parent.name + p.name for p in (self.ctx.root / "blobs").rglob("*") if p.is_file()}

    def _named(self):
        return {
            digest
            for entry in self.store.entries(self.ctx)
            for digest in _manifest_digests(entry, self.ctx.root.name).values()
        }

    def _age(self):
        # A prune leaves what is younger than an hour.
        for blob in (self.ctx.root / "blobs").rglob("*"):
            if blob.is_file():
                os.utime(blob, (0, 0))

    def _apply(self, *gone):
        self._age()
        return self.store.apply_pruning(self.ctx, set(gone), self.store.history_stamp(self.ctx))

    def test_the_version_its_label_and_its_blobs_go_and_its_parent_is_noted(self):
        orphan = self.ctx.root / "blobs" / "ab" / ("c" * 62)
        orphan.parent.mkdir(exist_ok=True)
        orphan.write_bytes(b"left by a write that stopped")
        self.assertTrue(self._apply(self.ids[1]))
        self.assertEqual(
            [self.ids[0], self.ids[2]], [e["id"] for e in self.store.entries(self.ctx)]
        )
        self.assertNotIn(self.ids[1], (self.ctx.root / "labels.jsonl").read_text())
        self.assertIn(self.ids[0], (self.ctx.root / "labels.jsonl").read_text())
        self.assertEqual(self._named(), self._blobs())
        note = json.loads((self.ctx.root / "pruned.jsonl").read_text().splitlines()[-1])
        self.assertEqual({"id": self.ids[1], "parent": self.ids[0]}, note)

    def test_a_history_that_changed_since_the_plan_is_left_alone(self):
        stamp = self.store.history_stamp(self.ctx)
        self._write(self.ctx, "four")
        self.store.commit(self.ctx, "four", False)
        self.assertFalse(self.store.apply_pruning(self.ctx, {self.ids[0]}, stamp))
        self.assertEqual(4, len(self.store.entries(self.ctx)))

    def _fresh(self, world):
        ctx, ids = self._world(world), []
        for text in ("one", "two", "three"):
            self._write(ctx, text)
            self.store.commit(ctx, text, False, kind="periodic")
            ids.append(self.store.entries(ctx)[-1]["id"])
        return ctx, ids

    def test_a_stop_after_any_step_leaves_no_entry_without_its_blobs(self):
        class Stopped(Exception):
            pass

        def stopping(original, done, stop_at, name):
            def run(*args, **kwargs):
                result = original(*args, **kwargs)
                done.append(name)
                if len(done) == stop_at:
                    raise Stopped
                return result

            return run

        stops = []
        for stop_at in range(1, 5):
            self.ctx, ids = self._fresh(f"stop{stop_at}")
            done: list[str] = []
            with (
                patch.object(
                    self.store,
                    "_note_pruned",
                    stopping(self.store._note_pruned, done, stop_at, "note"),
                ),
                patch.object(
                    no_follow._Directory,
                    "remove",
                    stopping(no_follow._Directory.remove, done, stop_at, "blob"),
                ),
                patch.object(
                    no_follow._Directory,
                    "put",
                    stopping(no_follow._Directory.put, done, stop_at, "put"),
                ),
            ):
                try:
                    self._apply(ids[1])
                except Stopped:
                    stops.append(done[-1])
            self.assertLessEqual(self._named(), self._blobs(), f"after step {stop_at}: {done}")
        self.assertEqual(["note", "put", "put", "blob"], stops)

    def test_a_blob_the_system_keeps_stays_for_the_next_run(self):
        with patch.object(no_follow._Directory, "remove", side_effect=PermissionError("held open")):
            self.assertTrue(self._apply(self.ids[1]))
        self.assertGreater(len(self._blobs()), len(self._named()))
        self.assertTrue(self._apply(self.ids[0]))
        self.assertEqual(self._named(), self._blobs())

    def test_the_start_sweep_takes_a_half_written_index(self):
        data = self.root / "data"
        folder = data / "history" / ("a" * 32)
        folder.mkdir(parents=True)
        staged = folder / ".quiltor-history-0123abcd"
        staged.write_bytes(b"half")
        os.utime(staged, (0, 0))
        staging_sweep.sweep_orphaned_staging(data)
        self.assertFalse(staged.exists())


class HistoryLockTests(unittest.TestCase):
    """Who may append or thin out on its own, and whom that holds up."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.data = Path(temp.name)
        table = adapter.ByteRangeLocks(system.process_locks()._ranges)
        self.addCleanup(table.close_for_tests)
        self.locks = WorldFileLocks(self.data, table, wait=0.05)

    def _other(self, name, *, shared):
        helper = Helper(self.data / LOCK_FILE_NAME, world_key(name), shared=shared)
        self.addCleanup(helper.kill)
        self.assertEqual("held", helper.answer)
        return helper

    def _changing(self):
        with self.locks.changing_history("w") as free:
            return free

    def test_a_request_of_this_process_keeps_it_out(self):
        entered, leave = threading.Event(), threading.Event()

        def request():
            with self.locks.writing_history("w"), self.locks.writing_history("w"):
                entered.set()
                leave.wait(10)

        thread = threading.Thread(target=request)
        thread.start()
        entered.wait(10)
        self.assertFalse(self._changing())
        leave.set()
        thread.join(10)
        self.assertTrue(self._changing())

    def test_a_request_or_a_removal_of_another_process_keeps_it_out(self):
        for name, shared in (("history:w", True), ("history:w", False), ("w", False)):
            with self.subTest(name=name, shared=shared):
                helper = self._other(name, shared=shared)
                self.assertFalse(self._changing())
                helper.release()
        self._other("w", shared=True)
        self.assertTrue(self._changing())

    def test_requests_of_two_processes_do_not_exclude_each_other(self):
        self._other("history:w", shared=True)
        with self.locks.writing_history("w"):
            pass

    def test_without_working_locks_nothing_is_changed_and_requests_go_on(self):
        with patch.object(self.locks._locks, "_descriptor", side_effect=adapter.Unavailable("x")):
            self.assertFalse(self._changing())
            with self.locks.writing_history("w"):
                pass


class RoutesHoldTheHistoryTests(_World, unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        environment = patch.dict(
            os.environ, {"QUILTOR_HOST": "127.0.0.1", "QUILTOR_PUBLIC_URL": ""}
        )
        environment.start()
        self.addCleanup(environment.stop)
        self.data = Path(temp.name)
        self.server = _Server(self.data)
        self.addCleanup(self.server.close)
        # A worker of this server would hold the history when the other process asks for it.
        self.server.application.periodic_versions = None
        self.paths = config.SQLitePaths.from_data_directory(self.data)
        self._make()

    def test_keeping_a_version_waits_for_a_thinning_of_another_process(self):
        key = world_key(f"history:{self.world}")
        helper = Helper(self.data / LOCK_FILE_NAME, key, shared=False)
        self.addCleanup(helper.kill)
        self.assertEqual("held", helper.answer)
        status, answer, _ = self.server.json("POST", "/api/backup", {"worldId": self.world})
        self.assertEqual((503, "storage.locked"), (status, answer.get("error", {}).get("code")))
        helper.release()
        status, _, _ = self.server.json("POST", "/api/backup", {"worldId": self.world})
        self.assertEqual(200, status)


if __name__ == "__main__":
    unittest.main()
