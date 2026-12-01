"""Copy one SQLite database over another in a single transaction of the destination (T-436).

SQLite's backup API writes the pages inside a transaction: the destination holds the old
content until the commit and the new content after it, whatever ends the process in between.
Left to itself it waits for a locked destination without end, so the wait is bounded here --
by the time without progress, never by the size of the world.
"""

from __future__ import annotations

import errno
import sqlite3
import time
from collections.abc import Callable

#: Seconds without a single page copied before the copy gives up.
STALLED_AFTER_SECONDS = 10.0
_PAGES_PER_STEP = 256
_RETRY_SECONDS = 0.05


def copy_database(
    source: sqlite3.Connection,
    destination: sqlite3.Connection,
    *,
    stalled_after: float = STALLED_AFTER_SECONDS,
    clock: Callable[[], float] = time.monotonic,
    confirm: Callable[[], None] | None = None,
) -> None:
    """Replace `destination`'s content with `source`'s, or leave it as it was.

    A destination another connection keeps writing to is OSError(EBUSY), which the API answers
    as 503 storage.locked: the caller may try again.

    `confirm` runs once, after the first step: the write lock is held from then on and nothing
    is committed yet, so what it reads of the destination cannot change any more. What it
    raises leaves the destination as it was.
    """

    best: int | None = None
    moved = clock()
    confirmed = confirm is None

    def progress(status: int, remaining: int, _total: int) -> None:
        nonlocal best, moved, confirmed
        copied = status in (sqlite3.SQLITE_OK, sqlite3.SQLITE_DONE)
        if copied and not confirmed and confirm is not None:
            confirmed = True
            confirm()
        if copied and (best is None or remaining < best):
            best, moved = remaining, clock()
        elif clock() - moved >= stalled_after:
            raise OSError(errno.EBUSY, "The world is in use.")

    # The connection's own busy timeout would be waited out inside every single step.
    destination.execute("PRAGMA busy_timeout = 100")
    # The step that copies the last page also commits, so the first one must not be the last.
    pages = int(source.execute("PRAGMA page_count").fetchone()[0])
    if confirm is not None and pages < 2:
        # A single page is no world, and its only step could not be confirmed any more.
        raise ValueError("The source holds no world.")
    step = max(1, min(_PAGES_PER_STEP, pages - 1))
    source.backup(destination, pages=step, progress=progress, sleep=_RETRY_SECONDS)


__all__ = ["STALLED_AFTER_SECONDS", "copy_database"]
