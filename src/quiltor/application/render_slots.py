"""How many book PDFs a hosted server renders at once (T-550).

Every render is a browser of its own, so on a shared server one export per account and a few
in all may run. There is no queue: a request that finds no place is told so at once.
"""

from __future__ import annotations

import contextlib
import threading
from collections.abc import Generator


class RenderSlots:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._owners: set[str] = set()

    @contextlib.contextmanager
    def taking(self, owner: str, limit: int) -> Generator[bool]:
        """Whether `owner` got a place; it is free again when the block ends, however it ends."""
        with self._lock:
            taken = owner not in self._owners and len(self._owners) < limit
            if taken:
                self._owners.add(owner)
        try:
            yield taken
        finally:
            if taken:
                with self._lock:
                    self._owners.discard(owner)
