"""Run the backend suite in parallel: one Python process per test module.

The serial command stays the reference and the fallback:

    python -m unittest discover -s tests/python -t tests/python

This runner discovers the same tests, groups them into units (a module, or one class of a
module that is too long to be a single unit), and runs each unit in a fresh interpreter with
the load path of the serial command:

    python -m unittest discover -s tests/python -t tests/python -p <file>.py [-k "*.<Class>.*"]

``tests/python/_isolation.py`` gives every such process its own home, data and temp folder, so
two units share only the machine: its processors and its ports. The modules in ``ALONE`` cannot
share those; they run one after the other, after all the others.

A unit is counted, not trusted: it fails when it runs another number of tests than discovery
found for it, and a module without any test fails too.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import unittest
from collections import Counter
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
START = Path("tests/python")
DURATIONS = "durations.json"

# Each of these modules holds an answer to a limit of about a second or less, which a busy
# machine misses, or restarts a server on the port it had before.
ALONE = frozenset(
    {
        "test_assistant_relay_engine.py",
        "test_backup_damaged_network.py",
        "test_backup_login.py",
        "test_held_world.py",
        "test_inference_sidecar_key.py",
        "test_request_limits.py",
        "test_server_guard.py",
        "test_two_processes.py",
        "test_world_process_locks.py",
    }
)
# Named like a test module, but only fixtures other modules import.
SUPPORT_SUFFIX = "_support.py"

# A module expected to take longer than this many seconds is split into one unit per class.
SPLIT_SECONDS = 30.0

# A unit still running after this many seconds hangs: it is ended and named, and the rest goes on.
UNIT_TIMEOUT = 900.0

RAN = re.compile(r"^Ran (\d+) tests? in ", re.MULTILINE)
SKIPPED = re.compile(r"skipped=(\d+)")
# A class whose setUpClass raised SkipTest: "Ran" leaves the tests of that class out.
SKIPPED_CLASS = re.compile(r"^setUpClass \(.*\.(\w+)\) \.\.\. skipped ", re.MULTILINE)


@dataclass
class Unit:
    """One process worth of tests: a module file, optionally narrowed to one class."""

    file: str
    test_class: str | None
    classes: Counter[str]  # the tests discovery found, per class
    seconds: float  # expected

    @property
    def name(self) -> str:
        stem = self.file.removesuffix(".py")
        return f"{stem}.{self.test_class}" if self.test_class else stem


@dataclass
class Result:
    unit: Unit
    seconds: float
    output: str
    ran: int
    skipped: int
    problems: list[str]


def _tests(suite: unittest.TestSuite) -> Iterator[unittest.TestCase]:
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            yield from _tests(item)
        else:
            yield item


def discover(start: Path) -> tuple[dict[str, Counter[str]], int]:
    """Every test file with the tests per class, and the number of tests the serial run finds.

    Each file is discovered on its own, the way its unit will do it, so a TestCase imported from
    another module is counted where the unit counts it. A module that fails to import, or skips
    itself at import, is one placeholder test without a class.
    """
    # `python -m unittest` puts the working directory first; `tests.python.*` is found there.
    sys.path[:0] = [os.getcwd(), str(start), str(REPO_ROOT / "src")]

    def found(pattern: str) -> list[unittest.TestCase]:
        loader = unittest.TestLoader()
        return list(_tests(loader.discover(str(start), pattern, top_level_dir=str(start))))

    modules: dict[str, Counter[str]] = {}
    for path in sorted(start.glob("test*.py")):
        tests = found(path.name)
        if tests or not path.name.endswith(SUPPORT_SUFFIX):
            modules[path.name] = Counter(
                "" if type(test).__module__.startswith("unittest.") else type(test).__name__
                for test in tests
            )
    return modules, len(found("test*.py"))


def load_durations(start: Path) -> dict[str, float]:
    path = start / DURATIONS
    return json.loads(path.read_text(encoding="utf-8"))["units"] if path.is_file() else {}


def plan(modules: dict[str, Counter[str]], durations: dict[str, float]) -> list[Unit]:
    """The units, longest first, so that short ones fill the end of the run.

    A module without a recorded time is expected to take the average time per test.
    """

    def recorded(file: str) -> float | None:
        stem = file.removesuffix(".py")
        classes = [durations.get(f"{stem}.{name}") for name in modules[file]]
        by_class = sum(seconds for seconds in classes if seconds is not None)
        return durations.get(stem) or by_class or None

    known = {file: seconds for file in modules if (seconds := recorded(file)) is not None}
    known_tests = sum(modules[file].total() for file in known)
    per_test = sum(known.values()) / known_tests if known_tests else 1.0

    units: list[Unit] = []
    for file, classes in modules.items():
        seconds = known.get(file, classes.total() * per_test)
        if seconds > SPLIT_SECONDS and len(classes) > 1 and "" not in classes and file not in ALONE:
            for name, count in classes.items():
                share = seconds * count / classes.total()
                own = durations.get(f"{file.removesuffix('.py')}.{name}", share)
                units.append(Unit(file, name, Counter({name: count}), own))
        else:
            units.append(Unit(file, None, classes, seconds))
    return sorted(units, key=lambda unit: (-unit.seconds, unit.name))


def run_unit(
    unit: Unit, start: Path, environment: dict[str, str], timeout: float = UNIT_TIMEOUT
) -> Result:
    command = [sys.executable, "-m", "unittest", "discover", "-v"]
    command += ["-s", str(start), "-t", str(start), "-p", unit.file]
    if unit.test_class:
        command += ["-k", f"*.{unit.test_class}.*"]
    began = time.monotonic()
    # A file, not a pipe: a process a test leaves behind would keep a pipe open for ever.
    with tempfile.TemporaryFile() as log:
        try:
            code = subprocess.run(
                command,
                env=environment,
                stdin=subprocess.DEVNULL,
                stdout=log,
                stderr=subprocess.STDOUT,
                check=False,
                timeout=timeout,
            ).returncode
            problems = [f"exit code {code}"] if code else []
        except subprocess.TimeoutExpired:
            problems = [f"still running after {timeout:.0f} s, ended"]
        log.seek(0)
        output = log.read().decode("utf-8", errors="replace").replace("\r\n", "\n")
    seconds = time.monotonic() - began

    summaries = list(RAN.finditer(output))
    ran = int(summaries[-1][1]) if summaries else 0
    skipped = SKIPPED.search(output, summaries[-1].end()) if summaries else None
    left_out = sum(unit.classes[name] for name in SKIPPED_CLASS.findall(output))
    if not summaries:
        problems.append("reported no 'Ran N tests' line")
    elif ran + left_out != unit.classes.total():
        problems.append(f"ran {ran} tests, {unit.classes.total()} were discovered")
    if not unit.classes:
        problems.append("holds no test")
    return Result(unit, seconds, output, ran, int(skipped[1]) if skipped else 0, problems)


def run_all(
    units: list[Unit],
    start: Path,
    environment: dict[str, str],
    workers: int,
    verbose: bool,
    timeout: float,
) -> list[Result]:
    results: list[Result] = []

    def run_group(group: list[Unit], size: int) -> None:
        with concurrent.futures.ThreadPoolExecutor(size) as pool:
            futures = [pool.submit(run_unit, unit, start, environment, timeout) for unit in group]
            for future in concurrent.futures.as_completed(futures):
                result = future.result()
                results.append(result)
                status = "FAILED" if result.problems else "ok"
                print(f"--- {result.unit.name} ({result.seconds:.1f} s, {status})", flush=True)
                if verbose or result.problems:
                    print(result.output.rstrip(), flush=True)

    run_group([unit for unit in units if unit.file not in ALONE], workers)
    run_group([unit for unit in units if unit.file in ALONE], 1)
    return results


def write_durations(start: Path, results: list[Result]) -> None:
    payload = {
        "comment": "Seconds per unit, written by tools/dev/backend-tests.py --write-durations.",
        "units": {
            result.unit.name: round(result.seconds, 2)
            for result in sorted(results, key=lambda result: result.unit.name)
        },
    }
    text = json.dumps(payload, indent=2) + "\n"
    (start / DURATIONS).write_text(text, encoding="utf-8", newline="\n")


def main() -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").split("\n\n")[0])
    parser.add_argument(
        "--workers",
        type=int,
        default=max(1, (os.cpu_count() or 2) // 2),
        help="processes at once; 0 is one per processor (default: half the processors)",
    )
    parser.add_argument(
        "--unit-timeout",
        type=float,
        default=UNIT_TIMEOUT,
        help="seconds after which a unit counts as hanging (default: %(default).0f)",
    )
    parser.add_argument("--start", type=Path, default=START, help="the folder with the tests")
    parser.add_argument(
        "-v", "--verbose", action="store_true", help="print the output of green units too"
    )
    parser.add_argument(
        "--write-durations", action="store_true", help=f"record the times in {DURATIONS}"
    )
    args = parser.parse_args()
    workers = args.workers or os.cpu_count() or 1
    if isinstance(sys.stdout, io.TextIOWrapper):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")

    began = time.monotonic()
    # Taken before discovery imports the test modules: `_isolation` redirects this process too.
    source_path = [str(REPO_ROOT / "src"), os.environ.get("PYTHONPATH", "")]
    environment = os.environ | {"PYTHONPATH": os.pathsep.join(filter(None, source_path))}
    modules, expected = discover(args.start)
    units = plan(modules, load_durations(args.start))
    results = run_all(units, args.start, environment, workers, args.verbose, args.unit_timeout)
    if args.write_durations:
        write_durations(args.start, results)

    print()
    problems = [
        f"FAILED unit {result.unit.name}: {'; '.join(result.problems)}"
        for result in sorted(results, key=lambda result: result.unit.name)
        if result.problems
    ]
    planned = sum(unit.classes.total() for unit in units)
    if planned != expected:
        problems.append(f"the units hold {planned} tests, the serial run finds {expected}")
    if not units:
        problems.append(f"no test module in {args.start}")
    for problem in problems:
        print(problem)
    print(
        f"Ran {sum(result.ran for result in results)} tests in {len(units)} units with "
        f"{workers} workers in {time.monotonic() - began:.1f} s "
        f"(skipped={sum(result.skipped for result in results)}) -- "
        f"{'FAILED' if problems else 'OK'}"
    )
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
