"""No test run reaches the real folders of the person at this machine (D-T-527-2)."""

import ast
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import _isolation

from quiltor.infrastructure.inference.installer import installer_paths
from quiltor.infrastructure.persistence.sqlite import config
from quiltor.infrastructure.platform import directories
from quiltor.infrastructure.platform.adapters.credentials import default_credential_vault

TESTS = Path(__file__).resolve().parent
ROOT = TESTS.parents[1]

# A test run that kills a process in the middle of a restore, as the crash tests do.
KILLED_RESTORE = """
import os, subprocess, sys
sys.path.insert(0, os.path.join("tests", "python"))
import _isolation

child = (
    "import os\\n"
    "from quiltor.infrastructure.platform.restore_staging import restore_staging\\n"
    "with restore_staging('quiltor-restore-'): os._exit(9)"
)
sys.exit(subprocess.run([sys.executable, "-c", child]).returncode)
"""


class WritingWhereTheProductWouldTests(unittest.TestCase):
    """Writes for real. ForeignFoldersStayEmptyTests runs this with a stranger's folders set."""

    def test_everything_written_lands_in_the_folder_of_this_run(self):
        run = Path(os.environ[_isolation.ROOT_VARIABLE])
        paths, places = installer_paths(), directories.current()
        default_credential_vault().write("service", "account", "secret")
        folders = (
            paths.models,
            paths.mlx_models,
            paths.runtime,
            config.DATA,
            config.SQLitePaths.from_environment().data,
            places.data,
            places.config,
            places.cache,
            places.logs,
            Path.home(),
        )
        for folder in folders:
            folder.mkdir(parents=True, exist_ok=True)
            (folder / "written-by-a-test").write_bytes(b"")
            self.assertTrue(folder.resolve().is_relative_to(run), "a folder outside this run")
        # Subprocesses inherit it.
        home = subprocess.run(
            [sys.executable, "-c", "import pathlib; print(pathlib.Path.home())"],
            capture_output=True,
            text=True,
            check=True,
        ).stdout.strip()
        self.assertEqual(Path(home), Path.home())


class ForeignFoldersStayEmptyTests(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.foreign = Path(temporary.name).resolve() / "the real folders"
        self.scratch = Path(temporary.name).resolve() / "temp"
        self.scratch.mkdir()

    def environment(self) -> dict[str, str]:
        """As on a machine where somebody uses Quiltor; no trace of this run's isolation."""
        home = self.foreign / "home"
        folders = {
            "QUILTOR_MODELS_DIR": self.foreign / "models",
            "QUILTOR_HOME": self.foreign / "quiltor",
            "QUILTOR_DATA_DIR": self.foreign / "data",
            "HOME": home,
            "USERPROFILE": home,
            "APPDATA": home / "AppData" / "Roaming",
            "LOCALAPPDATA": home / "AppData" / "Local",
            "XDG_CONFIG_HOME": home / ".config",
            "XDG_CACHE_HOME": home / ".cache",
            "XDG_DATA_HOME": home / ".local" / "share",
            "XDG_STATE_HOME": home / ".local" / "state",
        }
        for folder in folders.values():
            folder.mkdir(parents=True, exist_ok=True)
        (self.foreign / "models" / "gguf").mkdir(exist_ok=True)
        inherited = {
            name: value
            for name, value in os.environ.items()
            if name not in (_isolation.ROOT_VARIABLE, "QUILTOR_CREDENTIAL_BACKEND")
        }
        scratch = dict.fromkeys(("TEMP", "TMP", "TMPDIR"), str(self.scratch))
        return {
            **inherited,
            **{name: str(folder) for name, folder in folders.items()},
            **scratch,
            "PYTHONPATH": str(ROOT / "src"),
            "PYTHONDONTWRITEBYTECODE": "1",
        }

    def run_tests(self, *arguments: str) -> None:
        environment = self.environment()
        before = set(self.foreign.rglob("*"))
        result = subprocess.run(
            [sys.executable, "-m", "unittest", *arguments],
            cwd=ROOT,
            env=environment,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=300,
        )
        written = sorted(map(str, set(self.foreign.rglob("*")) - before))
        self.assertEqual(written, [], "a test run wrote into the real folders")
        self.assertEqual(result.returncode, 0, result.stderr[-3000:])
        self.assertRegex(result.stderr, r"Ran [1-9]\d* test")
        self.assertEqual(list(self.scratch.glob("quiltor-tests-*")), [], "a run left its folder")

    def discover(self, pattern: str, *more: str) -> None:
        self.run_tests("discover", "-s", "tests/python", "-t", "tests/python", "-p", pattern, *more)

    def test_a_restore_ended_hard_leaves_nothing_in_the_system_temp(self):
        result = subprocess.run(
            [sys.executable, "-c", KILLED_RESTORE],
            cwd=ROOT,
            env=self.environment(),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=300,
        )
        self.assertEqual(result.returncode, 9, result.stderr[-3000:])
        self.assertEqual([path.name for path in self.scratch.iterdir()], [], "left in the temp")

    def test_by_discovery(self):
        self.discover("test_isolation.py", "-k", "WritingWhereTheProductWouldTests")

    def test_by_module_name(self):
        self.run_tests("tests.python.test_isolation.WritingWhereTheProductWouldTests")

    def test_installer_and_model_tests(self):
        for pattern in (
            "test_installer.py",
            "test_inference_models_dir.py",
            "test_llm_runtimes.py",
            "test_runtime_payload.py",
            "test_mlx_payload.py",
        ):
            if (TESTS / pattern).exists():
                with self.subTest(pattern):
                    self.discover(pattern)


class EveryModuleIsIsolatedTests(unittest.TestCase):
    @staticmethod
    def first_import_from_outside_the_library(source: str) -> str:
        for node in ast.parse(source).body:
            if isinstance(node, ast.Import):
                names = [alias.name for alias in node.names]
            elif isinstance(node, ast.ImportFrom):
                names = [node.module or ""]
            else:
                continue
            for name in names:
                if name.split(".")[0] not in sys.stdlib_module_names:
                    return name
        return ""

    def test_every_test_module_imports_the_isolation_first(self):
        modules = sorted(TESTS.glob("test_*.py"))
        self.assertGreater(len(modules), 100)
        unprotected = [
            module.name
            for module in modules
            if self.first_import_from_outside_the_library(module.read_text(encoding="utf-8"))
            != "_isolation"
        ]
        self.assertEqual(
            unprotected,
            [],
            "add `import _isolation  # noqa: F401` above the first import that is not from the "
            "standard library",
        )


if __name__ == "__main__":
    unittest.main()
