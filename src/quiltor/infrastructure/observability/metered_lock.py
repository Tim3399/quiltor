"""The application lock, with how long each route waited for it and held it (T-554).

Every route that shares data takes one lock, so a slow holder slows all of them. These two
numbers per route say which one to take out of it first.
"""

from __future__ import annotations

import threading
import time

from quiltor.application.observability import Metrics
from quiltor.infrastructure.observability.schema import current_request

WAIT_METRIC = "app_lock_wait_seconds"
HOLD_METRIC = "app_lock_hold_seconds"
#: Who holds it outside a request: the start and the assistant's worker.
BACKGROUND = "background"


class MeteredLock:
    """A `threading.Lock` for `with` blocks that reports to `metrics`."""

    def __init__(self, metrics: Metrics) -> None:
        self._metrics = metrics
        self._lock = threading.Lock()
        self._since = 0.0  # written and read by the holder only

    def acquire(self, blocking: bool = True, timeout: float = -1) -> bool:
        started = time.monotonic()
        taken = self._lock.acquire(blocking, timeout)
        if taken:
            self._since = time.monotonic()
            self._metrics.observe(WAIT_METRIC, self._since - started, route=_route())
        return taken

    def release(self) -> None:
        held = time.monotonic() - self._since
        self._lock.release()
        self._metrics.observe(HOLD_METRIC, held, route=_route())

    def locked(self) -> bool:
        return self._lock.locked()

    def __enter__(self) -> bool:
        return self.acquire()

    def __exit__(self, *_exception: object) -> None:
        self.release()


def _route() -> str:
    context = current_request.get()
    return context.route if context is not None else BACKGROUND
