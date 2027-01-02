"""The bytes of a world's history that only automatic versions hold (T-233 R6b).

The account's limit does not count them, so the number must never be higher than the truth.
`periodic-bytes` in the world's history folder holds the total the last recount found, written by
the thread that holds the history exclusively, and one "-n" line per writer that has since named
such a blob otherwise. Appending lines commutes, so writers of two processes need not agree. No
file, or one that cannot be read, counts everything.
"""

from __future__ import annotations

import re
from pathlib import Path

PERIODIC_BYTES_NAME = "periodic-bytes"
_LINES = re.compile(rb"\d{1,18}\n(?:-\d{1,18}\n)*")
_MAX_BYTES = 64 * 1024


def periodic_bytes(history: Path) -> int:
    """The bytes to leave out of the account's sum for the world whose history `history` is."""
    try:
        with (history / PERIODIC_BYTES_NAME).open("rb") as handle:
            payload = handle.read(_MAX_BYTES + 1)
    except OSError:
        return 0
    if len(payload) > _MAX_BYTES or not _LINES.fullmatch(payload):
        return 0
    return max(0, sum(int(line) for line in payload.split()))


__all__ = ["PERIODIC_BYTES_NAME", "periodic_bytes"]
