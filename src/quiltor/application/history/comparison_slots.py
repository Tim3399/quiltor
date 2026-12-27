"""Which comparisons with earlier versions may run (T-692).

One account runs one at a time, so no account can keep another from its own. A further one waits,
but not for ever: a waiting request holds a thread of the server. Of those of one account the
newest goes first: whoever asks again no longer waits for the answer before.
"""

from __future__ import annotations

import contextlib
import threading
from collections.abc import Generator

from quiltor.application.history.errors import HistoryComparisonBusy

# A comparison holds the files it compares in memory and renders them in Python; a chapter's
# comparison or timeline copies a version's database for each version it reads. This many at once.
COMPARISONS_AT_ONCE = 2
#: Longer than one word comparison takes at most, so one's own comparison before it is waited for.
WAIT_SECONDS = 30.0


class _Waiting:
    def __init__(self, owner: str) -> None:
        self.owner = owner


class ComparisonSlots:
    def __init__(self, limit: int = COMPARISONS_AT_ONCE, wait: float = WAIT_SECONDS) -> None:
        self._limit = limit
        self._wait = wait
        self._changed = threading.Condition()
        self._running: set[str] = set()
        self._waiting: list[_Waiting] = []
        self._served: dict[str, int] = {}  # in which order accounts had their last turn
        self._turns = 0

    @contextlib.contextmanager
    def taking(self, owner: str) -> Generator[None]:
        """Run the block in the place of `owner`; `HistoryComparisonBusy` when none came free."""
        with self._changed:
            mine = _Waiting(owner)
            self._waiting.append(mine)
            try:
                if not self._changed.wait_for(lambda: self._next() is mine, self._wait):
                    raise HistoryComparisonBusy
                self._running.add(owner)
            finally:
                self._waiting.remove(mine)
                self._changed.notify_all()
        try:
            yield
        finally:
            with self._changed:
                self._running.discard(owner)
                self._turns += 1
                self._served[owner] = self._turns
                if not self._running and not self._waiting:
                    self._served.clear()
                self._changed.notify_all()

    def _next(self) -> _Waiting | None:
        """The newest of the account that runs nothing and whose last turn is longest ago."""
        if len(self._running) >= self._limit:
            return None
        ready = (one for one in reversed(self._waiting) if one.owner not in self._running)
        return min(ready, key=lambda one: self._served.get(one.owner, 0), default=None)


__all__ = ["ComparisonSlots"]
