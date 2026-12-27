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
from typing import Any, cast
from unittest.mock import patch

import _isolation  # noqa: F401
from staging_age import age

from quiltor.infrastructure.platform import restore_staging, system
from quiltor.infrastructure.platform.restore_staging import (
    MARKER,
    MIN_AGE_SECONDS,
    UNMARKED_MIN_AGE_SECONDS,
    UNREADABLE,
    Swept,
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

    def marked(self, prefix: str, owner: dict[str, object]) -> Path:
        folder = Path(tempfile.mkdtemp(prefix=prefix, dir=self.temp))
        (folder / MARKER).write_text(json.dumps(owner), encoding="utf-8")
        return folder

    def test_a_hard_end_leaves_the_folder_and_the_next_start_removes_it(self):
        left = self.hard_end("quiltor-restore-")
        age(left)
        swept = sweep_restore_staging(self.temp)
        self.assertEqual(swept.removed, [left.name])
        self.assertFalse(left.exists())

    def test_a_local_restore_folder_goes_the_same_way(self):
        left = self.hard_end("quiltor-local-restore-")
        age(left)
        swept = sweep_restore_staging(self.temp)
        self.assertEqual(swept.removed, [left.name])
        self.assertFalse(left.exists())

    def test_a_fresh_folder_of_a_dead_process_stays(self):
        left = self.hard_end("quiltor-restore-")
        age(left, MIN_AGE_SECONDS - 600)
        self.assertEqual(sweep_restore_staging(self.temp).removed, [])
        self.assertTrue(left.exists())

    def test_a_folder_without_marker_stays_and_is_named(self):
        for prefix in ("quiltor-restore-", "quiltor-local-restore-"):
            folder = Path(tempfile.mkdtemp(prefix=prefix, dir=self.temp))
            age(folder)
        swept = sweep_restore_staging(self.temp)
        self.assertEqual(swept.removed, [])
        self.assertEqual(len(swept.unmarked), 2)
        self.assertEqual(len(list(self.temp.iterdir())), 2)

    def test_an_unmarked_folder_older_than_a_week_goes(self):
        for prefix in ("quiltor-restore-", "quiltor-local-restore-"):
            age(Path(tempfile.mkdtemp(prefix=prefix, dir=self.temp)), UNMARKED_MIN_AGE_SECONDS + 60)
        swept = sweep_restore_staging(self.temp)
        self.assertEqual(len(swept.removed_unmarked), 2)
        self.assertEqual(list(self.temp.iterdir()), [])

    def test_an_unmarked_folder_younger_than_a_week_stays(self):
        folder = Path(tempfile.mkdtemp(prefix="quiltor-restore-", dir=self.temp))
        age(folder, UNMARKED_MIN_AGE_SECONDS - 600)
        self.assertEqual(sweep_restore_staging(self.temp).removed_unmarked, [])
        self.assertTrue(folder.exists())

    def test_an_old_unmarked_folder_of_another_prefix_stays(self):
        for prefix in ("quiltor-suite-", "quiltor-restorex-", "other-quiltor-restore-"):
            age(Path(tempfile.mkdtemp(prefix=prefix, dir=self.temp)), UNMARKED_MIN_AGE_SECONDS + 60)
        self.assertEqual(sweep_restore_staging(self.temp).removed_unmarked, [])
        self.assertEqual(len(list(self.temp.iterdir())), 3)

    # Links and junctions (F-473-1). The sweep runs a month ahead, so every age rule would let
    # a folder go: only the check of the entry itself keeps the target.

    def link(self, entry: Path, target: Path) -> None:
        if system.os_name() == "windows":
            import _winapi

            # Only there: the type stubs of other systems do not know it.
            cast(Any, _winapi).CreateJunction(str(target), str(entry))
        else:
            os.symlink(target, entry, target_is_directory=True)

    def outside(self, owner: dict[str, object] | None = None) -> Path:
        target = Path(tempfile.mkdtemp(prefix="outside-", dir=self.temp))
        (target / "world.sqlite3").write_bytes(b"precious")
        if owner is not None:
            (target / MARKER).write_text(json.dumps(owner), encoding="utf-8")
        return target

    def month_later(self) -> float:
        return time.time() + 30 * 24 * 60 * 60

    def test_a_link_without_marker_behind_it_is_left_alone(self):
        target = self.outside()
        entry = self.temp / "quiltor-restore-link"
        self.link(entry, target)
        swept = sweep_restore_staging(self.temp, now=self.month_later)
        self.assertEqual(swept, Swept())
        self.assertTrue((target / "world.sqlite3").is_file())
        self.assertTrue(os.path.lexists(entry))

    def test_a_link_to_a_dead_owner_folder_is_left_alone(self):
        target = self.outside({"pid": 1, "started": "gone"})
        entry = self.temp / "quiltor-local-restore-link"
        self.link(entry, target)
        swept = sweep_restore_staging(self.temp, now=self.month_later, alive=lambda _owner: False)
        self.assertEqual(swept, Swept())
        self.assertTrue((target / "world.sqlite3").is_file())

    def test_a_folder_swapped_for_a_link_before_removal_keeps_the_target(self):
        target = self.outside()
        folder = self.marked("quiltor-restore-", {"pid": 1, "started": "gone"})

        def swap(_owner: dict[str, object]) -> bool:
            __import__("shutil").rmtree(folder)
            self.link(folder, target)
            return False

        swept = sweep_restore_staging(self.temp, now=self.month_later, alive=swap)
        self.assertEqual((swept.removed, swept.failed), ([], 1))
        self.assertTrue((target / "world.sqlite3").is_file())

    def test_a_link_inside_a_removed_folder_is_not_followed(self):
        target = self.outside()
        folder = self.marked("quiltor-restore-", {"pid": 1, "started": "gone"})
        self.link(folder / "inner", target)
        swept = sweep_restore_staging(self.temp, now=self.month_later, alive=lambda _owner: False)
        self.assertEqual(swept.removed, [folder.name])
        self.assertFalse(folder.exists())
        self.assertTrue((target / "world.sqlite3").is_file())

    def test_a_file_with_the_prefix_stays(self):
        entry = self.temp / "quiltor-restore-file"
        entry.write_bytes(b"x")
        self.assertEqual(sweep_restore_staging(self.temp, now=self.month_later), Swept())
        self.assertTrue(entry.is_file())

    # Markers that name no pid and start (F-473-1, F-473-4): the week rule, as without one.

    def test_a_marker_without_pid_and_start_follows_the_week_rule(self):
        for content in (
            '{"pid": 1, "started": null}',
            '{"started": "x"}',
            '{"pid": true, "started": "x"}',
            "[1, 2]",
            "not json",
        ):
            with self.subTest(content=content):
                folder = Path(tempfile.mkdtemp(prefix="quiltor-restore-", dir=self.temp))
                (folder / MARKER).write_text(content, encoding="utf-8")
                age(folder, 2 * 24 * 60 * 60)
                dead = sweep_restore_staging(self.temp, alive=lambda _owner: False)
                self.assertEqual((dead.removed, dead.unmarked, dead.failed), ([], [folder.name], 0))
                self.assertTrue(folder.exists())
                age(folder, UNMARKED_MIN_AGE_SECONDS + 60)
                late = sweep_restore_staging(self.temp, alive=lambda _owner: True)
                self.assertEqual(late.removed_unmarked, [folder.name])
                self.assertFalse(folder.exists())

    def nested_marker_beside_a_leftover(self) -> None:
        # Swept in the order of their names: the damaged one comes first (F-600s1-3).
        bad = self.temp / "quiltor-copy-0"
        bad.mkdir()
        (bad / MARKER).write_text("[" * 200000, encoding="utf-8")
        good = self.marked("quiltor-restore-", {"pid": 1, "started": "gone"})
        for folder in (bad, good):
            age(folder)
        swept = sweep_restore_staging(self.temp, alive=lambda _owner: False)
        self.assertEqual(
            (swept.removed, swept.unmarked, swept.failed), ([good.name], [bad.name], 0)
        )

    def test_a_deeply_nested_marker_does_not_end_the_sweep(self):
        self.nested_marker_beside_a_leftover()

    def test_a_parser_that_runs_out_of_depth_does_not_end_the_sweep(self):
        # How deep a marker must be for that depends on the interpreter, so it is forced here.
        real = json.loads

        def loads(text: str) -> object:
            if text.startswith("["):
                raise RecursionError
            return real(text)

        with patch.object(restore_staging.json, "loads", loads):
            self.nested_marker_beside_a_leftover()

    def test_an_oversized_marker_counts_as_none(self):
        content = json.dumps({"pid": 1, "started": "gone", "pad": "x" * 5000})
        folder = self.marked("quiltor-restore-", {})
        (folder / MARKER).write_text(content, encoding="utf-8")
        age(folder)
        swept = sweep_restore_staging(self.temp, alive=lambda _owner: False)
        self.assertEqual((swept.removed, swept.unmarked), ([], [folder.name]))

    # Windows: a process this one may not open still runs (F-473-3).

    @unittest.skipUnless(system.os_name() == "windows", "Windows process access")
    def test_a_process_that_may_not_be_opened_counts_as_running(self):
        for error, expected in ((5, UNREADABLE), (87, None)):
            with (
                self.subTest(error=error),
                patch("ctypes.WinDLL") as dll,
                patch("ctypes.get_last_error", return_value=error),
            ):
                dll.return_value.OpenProcess.return_value = 0
                self.assertEqual(process_start(12345), expected)

    def test_an_unreadable_running_owner_keeps_its_folder(self):
        folder = self.marked("quiltor-restore-", {"pid": 4, "started": "1"})
        age(folder)
        with patch.object(restore_staging, "process_start", return_value=UNREADABLE):
            self.assertEqual(sweep_restore_staging(self.temp).removed, [])
        self.assertTrue(folder.exists())

    def test_an_own_start_that_cannot_be_read_is_written_as_none(self):
        with (
            patch.object(restore_staging, "process_start", return_value=UNREADABLE),
            restore_staging.restore_staging("quiltor-restore-") as directory,
        ):
            owner = json.loads((Path(directory) / MARKER).read_text(encoding="utf-8"))
        self.assertIsNone(owner["started"])

    def test_the_own_start_is_read_once_and_an_unreadable_one_again(self):
        for answer, asked in (("then", 1), (UNREADABLE, 3), (None, 3)):
            with (
                self.subTest(answer=answer),
                patch.object(restore_staging, "process_start", return_value=answer) as start,
            ):
                for _ in range(3):
                    with restore_staging.restore_staging("quiltor-copy-"):
                        pass
                self.assertEqual(asked, start.call_count)

    def test_the_folder_of_a_live_process_stays(self):
        folder = self.marked(
            "quiltor-restore-", {"pid": os.getpid(), "started": process_start(os.getpid())}
        )
        age(folder)
        self.assertEqual(sweep_restore_staging(self.temp).removed, [])
        self.assertTrue(folder.exists())

    def test_a_reused_pid_does_not_keep_a_folder(self):
        folder = self.marked("quiltor-restore-", {"pid": os.getpid(), "started": "another start"})
        age(folder)
        self.assertEqual(sweep_restore_staging(self.temp).removed, [folder.name])

    def test_other_folders_in_the_temp_are_not_touched(self):
        other = Path(tempfile.mkdtemp(prefix="someone-else-", dir=self.temp))
        (other / MARKER).write_text(json.dumps({"pid": 1, "started": "x"}), encoding="utf-8")
        age(other)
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
        age(left)
        age(Path(tempfile.mkdtemp(prefix="quiltor-restore-", dir=self.temp)))
        old = Path(tempfile.mkdtemp(prefix="quiltor-local-restore-", dir=self.temp))
        age(old, UNMARKED_MIN_AGE_SECONDS + 60)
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
