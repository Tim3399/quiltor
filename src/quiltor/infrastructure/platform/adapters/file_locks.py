"""An exclusive lock on an open file that the system frees when the process ends (T-437)."""

from __future__ import annotations

import errno
import os
import sys
from contextlib import suppress

_BUSY = frozenset({errno.EACCES, errno.EAGAIN, errno.EDEADLK})


def try_lock(descriptor: int) -> bool:
    """True when the lock is ours now, False when somebody holds it.

    Any other failure is raised: it says nothing about another process.
    """
    try:
        if sys.platform == "win32":
            import msvcrt

            os.lseek(descriptor, 0, os.SEEK_SET)
            msvcrt.locking(descriptor, msvcrt.LK_NBLCK, 1)
        else:
            import fcntl

            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError as error:
        if error.errno in _BUSY:
            return False
        raise
    return True


def unlock(descriptor: int) -> None:
    with suppress(OSError):
        if sys.platform == "win32":
            import msvcrt

            os.lseek(descriptor, 0, os.SEEK_SET)
            msvcrt.locking(descriptor, msvcrt.LK_UNLCK, 1)
        else:
            import fcntl

            fcntl.flock(descriptor, fcntl.LOCK_UN)


__all__ = ["try_lock", "unlock"]
