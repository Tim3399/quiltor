"""A world's lock across Quiltor processes on one data folder (T-536, N8).

One byte per world in `<data>/lifecycle.lock`, through the platform's process locks (D-659).
Exclusive for what removes, replaces, sets aside or puts back a world's files; shared for what
only looks it up, opens or saves it. Without it, a permanent removal in one process and a
restore from the trash in another both answered 200 and the world was gone (S2).

The thread that already holds a world's lock (through the lifecycle lock) is not asked again:
the process lock is not re-entrant, and what it does then is covered by what it holds.
"""

from __future__ import annotations

import hashlib
import threading
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager, suppress
from pathlib import Path

from quiltor.infrastructure.persistence.sqlite.world_state import world_held
from quiltor.infrastructure.platform.ports import LockState, ProcessLocks, ProcessLockTimeout

LOCK_FILE_NAME = "lifecycle.lock"
#: Who moves a world's files back into place right now (the list, an opening), per world.
MOVES_FILE_NAME = "lifecycle-moves.lock"
#: How long a lifecycle step waits for another process: as long as for a held file (T-535).
WAIT_SECONDS = 1.55


def world_key(world_id: str) -> int:
    """A stable byte for a world: the same in every process and every version (not `hash`)."""

    digest = hashlib.blake2b(world_id.encode("utf-8"), digest_size=4).digest()
    return int.from_bytes(digest, "big") & 0x7FFFFFFF


class WorldFileLocks:
    def __init__(self, data: Path, locks: ProcessLocks, wait: float = WAIT_SECONDS) -> None:
        self._data = data
        self._locks = locks
        self._wait = wait
        self._mine = threading.local()

    @property
    def lock_file(self) -> Path:
        return self._data / LOCK_FILE_NAME

    def _held_here(self, world_id: str) -> str | None:
        """ "exclusive" or "shared" when this thread holds the world's lock, else None."""
        return getattr(self._mine, "held", {}).get(world_id)

    @contextmanager
    def hold(
        self, world_id: str, *, shared: bool, wait: float | None = None
    ) -> Iterator[LockState]:
        """The world's lock; ProcessLockTimeout (503) when another process keeps it longer."""

        with suppress(OSError):  # a folder that cannot be made: the lock says "unavailable"
            self._data.mkdir(parents=True, exist_ok=True)
        held: dict[str, str] = self._mine.__dict__.setdefault("held", {})
        with self._locks.hold(
            self.lock_file,
            world_key(world_id),
            timeout=self._wait if wait is None else wait,
            shared=shared,
        ) as state:
            held[world_id] = "shared" if shared else "exclusive"
            try:
                yield state
            finally:
                del held[world_id]

    @contextmanager
    def moving(self, world_id: str) -> Iterator[bool]:
        """Whether this thread may move the world's files now; never waits (under app.lock).

        Moving needs two things: nobody removes or replaces the world (its lock, at least
        shared) and nobody else moves its files at the same time (the world's byte in a second
        lock file, exclusive). False when either is taken: nothing moves, the world stays as it is.
        """

        mine = self._held_here(world_id)
        if mine == "exclusive":
            yield True
            return
        with ExitStack() as stack:
            allowed = (mine == "shared" or self._try(stack, world_id, shared=True)) and (
                self._try_moves(stack, world_id)
            )
            yield allowed

    @contextmanager
    def reading(self, world_id: str, *, wait: float = 0) -> Iterator[None]:
        """Open a world (which may write it: a migration); busy (EBUSY) while it is changed.

        `wait` 0 for a caller under app.lock, which must never wait for another process."""

        if self._held_here(world_id) is not None:
            yield
            return
        with ExitStack() as stack:
            if not self._try(stack, world_id, shared=True, wait=wait):
                raise world_held()
            yield

    def _try_moves(self, stack: ExitStack, world_id: str) -> bool:
        with suppress(OSError):
            self._data.mkdir(parents=True, exist_ok=True)
        try:
            stack.enter_context(
                self._locks.hold(self._data / MOVES_FILE_NAME, world_key(world_id), timeout=0)
            )
        except ProcessLockTimeout:
            return False
        return True

    def _try(self, stack: ExitStack, world_id: str, *, shared: bool, wait: float = 0) -> bool:
        try:
            stack.enter_context(self.hold(world_id, shared=shared, wait=wait))
        except ProcessLockTimeout:
            return False
        return True


__all__ = ["LOCK_FILE_NAME", "MOVES_FILE_NAME", "WAIT_SECONDS", "WorldFileLocks", "world_key"]
