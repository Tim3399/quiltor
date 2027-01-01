"""The parallel backend runner finds what the serial run finds, and reports every failure (T-252).

Each case builds a small throwaway suite in a temp directory and starts the runner on it, the
way CI does.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import _isolation  # noqa: F401

REPO_ROOT = Path(__file__).resolve().parents[2]
RUNNER = REPO_ROOT / "tools" / "dev" / "backend-tests.py"

PASSING = """
import unittest

class First(unittest.TestCase):
    def test_a(self):
        pass

class Second(unittest.TestCase):
    def test_b(self):
        pass

    def test_c(self):
        pass
"""

FAILING = """
import unittest

class Failing(unittest.TestCase):
    def test_red(self):
        self.assertEqual(1, 2)
"""

CRASHING = """
import os
import unittest

class Crash(unittest.TestCase):
    def test_exit(self):
        os._exit(3)
"""

HANGING = """
import time
import unittest

class Hangs(unittest.TestCase):
    def test_waits(self):
        time.sleep(300)
"""

# The second class is skipped as a whole: unittest leaves its two tests out of "Ran".
SKIPPED_CLASS = """
import unittest

class Runs(unittest.TestCase):
    def test_a(self):
        pass

class Skipped(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        raise unittest.SkipTest("needs a server")

    def test_b(self):
        pass

    def test_c(self):
        pass
"""

# Two tests in the runner's own process, one in the unit's: the marker exists by then.
LOSES_A_TEST = """
import unittest
from pathlib import Path

MARKER = Path(__file__).with_name("seen.marker")
FIRST = not MARKER.exists()
MARKER.write_text("seen")

class Shrinking(unittest.TestCase):
    def test_always(self):
        pass

    if FIRST:
        def test_only_the_first_time(self):
            pass
"""

SEES_THE_CALLERS_ENVIRONMENT = """
import os
import unittest

class Environment(unittest.TestCase):
    def test_a_variable_of_the_job_arrives(self):
        self.assertEqual(os.environ["QUILTOR_TEST_SMALL_DISK"], "/small")
"""


class BackendRunnerTests(unittest.TestCase):
    def run_suite(
        self,
        modules: dict[str, str],
        durations: dict[str, float] | None = None,
        options: tuple[str, ...] = (),
    ):
        """Exit code and output of the runner on a suite of these files."""
        tests = Path(self.enterContext(tempfile.TemporaryDirectory())) / "tests"
        for name, source in modules.items():
            path = tests / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(source, encoding="utf-8")
        if durations is not None:
            (tests / "durations.json").write_text(json.dumps({"units": durations}))
        completed = subprocess.run(
            [sys.executable, str(RUNNER), "--start", str(tests), "--workers", "2", *options],
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=os.environ | {"QUILTOR_TEST_SMALL_DISK": "/small"},
            check=False,
        )
        return completed.returncode, completed.stdout + completed.stderr

    def assert_red(self, modules: dict[str, str], *messages: str) -> None:
        code, output = self.run_suite(modules)
        self.assertEqual(code, 1, output)
        for message in messages:
            self.assertIn(message, output)

    def test_a_green_suite_is_run_in_full(self):
        code, output = self.run_suite(
            {
                "test_passing.py": PASSING,
                "test_environment.py": SEES_THE_CALLERS_ENVIRONMENT,
                "test_skipped_class.py": SKIPPED_CLASS,
                "test_skipped.py": "import unittest\n\nraise unittest.SkipTest('not here')\n",
                "test_shared_support.py": "VALUE = 1\n",
            }
        )
        self.assertEqual(code, 0, output)
        self.assertIn("Ran 6 tests in 4 units with 2 workers", output)
        self.assertIn("(skipped=2) -- OK", output)

    def test_a_red_module_fails_the_run_and_shows_its_output(self):
        self.assert_red(
            {"test_passing.py": PASSING, "test_failing.py": FAILING},
            "FAILED unit test_failing: exit code 1",
            "AssertionError: 1 != 2",
        )

    def test_a_module_that_does_not_load_fails_the_run(self):
        self.assert_red(
            {"test_passing.py": PASSING, "test_broken.py": "raise RuntimeError('broken')\n"},
            "FAILED unit test_broken: exit code 1",
            "RuntimeError: broken",
        )

    def test_a_module_without_a_test_fails_the_run(self):
        self.assert_red(
            {"test_passing.py": PASSING, "test_empty.py": "VALUE = 1\n"},
            "FAILED unit test_empty:",
            "holds no test",
        )

    def test_a_suite_without_a_module_fails(self):
        self.assert_red({"helper.py": "VALUE = 1\n"}, "no test module in")

    def test_a_process_that_dies_fails_the_run(self):
        self.assert_red(
            {"test_crash.py": CRASHING},
            "FAILED unit test_crash: exit code 3; reported no 'Ran N tests' line",
        )

    def test_a_module_that_hangs_is_ended_and_named(self):
        code, output = self.run_suite({"test_hanging.py": HANGING}, options=("--unit-timeout", "8"))
        self.assertEqual(code, 1, output)
        self.assertIn("FAILED unit test_hanging: still running after 8 s, ended", output)
        self.assertIn("test_waits (test_hanging.Hangs", output)

    def test_a_unit_that_loses_a_test_fails_the_run(self):
        self.assert_red(
            {"test_shrinking.py": LOSES_A_TEST},
            "FAILED unit test_shrinking: ran 1 tests, 2 were discovered",
        )

    def test_a_test_only_the_serial_run_finds_fails_the_run(self):
        self.assert_red(
            {
                "test_passing.py": PASSING,
                "package/__init__.py": "",
                "package/test_deeper.py": FAILING,
            },
            "the units hold 3 tests, the serial run finds 4",
        )

    def test_a_slow_module_is_split_by_class(self):
        code, output = self.run_suite({"test_slow.py": PASSING}, {"test_slow": 99.0})
        self.assertEqual(code, 0, output)
        self.assertIn("--- test_slow.First (", output)
        self.assertIn("--- test_slow.Second (", output)
        self.assertIn("Ran 3 tests in 2 units", output)

    def test_a_module_without_a_recorded_time_is_placed_by_its_number_of_tests(self):
        """Three tests at the 20 seconds a test takes on average are too long for one unit."""
        code, output = self.run_suite(
            {"test_known.py": FAILING.replace("1, 2", "1, 1"), "test_new.py": PASSING},
            {"test_known": 20.0},
        )
        self.assertEqual(code, 0, output)
        self.assertIn("--- test_new.Second (", output)


if __name__ == "__main__":
    unittest.main()
