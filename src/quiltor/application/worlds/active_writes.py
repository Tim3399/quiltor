"""Which worlds are being written to right now.

Leaving a preview of the example world discards it, and that request can overtake a save
whose body is still on its way: the save then found no world and the change was lost (T-430).
A write announces itself before it looks its world up, and a preview is only discarded while
none is announced. Either the discard comes first and the write finds no world, or the write
comes first and the preview stays.
"""

from __future__ import annotations

import threading
from collections import Counter
from collections.abc import Generator
from contextlib import contextmanager


class ActiveWorldWrites:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._active: Counter[str] = Counter()

    @contextmanager
    def writing(self, world_id: str) -> Generator[None]:
        with self._lock:
            self._active[world_id] += 1
        try:
            yield
        finally:
            with self._lock:
                self._active[world_id] -= 1
                if not self._active[world_id]:
                    del self._active[world_id]

    @contextmanager
    def paused(self, world_id: str) -> Generator[bool]:
        """Keep new writes from starting; yields whether none is underway for this world."""
        with self._lock:
            yield world_id not in self._active


__all__ = ["ActiveWorldWrites"]
