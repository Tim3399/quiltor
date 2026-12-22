"""The start token is the same whatever time zone and locale the asking process has (T-607)."""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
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
        self.sweep_elsewhere(SWEEP_WORKSPACES, self.temp)
        self.assertTrue(workspace.is_dir())


if __name__ == "__main__":
    unittest.main()
