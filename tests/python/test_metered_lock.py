"""The application lock reports wait and hold time per route (T-554)."""

from __future__ import annotations

import threading
import unittest

import _isolation  # noqa: F401

from quiltor.infrastructure.observability.metered_lock import MeteredLock
from quiltor.infrastructure.observability.schema import RequestContext, request_scope


class Recorded:
    def __init__(self) -> None:
        self.observed: list[tuple[str, float, str]] = []

    def increment(self, name: str, value: int = 1, **labels: str) -> None:
        pass

    def observe(self, name: str, value: float, **labels: str) -> None:
        self.observed.append((name, value, labels["route"]))

    def snapshot(self) -> dict[str, object]:
        return {}


class MeteredLockTests(unittest.TestCase):
    def test_wait_and_hold_are_reported_under_the_route_of_the_request(self) -> None:
        metrics = Recorded()
        lock = MeteredLock(metrics)
        held, release = threading.Event(), threading.Event()

        def holder() -> None:
            with lock:
                held.set()
                release.wait(timeout=10)

        first = threading.Thread(target=holder)
        first.start()
        self.assertTrue(held.wait(timeout=10))
        threading.Timer(0.2, release.set).start()
        with request_scope(RequestContext("r" * 16, "GET", "/api/worlds")), lock:
            self.assertTrue(lock.locked())
        first.join(timeout=10)

        waits = {route: value for name, value, route in metrics.observed if "wait" in name}
        holds = {route: value for name, value, route in metrics.observed if "hold" in name}
        self.assertGreater(waits["/api/worlds"], 0.1)
        self.assertGreater(holds["background"], 0.1)
        self.assertEqual(set(holds), {"background", "/api/worlds"})
        self.assertFalse(lock.locked())
