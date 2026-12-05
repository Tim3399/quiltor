"""Restore folders left in the system temp by a hard end go at the next start (T-473)."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from quiltor.infrastructure.platform import restore_staging
from quiltor.infrastructure.platform.restore_staging import (
    MARKER,
    MIN_AGE_SECONDS,
    UNMARKED_MIN_AGE_SECONDS,
    process_start,
    start_restore_sweep,
    sweep_restore_staging,
)

SRC = str(Path(restore_staging.__file__).resolve().parents[3])

# Enters the staging folder, then ends the way a killed process does: no cleanup runs.
HARD_END = """
import os, sys
from quiltor.infrastructure.platform.restore_staging import restore_staging
with restore_staging(sys.argv[1]) as directory:
    open(os.path.join(directory, "world.sqlite3"), "wb").write(b"SQLite format 3\\x00")
    os._exit(9)
"""


class RestoreStagingTests(unittest.TestCase):
    def setUp(self) -> None:
        # Only this test's own folder is ever swept, never the real system temp.
        self.temp = Path(tempfile.mkdtemp(prefix="quiltor-test-473-"))
        self.addCleanup(lambda: __import__("shutil").rmtree(self.temp, ignore_errors=True))

    def hard_end(self, prefix: str) -> Path:
        env = {
            **os.environ,
            "TMP": str(self.temp),
            "TEMP": str(self.temp),
            "TMPDIR": str(self.temp),
        }
        env["PYTHONPATH"] = SRC
        done = subprocess.run([sys.executable, "-c", HARD_END, prefix], env=env, check=False)
        self.assertEqual(done.returncode, 9)
        (left,) = [path for path in self.temp.iterdir() if path.name.startswith(prefix)]
        self.assertTrue((left / "world.sqlite3").is_file())
        return left

    def age(self, folder: Path, seconds: float = MIN_AGE_SECONDS + 60) -> None:
        then = time.time() - seconds
        os.utime(folder, (then, then))

    def marked(self, prefix: str, owner: dict[str, object]) -> Path:
        folder = Path(tempfile.mkdtemp(prefix=prefix, dir=self.temp))
        (folder / MARKER).write_text(json.dumps(owner), encoding="utf-8")
        return folder

    def test_a_hard_end_leaves_the_folder_and_the_next_start_removes_it(self):
        left = self.hard_end("quiltor-restore-")
        self.age(left)
        swept = sweep_restore_staging(self.temp)
        self.assertEqual(swept.removed, [left.name])
        self.assertFalse(left.exists())

    def test_a_local_restore_folder_goes_the_same_way(self):
        left = self.hard_end("quiltor-local-restore-")
        self.age(left)
        swept = sweep_restore_staging(self.temp)
        self.assertEqual(swept.removed, [left.name])
        self.assertFalse(left.exists())

    def test_a_fresh_folder_of_a_dead_process_stays(self):
        left = self.hard_end("quiltor-restore-")
        self.age(left, MIN_AGE_SECONDS - 600)
        self.assertEqual(sweep_restore_staging(self.temp).removed, [])
        self.assertTrue(left.exists())

    def test_a_folder_without_marker_stays_and_is_named(self):
        for prefix in ("quiltor-restore-", "quiltor-local-restore-"):
            folder = Path(tempfile.mkdtemp(prefix=prefix, dir=self.temp))
            self.age(folder)
        swept = sweep_restore_staging(self.temp)
        self.assertEqual(swept.removed, [])
        self.assertEqual(len(swept.unmarked), 2)
        self.assertEqual(len(list(self.temp.iterdir())), 2)

    def test_an_unmarked_folder_older_than_a_week_goes(self):
        for prefix in ("quiltor-restore-", "quiltor-local-restore-"):
            self.age(
                Path(tempfile.mkdtemp(prefix=prefix, dir=self.temp)), UNMARKED_MIN_AGE_SECONDS + 60
            )
        swept = sweep_restore_staging(self.temp)
        self.assertEqual(len(swept.removed_unmarked), 2)
        self.assertEqual(list(self.temp.iterdir()), [])

    def test_an_unmarked_folder_younger_than_a_week_stays(self):
        folder = Path(tempfile.mkdtemp(prefix="quiltor-restore-", dir=self.temp))
        self.age(folder, UNMARKED_MIN_AGE_SECONDS - 600)
        self.assertEqual(sweep_restore_staging(self.temp).removed_unmarked, [])
        self.assertTrue(folder.exists())

    def test_an_old_unmarked_folder_of_another_prefix_stays(self):
        for prefix in ("quiltor-suite-", "quiltor-restorex-", "other-quiltor-restore-"):
            self.age(
                Path(tempfile.mkdtemp(prefix=prefix, dir=self.temp)), UNMARKED_MIN_AGE_SECONDS + 60
            )
        self.assertEqual(sweep_restore_staging(self.temp).removed_unmarked, [])
        self.assertEqual(len(list(self.temp.iterdir())), 3)

    def test_the_folder_of_a_live_process_stays(self):
        folder = self.marked(
            "quiltor-restore-", {"pid": os.getpid(), "started": process_start(os.getpid())}
        )
        self.age(folder)
        self.assertEqual(sweep_restore_staging(self.temp).removed, [])
        self.assertTrue(folder.exists())

    def test_a_reused_pid_does_not_keep_a_folder(self):
        folder = self.marked("quiltor-restore-", {"pid": os.getpid(), "started": "another start"})
        self.age(folder)
        self.assertEqual(sweep_restore_staging(self.temp).removed, [folder.name])

    def test_other_folders_in_the_temp_are_not_touched(self):
        other = Path(tempfile.mkdtemp(prefix="someone-else-", dir=self.temp))
        (other / MARKER).write_text(json.dumps({"pid": 1, "started": "x"}), encoding="utf-8")
        self.age(other)
        sweep_restore_staging(self.temp)
        self.assertTrue(other.exists())

    def test_own_process_has_a_start_and_a_gone_one_has_none(self):
        self.assertIsNotNone(process_start(os.getpid()))
        child = subprocess.Popen([sys.executable, "-c", "pass"])
        child.wait()
        self.assertIsNone(process_start(child.pid))

    def test_a_failing_sweep_is_logged_and_ends_nothing(self):
        events: list[tuple[str, str, dict[str, object]]] = []
        with patch.object(restore_staging, "sweep_restore_staging", side_effect=RuntimeError("no")):
            start_restore_sweep(lambda *event: events.append(event)).join(30)
        self.assertEqual(
            events, [("warning", "storage.restore_staging_swept", {"error_type": "RuntimeError"})]
        )

    def test_a_sweep_logs_what_it_removed_and_what_it_kept(self):
        events: list[tuple[str, str, dict[str, object]]] = []
        left = self.hard_end("quiltor-restore-")
        self.age(left)
        self.age(Path(tempfile.mkdtemp(prefix="quiltor-restore-", dir=self.temp)))
        old = Path(tempfile.mkdtemp(prefix="quiltor-local-restore-", dir=self.temp))
        self.age(old, UNMARKED_MIN_AGE_SECONDS + 60)
        real = sweep_restore_staging
        with patch.object(restore_staging, "sweep_restore_staging", lambda: real(self.temp)):
            start_restore_sweep(lambda *event: events.append(event)).join(30)
        self.assertEqual(
            events,
            [
                ("info", "storage.restore_staging_swept", {"removed": 1, "failed": 0}),
                ("info", "storage.restore_staging_unmarked_removed", {"folder": old.name}),
                ("info", "storage.restore_staging_unmarked", {"kept": 1}),
            ],
        )


class WiringTests(unittest.TestCase):
    def test_every_restore_folder_is_made_with_a_marker(self):
        root = Path(SRC) / "quiltor"
        made = {
            path.relative_to(root).as_posix()
            for path in root.rglob("*.py")
            if "restore_staging(" in path.read_text(encoding="utf-8")
            and path.name != "restore_staging.py"
        }
        self.assertEqual(
            made,
            {"infrastructure/backup/snapshots.py", "infrastructure/persistence/sqlite/restore.py"},
        )
        for path in root.rglob("*.py"):
            text = path.read_text(encoding="utf-8")
            for prefix in ("quiltor-restore-", "quiltor-local-restore-"):
                self.assertNotIn(f'TemporaryDirectory(prefix="{prefix}")', text, path)

    def test_a_start_sweeps_without_waiting_and_logs_through_the_server(self):
        from unittest.mock import MagicMock

        from quiltor.bootstrap import web

        app = web.WebApplication.__new__(web.WebApplication)
        app.observability = MagicMock()
        app.application = MagicMock()
        app.application.worlds.data_directory = Path(tempfile.mkdtemp(dir=self.temp_root()))
        app.assistant_services = MagicMock()
        started = MagicMock()
        with patch.object(web, "start_restore_sweep", started), app.starting():
            started.assert_called_once()
        log = started.call_args.args[0]
        log("info", "storage.restore_staging_unmarked", {"kept": 2})
        app.observability.logger.event.assert_called_once_with(
            "info", "storage.restore_staging_unmarked", kept=2
        )
        assert app.presence is not None
        app.presence.leave()

    def temp_root(self) -> str:
        folder = tempfile.mkdtemp(prefix="quiltor-test-473-")
        self.addCleanup(lambda: __import__("shutil").rmtree(folder, ignore_errors=True))
        return folder


if __name__ == "__main__":
    unittest.main()
