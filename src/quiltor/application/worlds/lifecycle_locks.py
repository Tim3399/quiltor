"""One lifecycle lock per world (T-501, T-502).

Held while a world is looked up and while its files are removed, replaced or set aside: opening
a world may create a missing database, so a preview discarded in between came back as a real
world. One lock per world, because a removal waiting behind a long restore would otherwise hold
up the lookups of every other world too.

Order: a world's lock, then the application lock, never the other way round. No thread holds
two worlds' locks: a second one is refused at once, since two threads taking them in opposite
orders would wait on each other for good.

Across processes (T-536): `across` adds the world's lock on the data folder, taken after this
process's own and before the application lock. Exclusive by default, for every way that removes,
replaces or sets aside a world; `shared=True` for a lookup, which other processes may do at once.
Waiting for another process ends as busy (an OSError, EBUSY).
"""

from __future__ import annotations

import contextlib
import threading
from collections.abc import Callable, Generator
from contextlib import AbstractContextManager, contextmanager

#: The world's lock across processes: (world id, shared) -> held while the context is open.
AcrossProcesses = Callable[..., AbstractContextManager[object]]


class _Entry:
    __slots__ = ("lock", "users")

    def __init__(self) -> None:
        self.lock = threading.RLock()
        self.users = 0  # holding or waiting


class WorldLifecycleLocks:
    def __init__(self, across: AcrossProcesses | None = None) -> None:
        self._across = across
        # Guards the table only, never held while waiting for a world.
        self._table = threading.Lock()
        self._entries: dict[str, _Entry] = {}
        self._held = threading.local()

    def looking_up(self, world_id: str) -> AbstractContextManager[None]:
        """`holding`, shared across processes: for a lookup, which other processes may do at
        the same time. Within this process it is the same lock as `holding`."""

        self._held.next_shared = True
        return self.holding(world_id)

    @contextmanager
    def holding(self, world_id: str, *, shared: bool = False) -> Generator[None]:
        """Hold this world's lock; re-entrant for the same world, refused for another one.

        The id may be anything a client sent. Its entry goes with its last user, so ids of
        worlds that never existed leave nothing behind. A thread that holds it shared cannot
        hold it exclusively inside: that would wait on itself across processes.
        """

        shared = shared or getattr(self._held, "next_shared", False)
        self._held.next_shared = False
        held: str | None = getattr(self._held, "world_id", None)
        if held is not None and held != world_id:
            raise RuntimeError("A thread may hold the lifecycle lock of one world only.")
        outer_shared: bool | None = getattr(self._held, "shared", None) if held else None
        if outer_shared and not shared:
            raise RuntimeError("A shared lifecycle lock cannot become an exclusive one.")
        with self._table:
            entry = self._entries.setdefault(world_id, _Entry())
            entry.users += 1
        try:
            with entry.lock:
                if held is None and self._across is not None:
                    across = self._across(world_id, shared=shared)
                else:  # the outermost holder of this thread holds it across processes
                    across = contextlib.nullcontext()
                with across:
                    self._held.world_id, self._held.shared = (
                        world_id,
                        shared if held is None else outer_shared,
                    )
                    try:
                        yield
                    finally:
                        self._held.world_id, self._held.shared = held, outer_shared
        finally:
            with self._table:
                entry.users -= 1
                if not entry.users:
                    del self._entries[world_id]


__all__ = ["WorldLifecycleLocks"]
