"""T-458: where the desktop window keeps its local storage, and who may touch it."""

from __future__ import annotations

import ast
import os
import re
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.hosts.desktop import window_storage as module
from quiltor.hosts.desktop.window_storage import WindowStorage, window_storage
from quiltor.infrastructure.platform import system
from quiltor.infrastructure.platform.directories import from_legacy_home

ROOT = Path(__file__).resolve().parents[2]
APP_SOURCE = ROOT / "src" / "quiltor" / "hosts" / "desktop" / "app.py"


def link_to(link: Path, target: Path) -> None:
    """What leads elsewhere: a symbolic link, or on Windows a junction, which needs no right."""
    if system.os_name() == "windows":
        import _winapi

        # Windows only; os_name() does not narrow the platform for pyright.
        _winapi.CreateJunction(str(target), str(link))  # pyright: ignore[reportAttributeAccessIssue]
    else:
        link.symlink_to(target, target_is_directory=True)


class _Folders(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve() / "home"
        self.directories = from_legacy_home(self.home)
        self.lasting = self.home / "webview"
        self.parent = self.home / "webview-temp"
        # The system's temporary folder, as far as these tests are concerned.
        self.temporary = self.home.parent / "temp"
        self.temporary.mkdir()
        redirected = patch.object(tempfile, "tempdir", str(self.temporary))
        redirected.start()
        self.addCleanup(redirected.stop)
        environment = patch.dict(os.environ)
        environment.start()
        self.addCleanup(environment.stop)
        os.environ.pop(module.STORAGE_VARIABLE, None)

    def storage(self, *, lasting: bool, os_name: str = "windows") -> WindowStorage:
        chosen = window_storage(self.directories, lasting=lasting, os_name=os_name)
        self.addCleanup(chosen.release, 0)
        return chosen

    def assert_disposable(self, chosen: WindowStorage) -> Path:
        assert chosen.path is not None
        self.assertTrue(chosen.disposable)
        self.assertFalse(chosen.private_mode)
        self.assertTrue(chosen.path.is_dir())
        self.assertNotEqual(chosen.path, self.lasting)
        return chosen.path

    def leftover(self, parent: Path | None = None, name: str = "ab" * 16) -> Path:
        """What a window that was killed leaves: a folder, and a lock file nobody holds."""
        folder = (parent or self.parent) / f"quiltor-window-{name}"
        folder.mkdir(parents=True)
        (folder / "Local Storage").write_text("draft", encoding="utf-8")
        folder.with_name(f"{folder.name}.lock").touch()
        return folder


class ChoiceTests(_Folders):
    def test_the_window_on_the_usual_port_gets_the_lasting_folder(self):
        for os_name in ("windows", "linux"):
            with self.subTest(os_name=os_name):
                chosen = self.storage(lasting=True, os_name=os_name)
                self.assertEqual(
                    chosen.start_arguments(),
                    {"private_mode": False, "storage_path": str(self.lasting)},
                )
                self.assertFalse(chosen.disposable)

    def test_any_other_window_gets_a_disposable_folder_and_leaves_the_lasting_one_alone(self):
        for os_name in ("windows", "linux"):
            with self.subTest(os_name=os_name):
                path = self.assert_disposable(self.storage(lasting=False, os_name=os_name))
                self.assertEqual(path.parent, self.parent)
                self.assertFalse(self.lasting.exists())

    def test_two_windows_never_share_a_disposable_folder(self):
        first = self.assert_disposable(self.storage(lasting=False))
        second = self.assert_disposable(self.storage(lasting=False))
        self.assertNotEqual(first, second)
        self.assertTrue(first.is_dir())

    def test_macos_is_never_private_on_any_port(self):
        """Its private mode empties the one store of the application, other ports included."""
        for lasting in (True, False):
            for value in ("", module.TEMPORARY):
                with self.subTest(lasting=lasting, value=value):
                    os.environ[module.STORAGE_VARIABLE] = value
                    chosen = self.storage(lasting=lasting, os_name="macos")
                    self.assertEqual(chosen.start_arguments(), {"private_mode": False})
                    self.assertFalse(chosen.disposable)
        self.assertFalse(self.home.exists())

    def test_on_macos_only_the_usual_port_keeps_drafts_for_a_later_start(self):
        """T-476: the store is the application's, but bound to the port; any other port is new."""
        for value in ("", module.TEMPORARY):
            with self.subTest(value=value):
                os.environ[module.STORAGE_VARIABLE] = value
                self.assertTrue(self.storage(lasting=True, os_name="macos").kept)
                self.assertFalse(self.storage(lasting=False, os_name="macos").kept)

    def test_elsewhere_what_is_kept_follows_the_folder(self):
        self.assertTrue(self.storage(lasting=True).kept)
        self.assertFalse(self.storage(lasting=False).kept)
        os.environ[module.STORAGE_VARIABLE] = module.TEMPORARY
        self.assertFalse(self.storage(lasting=True).kept)

    def test_the_variable_gives_the_usual_window_a_disposable_folder(self):
        os.environ[module.STORAGE_VARIABLE] = module.TEMPORARY
        self.assert_disposable(self.storage(lasting=True))
        self.assertFalse(self.lasting.exists())

    def test_the_folder_lies_outside_the_data_folder(self):
        chosen = self.storage(lasting=True)
        assert chosen.path is not None
        self.assertNotIn(self.directories.data, chosen.path.parents)

    @unittest.skipIf(os.name == "nt", "POSIX permission bits")
    def test_only_the_user_may_read_it_even_where_it_was_open_before(self):
        self.lasting.mkdir(parents=True)
        self.lasting.chmod(0o755)
        for lasting in (True, False):
            chosen = self.storage(lasting=lasting)
            assert chosen.path is not None
            self.assertEqual(stat.S_IMODE(chosen.path.stat().st_mode), 0o700)

    def test_a_path_is_never_combined_with_private_mode(self):
        with self.assertRaises(ValueError):
            WindowStorage(self.home, disposable=True, private_mode=True)


class NothingStopsTheStartTests(_Folders):
    def test_a_file_in_the_place_of_the_lasting_folder(self):
        self.home.mkdir()
        self.lasting.write_text("not a folder", encoding="utf-8")
        self.assert_disposable(self.storage(lasting=True))
        self.assertEqual(self.lasting.read_text(encoding="utf-8"), "not a folder")

    def test_a_link_in_the_place_of_the_lasting_folder(self):
        target = self.home / "elsewhere"
        target.mkdir(parents=True)
        link_to(self.lasting, target)
        self.assert_disposable(self.storage(lasting=True))
        self.assertEqual(list(target.iterdir()), [])

    def test_a_link_in_the_place_of_the_disposable_folders(self):
        target = self.home / "elsewhere"
        target.mkdir(parents=True)
        link_to(self.parent, target)
        path = self.assert_disposable(self.storage(lasting=False))
        self.assertNotIn(self.parent, path.parents)
        self.assertEqual(list(target.iterdir()), [])

    def test_a_lasting_folder_that_cannot_be_written(self):
        with patch.object(module.tempfile, "TemporaryFile", side_effect=PermissionError):
            self.assert_disposable(self.storage(lasting=True))

    def test_a_disposable_folder_that_cannot_be_made_or_locked(self):
        for name in ("try_lock", "_locked_folder", "start_lock"):
            with (
                self.subTest(name=name),
                patch.object(module, name, side_effect=OSError),
            ):
                path = self.assert_disposable(self.storage(lasting=False))
                self.assertEqual(path.parent, self.temporary)

    def test_no_folder_at_all_is_left_to_pywebview(self):
        with (
            patch.object(module, "_locked_folder", side_effect=OSError),
            patch.object(module.tempfile, "mkdtemp", side_effect=OSError),
        ):
            chosen = self.storage(lasting=False)
        self.assertEqual(chosen.start_arguments(), {"private_mode": True})
        self.assertTrue(chosen.disposable)

    def test_a_leftover_that_cannot_be_deleted_stays_and_stops_nothing(self):
        folder = self.leftover()
        with patch.object(module.shutil, "rmtree", side_effect=PermissionError):
            self.assert_disposable(self.storage(lasting=False))
        self.assertTrue(folder.exists())
        self.assertTrue((self.parent / f"{folder.name}.lock").exists())

    def test_an_error_while_clearing_away_does_not_cost_the_folder_just_made(self):
        self.leftover()
        with patch.object(module, "_sweep_one", side_effect=OSError):
            path = self.assert_disposable(self.storage(lasting=False))
        self.assertEqual(path.parent, self.parent)

    def test_one_leftover_in_the_way_does_not_keep_the_next_one(self):
        self.leftover(name="aa" * 16)
        second = self.leftover(name="bb" * 16)
        real = module._sweep_one

        def stuck(lock: Path, folder: Path) -> None:
            if folder != second:
                raise PermissionError
            real(lock, folder)

        with patch.object(module, "_sweep_one", stuck):
            self.assert_disposable(self.storage(lasting=False))
        self.assertFalse(second.exists())


class NoTemporaryFolderTests(_Folders):
    """F-458-7: a system without a usable temporary folder still opens the window."""

    def no_temporary_folder(self):
        return patch.object(
            module.tempfile,
            "gettempdir",
            side_effect=FileNotFoundError("No usable temporary directory found"),
        )

    def test_the_disposable_folders_own_place_still_serves(self):
        with self.no_temporary_folder():
            path = self.assert_disposable(self.storage(lasting=False))
        self.assertEqual(path.parent, self.parent)

    def test_without_the_lock_either_pywebview_is_left_to_it(self):
        with self.no_temporary_folder(), self.without_lock():
            chosen = self.storage(lasting=False)
        self.assertEqual(chosen.start_arguments(), {"private_mode": True})

    def without_lock(self):
        return patch(
            "quiltor.infrastructure.platform.process_presence._wait_for_lock", side_effect=OSError
        )


class GoneLockFileTests(_Folders):
    """F-458-8: a lock file another start removed while this one opened it is not trusted."""

    def test_a_lock_on_a_file_that_is_gone_is_not_taken_for_one(self):
        real = module.try_lock

        def swept_away_meanwhile(descriptor):
            # What a sweeper may do between this start's open and its lock: the file it judged
            # empty and unlocked goes. Windows refuses the unlink of an open file, so the file is
            # made to look gone instead.
            for lock in self.temporary.glob("quiltor-window-*.lock"):
                if os.name == "nt":
                    stat_of_others.add(str(lock))
                else:
                    lock.unlink()
            return real(descriptor)

        stat_of_others: set[str] = set()
        real_stat = module.os.stat

        def looked_at(path, *args, **kwargs):
            if str(path) in stat_of_others:
                raise FileNotFoundError(path)
            return real_stat(path, *args, **kwargs)

        with (
            patch(
                "quiltor.infrastructure.platform.process_presence._wait_for_lock",
                side_effect=OSError,
            ),
            patch.object(module, "try_lock", swept_away_meanwhile),
            patch.object(module.os, "stat", looked_at),
        ):
            chosen = self.storage(lasting=False)
        path = self.assert_disposable(chosen)
        lock = path.with_name(f"{path.name}.lock")
        # Either a locked folder whose lock file is really there, or the last way out: a
        # temporary folder of a name that is never swept, without a lock file.
        if re.fullmatch(r"quiltor-window-[0-9a-f]{32}", path.name):
            self.assertNotIn(
                str(lock), stat_of_others, "a folder whose lock file is gone is never cleared away"
            )
            self.assertTrue(lock.exists())
        else:
            self.assertFalse(lock.exists())


class ReplacedLockFileTests(_Folders):
    """F-458-8, second form: the name now belongs to another file than the one locked."""

    def test_a_lock_on_a_file_that_was_replaced_is_not_taken_for_one(self):
        other = self.home.parent / "another-file"
        other.write_text("someone else's", encoding="utf-8")
        replaced: set[str] = set()
        real_stat = module.os.stat
        real_lock = module.try_lock

        def locked(descriptor):
            for lock in self.temporary.glob("quiltor-window-*.lock"):
                replaced.add(str(lock))
            return real_lock(descriptor)

        def looked_at(path, *args, **kwargs):
            if str(path) in replaced:
                return real_stat(other)
            return real_stat(path, *args, **kwargs)

        with (
            patch(
                "quiltor.infrastructure.platform.process_presence._wait_for_lock",
                side_effect=OSError,
            ),
            patch.object(module, "try_lock", locked),
            patch.object(module.os, "stat", looked_at),
        ):
            path = self.assert_disposable(self.storage(lasting=False))
        self.assertNotIn(str(path.with_name(f"{path.name}.lock")), replaced)


class SweepTests(_Folders):
    def test_what_an_ended_window_left_is_deleted(self):
        folder = self.leftover()
        self.assert_disposable(self.storage(lasting=False))
        self.assertFalse(folder.exists())
        self.assertFalse((self.parent / f"{folder.name}.lock").exists())

    def test_a_living_windows_folder_stays(self):
        living = self.assert_disposable(self.storage(lasting=False))
        (living / "Local Storage").write_text("draft", encoding="utf-8")
        self.assert_disposable(self.storage(lasting=False))
        self.assertTrue((living / "Local Storage").exists())

    def test_nothing_else_is_touched(self):
        kept = [
            parent / name
            for parent in (self.parent, self.temporary)
            # The last one has no lock file beside it: nobody can say whether its window lives.
            for name in ("notes", "quiltor-window-notes", "quiltor-window-" + "cd" * 16)
        ]
        for folder in kept:
            folder.mkdir(parents=True)
            (folder / "text").write_text("mine", encoding="utf-8")
        for folder in kept:
            if not folder.name.endswith("cd"):
                folder.with_name(f"{folder.name}.lock").touch()
        self.assert_disposable(self.storage(lasting=False))
        for folder in kept:
            self.assertTrue((folder / "text").exists(), folder.name)

    def test_a_link_is_not_followed(self):
        target = self.home / "elsewhere"
        target.mkdir(parents=True)
        (target / "text").write_text("mine", encoding="utf-8")
        name = "quiltor-window-" + "ef" * 16
        self.parent.mkdir()
        for parent in (self.parent, self.temporary):
            link_to(parent / name, target)
            (parent / f"{name}.lock").touch()
        self.assert_disposable(self.storage(lasting=False))
        self.assertTrue((target / "text").exists())

    def without_the_lock(self):
        """As on a network share, or while another start is at work."""
        return patch(
            "quiltor.infrastructure.platform.process_presence._wait_for_lock", side_effect=OSError
        )

    def test_a_folder_made_without_the_lock_lives_while_its_window_does(self):
        with self.without_the_lock():
            living = self.assert_disposable(self.storage(lasting=False))
        self.assertEqual(living.parent, self.temporary)
        # Locked as well, so that a later start may clear it away once its window is gone.
        self.assertTrue(living.with_name(f"{living.name}.lock").is_file())
        self.assert_disposable(self.storage(lasting=False))
        self.assertTrue(living.is_dir())

    def test_a_folder_made_without_the_lock_is_cleared_away_later(self):
        folder = self.leftover(self.temporary)
        with self.without_the_lock():
            self.assert_disposable(self.storage(lasting=False))
        self.assertTrue(folder.exists(), "nothing is judged without the lock")
        self.assert_disposable(self.storage(lasting=False))
        self.assertFalse(folder.exists())
        self.assertFalse(folder.with_name(f"{folder.name}.lock").exists())

    @unittest.skipIf(os.name == "nt", "POSIX owners")
    def test_another_users_folder_is_not_touched(self):
        folder = self.leftover(self.temporary)
        another = folder.stat().st_uid + 1
        with patch.object(module.os, "getuid", return_value=another):
            self.assert_disposable(self.storage(lasting=False))
        self.assertTrue(folder.exists())

    def test_where_locks_do_not_work_nothing_is_deleted(self):
        """A network share: every folder would look like a dead window's."""
        folder = self.leftover()
        with self.without_the_lock():
            path = self.assert_disposable(self.storage(lasting=False))
        self.assertTrue(folder.exists())
        self.assertEqual(path.parent, self.temporary)

    def test_a_lasting_start_clears_nothing_away(self):
        folder = self.leftover()
        self.storage(lasting=True)
        self.assertTrue(folder.exists())


class ReleaseTests(_Folders):
    def test_a_closed_window_takes_its_folder_along(self):
        chosen = self.storage(lasting=False)
        path = self.assert_disposable(chosen)
        (path / "Local Storage").write_text("draft", encoding="utf-8")
        chosen.release()
        self.assertFalse(path.exists())
        self.assertFalse(path.with_name(f"{path.name}.lock").exists())

    def test_the_lasting_folder_stays(self):
        chosen = self.storage(lasting=True)
        (self.lasting / "Local Storage").write_text("draft", encoding="utf-8")
        chosen.release()
        self.assertTrue((self.lasting / "Local Storage").exists())

    def test_a_folder_still_in_use_goes_with_the_next_start(self):
        chosen = self.storage(lasting=False)
        path = self.assert_disposable(chosen)
        with patch.object(module.shutil, "rmtree", side_effect=PermissionError):
            chosen.release(0.2)
        self.assertTrue(path.exists())
        self.assert_disposable(self.storage(lasting=False))
        self.assertFalse(path.exists())

    def test_it_is_tried_again_while_the_web_view_lets_go(self):
        chosen = self.storage(lasting=False)
        path = self.assert_disposable(chosen)
        real = module.shutil.rmtree
        attempts: list[Path] = []

        def busy_at_first(folder, *args, **kwargs):
            attempts.append(folder)
            if len(attempts) < 3:
                raise PermissionError
            return real(folder, *args, **kwargs)

        with patch.object(module.shutil, "rmtree", busy_at_first):
            chosen.release()
        self.assertFalse(path.exists())


CHILD = """
import sys, time
from pathlib import Path
from quiltor.hosts.desktop import window_storage as module

home, pause = Path(sys.argv[1]), sys.argv[2] == "pause"
real = module.try_lock

def paused(descriptor):
    (home / "made").touch()
    while not (home / "go").exists():
        time.sleep(0.02)
    return real(descriptor)

if pause:
    module.try_lock = paused
from quiltor.infrastructure.platform.directories import from_legacy_home
chosen = module.window_storage(from_legacy_home(home), lasting=False, os_name="windows")
(chosen.path / "draft").write_text("text", encoding="utf-8")
print(chosen.path, flush=True)
time.sleep(60)
"""


class TwoProcessTests(_Folders):
    def child(self, *, pause: bool) -> subprocess.Popen[str]:
        self.home.mkdir(exist_ok=True)
        environment = os.environ | {"PYTHONPATH": str(ROOT / "src"), "PYTHONUTF8": "1"}
        process = subprocess.Popen(
            [sys.executable, "-c", CHILD, str(self.home), "pause" if pause else "run"],
            stdout=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            env=environment,
        )

        def end() -> None:
            process.kill()
            process.wait(10)
            assert process.stdout is not None
            process.stdout.close()

        self.addCleanup(end)
        return process

    def path_of(self, process: subprocess.Popen[str]) -> Path:
        assert process.stdout is not None
        return Path(process.stdout.readline().strip())

    def wait_for(self, condition, seconds: float = 30.0) -> None:
        deadline = time.monotonic() + seconds
        while not condition():
            self.assertLess(time.monotonic(), deadline, "waited too long")
            time.sleep(0.05)

    def test_a_start_held_up_between_making_and_locking_loses_nothing(self):
        dead = self.leftover()
        process = self.child(pause=True)
        self.wait_for((self.home / "made").exists)
        # The other start is in the middle of it: this one neither judges nor deletes anything.
        path = self.assert_disposable(self.storage(lasting=False))
        self.assertNotIn(self.parent, path.parents)
        self.assertTrue(dead.exists())
        (self.home / "go").touch()
        living = self.path_of(process)
        self.assertEqual(living.parent, self.parent)
        self.assert_disposable(self.storage(lasting=False))
        self.assertTrue((living / "draft").exists())
        self.assertFalse(dead.exists())

    def test_a_killed_window_is_cleared_away_and_a_living_one_is_not(self):
        process = self.child(pause=False)
        folder = self.path_of(process)
        self.assert_disposable(self.storage(lasting=False))
        self.assertTrue((folder / "draft").exists())
        process.kill()
        process.wait(10)

        def cleared() -> bool:
            # The system may free a killed process's lock a moment later.
            self.storage(lasting=False).release(0)
            return not folder.exists()

        self.wait_for(cleared)


class WiringTests(unittest.TestCase):
    """`main` opens a window, so its wiring is read, not run."""

    def setUp(self) -> None:
        tree = ast.parse(APP_SOURCE.read_text(encoding="utf-8"), filename=str(APP_SOURCE))
        self.main = next(
            node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == "main"
        )

    def calls(self, name: str) -> list[ast.Call]:
        return [
            node
            for node in ast.walk(self.main)
            if isinstance(node, ast.Call) and ast.unparse(node.func) == name
        ]

    def test_the_port_that_decides_is_the_one_the_server_listens_on(self):
        targets = [
            ast.unparse(node.targets[0])
            for node in ast.walk(self.main)
            if isinstance(node, ast.Assign)
            and isinstance(node.value, ast.Call)
            and ast.unparse(node.value.func) == "_start_server"
        ]
        self.assertEqual(targets, ["(web_application, port)"])
        stores = [
            node
            for node in ast.walk(self.main)
            if isinstance(node, ast.Name) and node.id == "port" and isinstance(node.ctx, ast.Store)
        ]
        self.assertEqual(len(stores), 1)
        (call,) = self.calls("window_storage")
        self.assertEqual(
            ast.unparse(call), "window_storage(app_dirs, lasting=port == DEFAULT_PORT)"
        )

    def test_the_page_learns_whether_its_store_is_kept_before_the_window_opens(self):
        """F-458-2, T-476: from the storage chosen, never from the port; after the server listens."""
        settings = [
            node
            for node in ast.walk(self.main)
            if isinstance(node, ast.Assign)
            and ast.unparse(node.targets[0]) == "web_application.window_store_kept"
        ]
        self.assertEqual([ast.unparse(node.value) for node in settings], ["storage.kept"])
        (server,) = self.calls("_start_server")
        (chosen,) = self.calls("window_storage")
        (window,) = self.calls("webview.create_window")
        self.assertLess(server.lineno, chosen.lineno)
        self.assertLess(chosen.lineno, settings[0].lineno)
        self.assertLess(settings[0].lineno, window.lineno)

    def test_the_window_is_started_with_exactly_that_storage_and_it_is_released_after(self):
        (start,) = self.calls("webview.start")
        self.assertEqual(ast.unparse(start), "webview.start(**storage.start_arguments())")
        (release,) = self.calls("storage.release")
        self.assertGreater(release.lineno, start.lineno)


if __name__ == "__main__":
    unittest.main()
