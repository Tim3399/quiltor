"""run_scenarios limits a job on the clock and names its world; no server runs."""

from __future__ import annotations

import contextlib
import importlib.util
import io
import unittest
from pathlib import Path
from unittest import mock
from urllib.parse import parse_qs, urlsplit

import _isolation  # noqa: F401

ROOT = Path(__file__).resolve().parents[2]
TOOL = ROOT / "tools" / "evaluation" / "assistant" / "run_scenarios.py"

_spec = importlib.util.spec_from_file_location("run_scenarios", TOOL)
assert _spec is not None and _spec.loader is not None
run_scenarios = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(run_scenarios)


class FakeClock:
    def __init__(self) -> None:
        self.now = 1000.0

    def monotonic(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.now += seconds


def fake_request(clock: FakeClock, poll_cost: float, done_after: float | None):
    """Each status poll costs poll_cost seconds; the job completes after done_after."""
    start = clock.now

    def request(base, path, payload=None, *, headers=None):
        if path == "/api/assistant/jobs":
            return {"job": {"id": "job-1", "status": "queued"}}
        clock.now += poll_cost
        if done_after is not None and clock.now - start >= done_after:
            return {"job": {"id": "job-1", "status": "completed", "result": {"message": "ok"}}}
        return {"job": {"id": "job-1", "status": "running"}}

    return request


class JobTimeoutTest(unittest.TestCase):
    def run_job(self, *, timeout: float, poll_cost: float, done_after: float | None):
        clock = FakeClock()
        with (
            mock.patch.object(run_scenarios.time, "monotonic", clock.monotonic),
            mock.patch.object(run_scenarios.time, "sleep", clock.sleep),
            mock.patch.object(run_scenarios, "request", fake_request(clock, poll_cost, done_after)),
        ):
            start = clock.now
            try:
                result = run_scenarios.assistant_request("http://x", "w", {}, timeout)
                return result, None, clock.now - start
            except RuntimeError as exc:
                return None, exc, clock.now - start

    def test_slow_polls_stop_at_the_clock_limit(self) -> None:
        # 2 s per poll: a count of 2400 polls would wait over an hour.
        result, error, elapsed = self.run_job(timeout=30, poll_cost=2.0, done_after=None)
        self.assertIsNone(result)
        self.assertIsNotNone(error)
        self.assertIn("did not finish within 30 seconds", str(error))
        self.assertGreaterEqual(elapsed, 30)
        self.assertLess(elapsed, 30 + 2.2)

    def test_job_finishing_just_before_the_limit_passes(self) -> None:
        result, error, elapsed = self.run_job(timeout=30, poll_cost=2.0, done_after=29.0)
        self.assertIsNone(error)
        self.assertEqual(result, {"message": "ok"})
        self.assertLess(elapsed, 30)

    def test_default_limit_is_900_seconds(self) -> None:
        self.assertEqual(run_scenarios.DEFAULT_JOB_TIMEOUT, 900.0)
        result, error, _ = self.run_job(
            timeout=run_scenarios.DEFAULT_JOB_TIMEOUT, poll_cost=1.0, done_after=890.0
        )
        self.assertIsNone(error)
        self.assertEqual(result, {"message": "ok"})


class NamedWorldTest(unittest.TestCase):
    def test_every_read_of_a_world_names_the_world(self) -> None:
        read: list[tuple[str, list[str]]] = []

        def request(base, path, payload=None, *, headers=None):
            parts = urlsplit(path)
            if payload is None:
                read.append((parts.path, parse_qs(parts.query).get("world", [])))
            return {"available": True}

        # No case is called that, so only the frame around the cases runs.
        argv = ["run_scenarios.py", "--world", "w 1", "--case", "none"]
        with (
            mock.patch.object(run_scenarios, "request", request),
            mock.patch("sys.argv", argv),
            contextlib.redirect_stdout(io.StringIO()),
            contextlib.suppress(SystemExit),
        ):
            run_scenarios.main()
        self.assertEqual(
            read,
            [
                ("/api/assistant/status", ["w 1"]),
                ("/api/state", ["w 1"]),
                ("/api/state", ["w 1"]),
            ],
        )


if __name__ == "__main__":
    unittest.main()
