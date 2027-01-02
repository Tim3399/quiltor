"""How often one session, and one address, may start an assistant job (T-713, D-711).

A stolen session or a runaway page costs money with every job of a paid provider; the usage
limits bound the sum, this bounds the pace. Hosted servers only.
"""

from __future__ import annotations

import math
import threading
import time
from collections import deque
from collections.abc import Callable

WINDOW_SECONDS = 60.0
JOBS_PER_SESSION = 20
#: Higher than the session's: several authors may share one address.
JOBS_PER_ADDRESS = 60


class JobRateLimiter:
    def __init__(
        self,
        *,
        per_session: int = JOBS_PER_SESSION,
        per_address: int = JOBS_PER_ADDRESS,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.per_session = per_session
        self.per_address = per_address
        self.clock = clock
        self._lock = threading.Lock()
        self._taken: dict[tuple[str, str], deque[float]] = {}
        self._swept = clock()

    def admit(self, session: str, address: str) -> int | None:
        """None and the request is counted, or the seconds until one would be accepted.

        A refused request counts for nothing, so the named time holds. An empty address
        means the server cannot tell one client from another: then only the session is
        counted.
        """
        limits = [(("session", session), self.per_session)]
        if address:
            limits.append((("address", address), self.per_address))
        with self._lock:
            now = self.clock()
            self._sweep(now)
            wait = 0.0
            for key, limit in limits:
                times = self._taken.get(key)
                if times is None:
                    continue
                while times and times[0] <= now - WINDOW_SECONDS:
                    times.popleft()
                if len(times) >= limit:
                    wait = max(wait, times[0] + WINDOW_SECONDS - now)
            if wait > 0:
                return max(1, math.ceil(wait))
            for key, _ in limits:
                self._taken.setdefault(key, deque()).append(now)
        return None

    def _sweep(self, now: float) -> None:
        """Forget who has been quiet for a whole window, so the table does not only grow."""
        if now - self._swept < WINDOW_SECONDS:
            return
        self._swept = now
        for key, times in list(self._taken.items()):
            if not times or times[-1] <= now - WINDOW_SECONDS:
                del self._taken[key]
