"""Building a database again when another process was building it at the same moment (T-437)."""

from __future__ import annotations

import sqlite3
import time
from collections.abc import Callable

#: What a start says when it meets another start on the same file.
_COLLISIONS = ("database is locked", "Database changed while migration was starting.")
RETRY_PAUSES = (0.1, 0.2, 0.3)
#: Switching a new file to WAL fails at once, without SQLite's own wait. A failure that took
#: longer has already waited for a writer; waiting three times more would only add up.
_QUICK_SECONDS = 1.0


def retry_colliding_start[T](
    build: Callable[[], T], *, sleep: Callable[[float], None] = time.sleep
) -> T:
    for pause in RETRY_PAUSES:
        started = time.monotonic()
        try:
            return build()
        except (sqlite3.OperationalError, RuntimeError) as error:
            if str(error) not in _COLLISIONS or time.monotonic() - started > _QUICK_SECONDS:
                raise
        sleep(pause)
    return build()


__all__ = ["RETRY_PAUSES", "retry_colliding_start"]
