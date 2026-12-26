"""A lock that holds across Quiltor processes on one data folder (T-536, D-659).

One byte of a lock file per key, exclusive or shared. The file is never removed: the lock is
what the system holds on it, never the file's being there.
"""

from __future__ import annotations

import errno
from collections.abc import Callable
from contextlib import AbstractContextManager
from pathlib import Path
from typing import Literal, Protocol

#: "held": this process holds the key now. "unavailable": locks do not work on this folder (a
#: network share, a read-only disk); the caller goes on as it did before there was a lock.
LockState = Literal["held", "unavailable"]


class ProcessLockTimeout(OSError):
    """Another holder kept the key for longer than the caller would wait: busy (503)."""

    def __init__(self) -> None:
        super().__init__(errno.EBUSY, "held by another process")


class ProcessLocks(Protocol):
    def hold(
        self, lock_file: Path, key: int, *, timeout: float, shared: bool = False
    ) -> AbstractContextManager[LockState]:
        """Hold byte `key` (0 <= key < 2**31) of `lock_file`, made when missing.

        Waits at most `timeout` seconds (0: one try), then raises ProcessLockTimeout. Threads of
        this process take turns on their own; one thread holding a key twice is a RuntimeError.
        """
        ...

    def report_unavailable_to(self, report: ReportUnavailable) -> None:
        """Who learns, once per lock file and process, that locks do not work there."""
        ...


#: Told the errno name (never a path) when locks do not work on a lock file.
ReportUnavailable = Callable[[str], None]


__all__ = ["LockState", "ProcessLockTimeout", "ProcessLocks", "ReportUnavailable"]
