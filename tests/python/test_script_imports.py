"""Scripts that load helpers of this suite find them with the path they set themselves (T-569).

`unittest` runs from the repository root and so hides a missing entry: a helper that imports
another as ``tests.python.…`` needs the root on the path, and some of these scripts run in a
browser job or a release check only. Each is loaded here in a process of its own, outside the
repository, with nothing on the path but what its caller gives it.
"""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import _isolation  # noqa: F401

from tests.python import test_restore_full_disk

ROOT = Path(__file__).resolve().parents[2]
SOURCES = str(ROOT / "src")
#: Loads a script as running it would, up to its main part, then what it imports only later.
LOAD = """
import importlib, os, runpy, sys
script, *later = sys.argv[1:]
sys.path[0] = os.path.dirname(script)
runpy.run_path(script)
for name in later:
    importlib.import_module(name)
"""


class ScriptImportTests(unittest.TestCase):
    def _load(self, script: str, *later: str, python_path: str) -> None:
        with tempfile.TemporaryDirectory() as elsewhere:
            done = subprocess.run(
                [sys.executable, "-c", LOAD, str(ROOT / script), *later],
                cwd=elsewhere,
                env={**os.environ, "PYTHONPATH": python_path},
                capture_output=True,
                text=True,
                timeout=120,
            )
        self.assertEqual(done.returncode, 0, done.stderr[-2000:])

    def test_the_oidc_stack_finds_the_issuer(self) -> None:
        self._load("tests/e2e-oidc/support/oidc_stack.py", python_path=SOURCES)

    def test_the_llama_conformance_run_finds_its_suite(self) -> None:
        self._load(
            "tools/ci/llama_conformance.py", "test_local_ai_conformance", python_path=SOURCES
        )

    def test_the_stacks_of_the_browser_suite_find_the_issuer(self) -> None:
        # tests/e2e/support/cloud-endpoint.ts and hosted-usage.ts start them with the root.
        for name in ("cloud_issuer", "usage_stack"):
            with self.subTest(name):
                self._load(f"tests/e2e/support/{name}.py", python_path=str(ROOT))

    def test_the_full_disk_scenario_finds_the_shared_limit(self) -> None:
        with patch.dict(os.environ, {"PYTHONPATH": SOURCES}):
            python_path = test_restore_full_disk.script_environment()["PYTHONPATH"]
        self._load("tests/python/test_restore_full_disk.py", python_path=python_path)


if __name__ == "__main__":
    unittest.main()
