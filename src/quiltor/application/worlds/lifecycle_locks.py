"""One lifecycle lock per world (T-501, T-502).

Held while a world is looked up and while its files are removed, replaced or set aside: opening
a world may create a missing database, so a preview discarded in between came back as a real
world. One lock per world, because a removal waiting behind a long restore would otherwise hold
up the lookups of every other world too.

Order: a world's lock, then the application lock, never the other way round. No thread holds
two worlds' locks: a second one is refused at once, since two threads taking them in opposite
orders would wait on each other for good.
"""

from __future__ import annotations

import threading
from collections.abc import Generator
from contextlib import contextmanager


class _Entry:
    __slots__ = ("lock", "users")

    def __init__(self) -> None:
        self.lock = threading.RLock()
        self.users = 0  # holding or waiting


class WorldLifecycleLocks:
    def __init__(self) -> None:
        # Guards the table only, never held while waiting for a world.
        self._table = threading.Lock()
        self._entries: dict[str, _Entry] = {}
        self._held = threading.local()

    @contextmanager
    def holding(self, world_id: str) -> Generator[None]:
        """Hold this world's lock; re-entrant for the same world, refused for another one.

        The id may be anything a client sent. Its entry goes with its last user, so ids of
        worlds that never existed leave nothing behind.
        """

        held: str | None = getattr(self._held, "world_id", None)
        if held is not None and held != world_id:
            raise RuntimeError("A thread may hold the lifecycle lock of one world only.")
        with self._table:
            entry = self._entries.setdefault(world_id, _Entry())
            entry.users += 1
        try:
            with entry.lock:
                self._held.world_id = world_id
                try:
                    yield
                finally:
                    self._held.world_id = held
        finally:
            with self._table:
                entry.users -= 1
                if not entry.users:
                    del self._entries[world_id]


__all__ = ["WorldLifecycleLocks"]
