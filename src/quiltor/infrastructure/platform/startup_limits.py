"""How long a start may wait, in one place: the desktop waits for a server that waits for the lock."""

from __future__ import annotations

#: Seconds a start waits for another process that is starting on the same data folder.
#: A start beside a living neighbour holds the lock for 2 s (`RELEASE_SECONDS`), so several at
#: once add up.
START_LOCK_SECONDS = 10.0

#: Seconds the desktop waits for its server to listen. The lock is taken twice, once while the
#: application is built and once while its databases are prepared.
DESKTOP_READY_SECONDS = 2 * START_LOCK_SECONDS + 15.0

__all__ = ["DESKTOP_READY_SECONDS", "START_LOCK_SECONDS"]
