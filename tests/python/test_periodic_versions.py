"""The automatic versions a sitting keeps (T-233 R1, R6, R6b, R10, R13), over a real server."""

from __future__ import annotations

import ast
import os
import tempfile
import threading
import time
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.application.backups.types import CopyCheck
from quiltor.infrastructure.backup import periodic
from quiltor.infrastructure.persistence.sqlite import config
from quiltor.infrastructure.persistence.world_locks import world_key
from tests.python.test_damaged_world_recovery import _World
from tests.python.test_example_world_preview import _Server
from tests.python.test_held_world import adapter_module, simulated_hold
from tests.python.test_process_locks import Helper

ROOT = Path(__file__).resolve().parents[2]
FRIDAY = datetime(2026, 12, 4, 18, 0)


class _Case(_World, unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        environment = patch.dict(
            os.environ, {"QUILTOR_HOST": "127.0.0.1", "QUILTOR_PUBLIC_URL": ""}
        )
        environment.start()
        self.addCleanup(environment.stop)
        self.data = Path(temp.name).resolve()
        self.paths = config.SQLitePaths.from_data_directory(self.data)
        self.clock = FRIDAY
        self._start()
        self.addCleanup(lambda: self.server.close())
        self._make()
        self._idle()

    def _start(self) -> None:
        self.server = _Server(self.data)
        self.app = self.server.application
        worker = self.app.periodic_versions
        assert worker is not None
        self.worker = worker
        self.worker.now = lambda: self.clock
        self.store = self.worker.store

    def _idle(self) -> None:
        self.assertTrue(self.worker.wait_idle())

    def _later(self, **pause) -> None:
        self.clock += timedelta(**pause)

    def _write(self, text: str) -> None:
        self._save_text(text)
        self._idle()

    @property
    def history(self) -> Path:
        return self.data / "history" / self.world

    def _context(self):
        return self.worker._context_of(self.world)

    def _entries(self):
        return self.store.entries(self._context())

    def _periodic(self):
        found = self.store.automatic_versions(self._context())
        assert found is not None
        return found[0]


class TriggerTests(_Case):
    def test_a_sitting_keeps_the_state_before_it_dated_with_that_states_save(self):
        before = len(self._periodic())
        self._later(minutes=29)
        self._write("zwei")
        self.assertEqual(before, len(self._periodic()))
        saved = self.clock
        self._later(minutes=31)
        self._write("drei")
        newest = self._periodic()[-1]
        self.assertEqual(saved.isoformat(timespec="seconds"), newest["created"])
        self.assertEqual(f"Writing backup {saved:%Y-%m-%d %H:%M}", newest["message"])
        _, listed, _ = self.server.json("GET", f"/api/history?world={self.world}")
        self.assertEqual("automatic", listed["commits"][0]["kind"])

    def test_the_first_save_of_a_day_after_a_weekend_keeps_fridays_state(self):
        self._later(days=2, hours=15)
        self._write("montag")
        self.assertEqual(FRIDAY.isoformat(timespec="seconds"), self._periodic()[-1]["created"])

    def test_a_save_after_midnight_is_a_new_day(self):
        self.clock = FRIDAY.replace(hour=23, minute=59)
        self._write("abends")
        count = len(self._periodic())
        self._later(minutes=2)
        self._write("nachts")
        self.assertEqual(count + 1, len(self._periodic()))

    def test_a_state_the_newest_version_already_holds_makes_none(self):
        self._keep_version()
        count = len(self._entries())
        self._later(hours=1)
        self._write("neu")
        self.assertEqual(count, len(self._entries()))

    def test_a_preview_gets_neither_a_file_nor_a_version(self):
        _, preview, _ = self.server.json("POST", "/api/worlds/open-example", {"lang": "de"})
        self.app.before_save(
            self.app.resolve_world(self._session(), preview["world"]["id"]), "owner"
        )
        self.assertFalse((self.data / "history" / preview["world"]["id"]).exists())

    def _session(self):
        from quiltor.modules.identity.auth import SessionData

        return SessionData(
            sub="quiltor-internal:local-owner", email="", name="", created_at=0, expires_at=0
        )


class HeldWorkerTests(_Case):
    """The thread is stopped where it checks its copy, before anything of the history changes."""

    def setUp(self) -> None:
        super().setUp()
        self.reached, self.go = threading.Event(), threading.Event()
        self.addCleanup(self.go.set)
        original = self.worker.check_copy

        def held(path: Path) -> CopyCheck:
            self.reached.set()
            self.go.wait(20)
            return original(path)

        self.worker.check_copy = held
        self._later(hours=1)
        self._save_text("zwei")
        self.assertTrue(self.reached.wait(10))

    def _finish(self) -> None:
        self.go.set()
        self._idle()

    def test_a_version_kept_meanwhile_drops_the_job(self):
        self._keep_version()
        count = len(self._entries())
        self._finish()
        self.assertEqual(count, len(self._entries()))
        self.assertEqual([], list((self.data / "periodic-staging").iterdir()))

    def test_a_request_of_another_process_on_the_history_drops_the_job(self):
        key = world_key(f"history:{self.world}")
        helper = Helper(self.data / "lifecycle.lock", key, shared=True)
        self.addCleanup(helper.kill)
        count = len(self._entries())
        self._finish()
        self.assertEqual(count, len(self._entries()))

    def test_a_world_put_in_the_trash_meanwhile_gets_nothing(self):
        count = len(self._entries())
        self.server.json("POST", "/api/worlds/delete", {"id": self.world})
        self._finish()
        self.assertEqual(count, len(self._entries()))

    def test_another_world_is_saved_without_waiting_and_a_busy_one_stays_due(self):
        first = self.history
        seen = periodic.last_save(first)
        self._later(hours=1)
        started = time.monotonic()
        self._save_text("drei")
        self.assertEqual(seen, periodic.last_save(first))
        self.database = self.paths.worlds / f"{self.neighbour}.sqlite3"
        self.world = self.neighbour
        self._save_text("nebenan")
        self.assertLess(time.monotonic() - started, 5)
        self._finish()

    def test_a_stop_leaves_no_staging_folder(self):
        threading.Timer(0.3, self.go.set).start()
        self.server.close()
        self.assertEqual([], list((self.data / "periodic-staging").iterdir()))
        self._start()


class SweepTests(_Case):
    def test_the_folder_of_a_server_that_is_gone_goes_and_a_living_ones_stays(self):
        staging = self.data / "periodic-staging"
        (staging / "gone-1").mkdir()
        (staging / "alive-1").mkdir()
        helper = Helper(self.data / "periodic.lock", world_key("alive"))
        self.addCleanup(helper.kill)
        self.server.close()
        self._start()
        self._later(hours=2)
        self._write("zwei")
        self.assertEqual(["alive-1"], sorted(folder.name for folder in staging.iterdir()))


class AfterTheSaveTests(_Case):
    """The save was fine; by the time the version is made the world is not."""

    def _saved_and_not_made(self) -> threading.Event:
        go = threading.Event()
        real = self.worker.check_copy

        def held_back(path: Path) -> CopyCheck:
            go.wait(60)
            return real(path)

        self.worker.check_copy = held_back
        self.addCleanup(go.set)
        self._later(hours=1)
        self._save_text("Danach.")
        return go

    def _history(self) -> dict[str, bytes]:
        return {
            path.relative_to(self.history).as_posix(): path.read_bytes()
            for path in sorted(self.history.rglob("*"))
            if path.is_file()
        }

    def test_a_world_that_is_damaged_by_then_gets_no_version(self):
        go = self._saved_and_not_made()
        self._damage("header")
        log = Path(f"{self.database}-wal")
        log.write_bytes(b"newest text may be here" * 50)
        before = self._history(), self.database.read_bytes(), log.read_bytes()
        go.set()
        self._idle()
        self.assertEqual(before, (self._history(), self.database.read_bytes(), log.read_bytes()))

    def test_a_world_that_is_held_by_then_gets_no_version(self):
        go = self._saved_and_not_made()
        before = self._history()
        with patch.object(adapter_module, "_HELD_WAIT_SECONDS", 0), simulated_hold(self.database):
            go.set()
            self._idle()
        self.assertEqual(before, self._history())


class LimitTests(_Case):
    def _sitting(self, text: str) -> None:
        self._later(hours=1)
        self._write(text)

    def test_what_stops_automatic_versions_is_noted_and_the_save_goes_on(self):
        count = len(self._entries())
        for reason, change in (
            ("size", patch.object(periodic, "MOST_BYTES", 1)),
            ("disk", patch.object(periodic, "room_on_disk", lambda *_: False)),
        ):
            with self.subTest(reason=reason), change:
                self._sitting(reason)
                self.assertEqual(reason, periodic.stopped(self.history))
                _, listed, _ = self.server.json("GET", f"/api/history?world={self.world}")
                self.assertEqual(reason, listed["automaticStopped"])
                self.assertEqual(count, len(self._entries()))
        self._sitting("wieder")
        self.assertIsNone(periodic.stopped(self.history))
        _, listed, _ = self.server.json("GET", f"/api/history?world={self.world}")
        self.assertNotIn("automaticStopped", listed)
        self.assertEqual(count + 1, len(self._entries()))

    def test_a_sync_state_that_cannot_be_read_stops_them(self):
        (self.data / "synchronization").mkdir(exist_ok=True)
        (self.data / "synchronization" / "broken.json").write_text("{", encoding="utf-8")
        count = len(self._entries())
        self._sitting("zwei")
        self.assertEqual("data", periodic.stopped(self.history))
        self.assertEqual(count, len(self._entries()))

    def test_a_damaged_copy_makes_no_version(self):
        count = len(self._entries())
        self.worker.check_copy = lambda _path: CopyCheck("damaged", "test", None)
        self._sitting("zwei")
        self.assertEqual(count, len(self._entries()))

    def test_protected_versions_over_the_allowance_make_none_and_thin_no_further(self):
        for number in range(3):
            self._sitting(f"Stand {number} " * 200)
        held = self._periodic()
        self.worker.account_allowance = 1
        self._sitting("voll")
        self.assertEqual("space", periodic.stopped(self.history))
        self.assertEqual(held, self._periodic())

    def test_no_allowance_turns_them_off(self):
        for text in ("eins", "zwei", "drei"):
            self._sitting(text)
        # Old enough that an allowance of nothing would thin them.
        self._later(days=40)
        self.worker.account_allowance = 0
        held = self._entries()
        self.assertGreater(len(self._periodic()), 1)
        self._sitting("vier")
        # Off makes none and thins none.
        self.assertEqual(held, self._entries())

    def test_old_sittings_thin_out_to_one_a_day(self):
        for hour in range(3):
            self._sitting(f"Stand {hour}")
        self._later(days=9)
        self._write("später")
        days = [entry["created"][:10] for entry in self._periodic()]
        self.assertEqual(1, days.count(FRIDAY.date().isoformat()), days)


class SyncHoldsTheLockTests(unittest.TestCase):
    def test_publish_and_pull_read_the_newest_version_under_the_lock_that_wrote_it(self):
        source = ROOT / "src/quiltor/application/synchronization/use_cases.py"
        functions = {
            node.name: node
            for node in ast.walk(ast.parse(source.read_text(encoding="utf-8")))
            if isinstance(node, ast.FunctionDef)
        }
        for name in ("_publish", "_pull"):
            with self.subTest(name=name):
                blocks = [
                    {
                        call.func.attr
                        for call in ast.walk(node)
                        if isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute)
                    }
                    for node in ast.walk(functions[name])
                    if isinstance(node, ast.With)
                ]
                self.assertTrue(any({"commit", "entries"} <= called for called in blocks))


if __name__ == "__main__":
    unittest.main()
