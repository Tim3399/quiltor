"""run_local_stack.py with stand-ins for llama-server and Quiltor; no model runs.

The cleanup test needs real Windows file handles: Windows refuses to delete a log
file that is still open, which is the WinError 32 this guards against (D-622 exception).
"""

from __future__ import annotations

import importlib.util
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import _isolation  # noqa: F401

ROOT = Path(__file__).resolve().parents[2]
TOOL = ROOT / "tools" / "evaluation" / "assistant" / "run_local_stack.py"
STAND_IN = Path(__file__).resolve().parent / "fixtures" / "run_local_stack" / "stand_in.py"

_spec = importlib.util.spec_from_file_location("run_local_stack", TOOL)
assert _spec is not None and _spec.loader is not None
run_local_stack = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(run_local_stack)

# Real lines from the 3f run of 2026-12-19 (llama.cpp b10218).
SAMPLE_LOG = """\
2.31.618.153 I slot print_timing: id  3 | task 0 | prompt eval time =   11453.37 ms /   459 tokens (   24.95 ms per token,    40.08 tokens per second)
2.31.618.162 I slot print_timing: id  3 | task 0 |        eval time =  130020.08 ms /   343 tokens (  379.07 ms per token,     2.64 tokens per second)
7.07.025.848 I slot print_timing: id  2 | task 344 | prompt eval time =  166821.75 ms /  4777 tokens (   34.92 ms per token,    28.64 tokens per second)
7.07.025.900 I slot print_timing: id  2 | task 344 |        eval time =   30000.00 ms /   270 tokens (  111.11 ms per token,     9.00 tokens per second)
"""


class TokenRateTest(unittest.TestCase):
    def test_parses_generation_lines_only(self) -> None:
        self.assertEqual(run_local_stack.generation_rates(SAMPLE_LOG), [2.64, 9.0])

    def test_summary_names_median_minimum_and_task_count(self) -> None:
        summary = run_local_stack.rate_summary([2.64, 9.0, 8.0])
        self.assertEqual(
            summary, "Token rate: median 8.00 tokens/s, minimum 2.64 tokens/s (tasks: 3)"
        )

    def test_summary_without_measurement(self) -> None:
        self.assertIn("tasks: 0", run_local_stack.rate_summary([]))


class StackRunTest(unittest.TestCase):
    def setUp(self) -> None:
        self.work = Path(tempfile.mkdtemp(prefix="run-local-stack-test-"))
        self.addCleanup(shutil.rmtree, self.work, ignore_errors=True)
        for role in ("runtime", "app", "seed", "scenarios"):
            shutil.copy(STAND_IN, self.work / f"{role}.py")
        (self.work / "model.gguf").write_text("stand-in")
        self.temp = self.work / "temp"
        self.temp.mkdir()

    def run_tool(
        self, mode: str, *extra: str, rate: str = "9.5"
    ) -> subprocess.CompletedProcess[str]:
        env = {
            **os.environ,
            "STAND_IN_MODE": mode,
            "STAND_IN_RATE": rate,
            # TemporaryDirectory lands here, so the test can see what was left behind.
            "TMP": str(self.temp),
            "TEMP": str(self.temp),
            "TMPDIR": str(self.temp),
        }
        return subprocess.run(
            [
                sys.executable,
                str(TOOL),
                "--runtime",
                str(self.work / "runtime.py"),
                "--model",
                str(self.work / "model.gguf"),
                "--app",
                str(self.work / "app.py"),
                "--seed",
                str(self.work / "seed.py"),
                "--scenarios",
                str(self.work / "scenarios.py"),
                "--report-dir",
                str(self.work / "reports"),
                *extra,
            ],
            env=env,
            capture_output=True,
            text=True,
            timeout=120,
        )

    def assert_cleaned_up(self, result: subprocess.CompletedProcess[str]) -> None:
        self.assertNotIn("WinError 32", result.stderr)
        self.assertNotIn("Traceback", result.stderr)
        self.assertEqual(list(self.temp.iterdir()), [], "temporary folder left behind")

    def test_all_green_exits_zero_and_cleans_up(self) -> None:
        result = self.run_tool("pass")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_cleaned_up(result)
        self.assertIn(
            "Token rate: median 9.50 tokens/s, minimum 9.50 tokens/s (tasks: 4)", result.stdout
        )
        self.assertEqual(len(list((self.work / "reports").glob("*-comparison.json"))), 1)

    def test_red_case_exits_one_and_still_writes_the_comparison(self) -> None:
        result = self.run_tool("fail")
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assert_cleaned_up(result)
        self.assertEqual(len(list((self.work / "reports").glob("*-comparison.json"))), 1)

    def test_tool_error_exits_two(self) -> None:
        result = self.run_tool("crash")
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assert_cleaned_up(result)
        self.assertIn("Token rate:", result.stdout)

    def test_slow_generation_aborts_as_disturbed(self) -> None:
        result = self.run_tool("pass", "--min-tokens-per-second", "6", rate="2.5")
        self.assertEqual(result.returncode, 3, result.stderr)
        self.assertIn("Messung gestört, nicht gewertet", result.stderr)
        self.assert_cleaned_up(result)
        self.assertIn("Token rate: median 2.50", result.stdout)

    def test_normal_generation_is_not_disturbed(self) -> None:
        result = self.run_tool("pass", "--min-tokens-per-second", "6")
        self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == "__main__":
    unittest.main()
