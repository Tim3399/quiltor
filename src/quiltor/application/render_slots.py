"""How many book PDFs a hosted server renders at once (T-550).

Every render is a browser of its own, so on a shared server one export per account and a few
in all may run. There is no queue: a request that finds no place is told so at once. So that
one account exporting over and over cannot keep the place, an account that had one gives way
to one that was refused and has waited longer for its turn.
"""

from __future__ import annotations

import contextlib
import math
import threading
import time
from collections.abc import Callable, Generator

#: How long a refused account counts as waiting, and a finished render as "just had". One render
#: at most (80 s, the renderer's limit) plus the minute the refusal's text tells the author to
#: wait, so whoever follows it still has the turn (F-N2s2-1).
WAITING_SECONDS = 80.0 + 60.0


class RenderSlots:
    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._lock = threading.Lock()
        self._owners: set[str] = set()
        self._refused: dict[str, float] = {}  # when each waiting account was last refused
        self._served: dict[str, float] = {}  # when each account's last render ended

    @contextlib.contextmanager
    def taking(self, owner: str, limit: int) -> Generator[bool]:
        """Whether `owner` got a place; it is free again when the block ends, however it ends."""
        with self._lock:
            taken = self._take(owner, limit)
        try:
            yield taken
        finally:
            if taken:
                with self._lock:
                    self._owners.discard(owner)
                    self._served[owner] = self._clock()

    def _take(self, owner: str, limit: int) -> bool:
        now = self._clock()
        for times in (self._refused, self._served):
            for name in [name for name, at in times.items() if now - at >= WAITING_SECONDS]:
                del times[name]
        if owner in self._owners:
            return False
        mine = self._served.get(owner, -math.inf)
        # The waiting accounts whose last render is older than this one's go first. An account
        # that waits itself is not older than itself, so it never counts.
        ahead = sum(self._served.get(other, -math.inf) < mine for other in self._refused)
        if ahead >= limit - len(self._owners):
            self._refused[owner] = now
            return False
        self._refused.pop(owner, None)
        self._owners.add(owner)
        return True
