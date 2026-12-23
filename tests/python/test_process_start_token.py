"""The start token is the same whatever time zone and locale the asking process has (T-607)."""

from __future__ import annotations

import errno
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from collections.abc import Callable
from pathlib import Path
from typing import Any
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.infrastructure.inference import installer
from quiltor.infrastructure.platform import restore_staging, system
from quiltor.infrastructure.platform.adapters import linux, macos

SRC = str(Path(restore_staging.__file__).resolve().parents[3])
#: Two time zones and two locales; every pair differs from the first in one of them or both.
ENVIRONMENTS = [
    {"TZ": "UTC", "LC_ALL": "C"},
    {"TZ": "Asia/Tokyo", "LC_ALL": "C"},
    {"TZ": "UTC", "LC_ALL": "de_DE.UTF-8"},
    {"TZ": "Asia/Tokyo", "LC_ALL": "de_DE.UTF-8"},
]
OTHER = ENVIRONMENTS[-1]

SWEEP_RESTORE = """
import sys
from pathlib import Path
from quiltor.infrastructure.platform.restore_staging import sweep_restore_staging
sweep_restore_staging(Path(sys.argv[1]))
"""
SWEEP_WORKSPACES = """
import sys
from pathlib import Path
from quiltor.infrastructure.inference.installer import _sweep_workspaces
_sweep_workspaces(Path(sys.argv[1]))
"""


@unittest.skipIf(
    system.os_name() == "windows" or shutil.which("ps") is None, "the token comes from `ps`"
)
class PsStartTokenTests(unittest.TestCase):
    def test_the_token_of_a_process_does_not_depend_on_time_zone_or_locale(self):
        for read in (macos.process_start, linux._ps_start):
            with self.subTest(adapter=read.__module__):
                tokens = []
                for environment in ENVIRONMENTS:
                    with patch.dict(os.environ, environment):
                        tokens.append(read(os.getpid()))
                self.assertIsNotNone(tokens[0])
                self.assertEqual(tokens, [tokens[0]] * len(ENVIRONMENTS))


class LiveOwnerAcrossEnvironmentsTests(unittest.TestCase):
    """This process owns the folder; a second one with another TZ and LC_ALL sweeps."""

    def setUp(self) -> None:
        self.temp = Path(tempfile.mkdtemp(prefix="quiltor-test-607-"))
        self.addCleanup(shutil.rmtree, self.temp, True)

    def sweep_elsewhere(self, program: str, folder: Path) -> None:
        subprocess.run(
            [sys.executable, "-c", program, str(folder)],
            env={**os.environ, **OTHER, "PYTHONPATH": SRC},
            check=True,
            timeout=60,
        )

    def test_the_restore_sweep_keeps_a_live_owners_folder(self):
        with (
            patch.dict(os.environ, ENVIRONMENTS[0]),
            patch.object(tempfile, "tempdir", str(self.temp)),
            restore_staging.restore_staging("quiltor-restore-") as directory,
        ):
            then = time.time() - restore_staging.MIN_AGE_SECONDS - 60
            os.utime(directory, (then, then))
            self.sweep_elsewhere(SWEEP_RESTORE, self.temp)
            self.assertTrue(Path(directory).is_dir())

    def test_the_installer_sweep_keeps_a_live_owners_workspace(self):
        with patch.dict(os.environ, ENVIRONMENTS[0]):
            workspace = installer._create_workspace(self.temp)
        then = time.time() - restore_staging.MIN_AGE_SECONDS - 60
        os.utime(workspace, (then, then))
        self.sweep_elsewhere(SWEEP_WORKSPACES, self.temp)
        self.assertTrue(workspace.is_dir())


class _OwnFolders(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = Path(tempfile.mkdtemp(prefix="quiltor-test-607-"))
        self.addCleanup(shutil.rmtree, self.temp, True)

    def age(self, folder: Path, seconds: float = restore_staging.MIN_AGE_SECONDS + 60) -> None:
        then = time.time() - seconds
        os.utime(folder, (then, then))

    def staging_folder(self, started: str) -> Path:
        folder = Path(tempfile.mkdtemp(prefix="quiltor-restore-", dir=self.temp))
        owner = {"pid": os.getpid(), "started": started}
        (folder / restore_staging.MARKER).write_text(json.dumps(owner), encoding="utf-8")
        self.age(folder)
        return folder

    def workspace(self, pid: int, token: str, number: int = 1) -> Path:
        folder = self.temp / f".llamacpp-{pid}-{token}-{number:08x}"
        folder.mkdir()
        self.age(folder)
        return folder


@unittest.skipIf(
    system.os_name() == "windows" or not os.path.exists("/bin/ps"), "the token comes from `ps`"
)
class MacOwnerTests(_OwnFolders):
    """Both sweeps with the macOS adapter, which Linux can run as well: it has a `ps` too."""

    def setUp(self) -> None:
        super().setUp()
        patcher = patch.object(restore_staging, "system", macos)
        patcher.start()
        self.addCleanup(patcher.stop)

    def assert_both_sweeps_keep(self, started: str) -> None:
        folder = self.staging_folder(started)
        token = hashlib.sha256(started.encode()).hexdigest()[:12]
        workspace = self.workspace(os.getpid(), token)
        restore_staging.sweep_restore_staging(self.temp)
        self.assertTrue(folder.is_dir(), "the restore sweep took a live owner's folder")
        installer._sweep_workspaces(self.temp)
        self.assertTrue(workspace.is_dir(), "the installer took a live owner's workspace")

    def test_a_live_owner_of_3_26_3_keeps_its_folders(self):
        with patch.dict(os.environ, OTHER):
            # Word for word what 3.26.3 ran.
            old = subprocess.run(
                ["ps", "-o", "lstart=", "-p", str(os.getpid())],
                capture_output=True,
                text=True,
                check=True,
            ).stdout.strip()
            self.assertNotEqual(old, macos.process_start(os.getpid()))
            self.assert_both_sweeps_keep(old)

    def test_ps_is_found_without_a_path(self):
        found = macos.process_start(os.getpid())
        with patch.dict(os.environ, {"PATH": str(self.temp)}):
            self.assertEqual(macos.process_start(os.getpid()), found)

    def test_a_ps_that_cannot_be_started_takes_nothing_from_a_live_owner(self):
        started = macos.process_start(os.getpid())
        assert started is not None
        with patch.object(subprocess, "run", side_effect=PermissionError(1, "not permitted")):
            for read in (
                macos.process_start,
                macos.process_start_unpinned,
                linux._ps_start,
            ):
                self.assertEqual(read(os.getpid()), restore_staging.UNREADABLE)
            self.assert_both_sweeps_keep(started)

    def sweep_with_a_second_ps_that_cannot_be_started(
        self, sweep: Callable[[Path], object]
    ) -> None:
        # The first `ps` reads the pinned form, the second the form of 3.26.3.
        real = subprocess.run
        calls: list[object] = []

        def run(*args: Any, **kwargs: Any) -> Any:
            calls.append(args)
            if len(calls) == 2:
                raise BlockingIOError(errno.EAGAIN, "cannot fork")
            return real(*args, **kwargs)

        with patch.object(subprocess, "run", run):
            sweep(self.temp)
        self.assertEqual(len(calls), 2)

    def test_a_second_ps_that_cannot_be_started_keeps_the_staging_folder(self):
        folder = self.staging_folder("the start in another form")
        self.sweep_with_a_second_ps_that_cannot_be_started(restore_staging.sweep_restore_staging)
        self.assertTrue(folder.is_dir(), "the restore sweep took a live owner's folder")

    def test_a_second_ps_that_cannot_be_started_keeps_the_workspace(self):
        workspace = self.workspace(os.getpid(), "a" * 12)
        self.sweep_with_a_second_ps_that_cannot_be_started(installer._sweep_workspaces)
        self.assertTrue(workspace.is_dir(), "the installer took a live owner's workspace")


class WorkspaceAgeTests(_OwnFolders):
    def test_a_workspace_goes_only_when_it_is_a_day_old(self):
        young = self.workspace(4242, "a" * 12, 1)
        self.age(young, restore_staging.MIN_AGE_SECONDS - 600)
        old = self.workspace(4242, "a" * 12, 2)
        with (
            patch.object(installer, "process_start", return_value="another start"),
            patch.object(installer, "process_start_unpinned", return_value="another start"),
        ):
            installer._sweep_workspaces(self.temp)
        self.assertTrue(young.is_dir())
        self.assertFalse(old.exists())

    def test_a_workspace_whose_pid_is_gone_goes_at_once(self):
        workspace = self.workspace(4242, "a" * 12)
        self.age(workspace, 0)
        with patch.object(installer, "process_start", return_value=None):
            installer._sweep_workspaces(self.temp)
        self.assertFalse(workspace.exists())


if __name__ == "__main__":
    unittest.main()
