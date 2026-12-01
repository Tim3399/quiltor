"""Who else runs on this data folder, and one start at a time (T-437).

Two Quiltor processes on one data folder are not supported (D-335), but they happen: a desktop
app beside a server, a container that restarts while the old one still lives. What lies here
keeps the second from failing the first one's running jobs and both from tripping over each
other while they start.

A process holds a file of its own in `.quiltor-processes` locked for as long as it lives; the
system frees the lock when it ends, however it ends. Files are made, locked and judged only
under the start lock, so there is no moment between making one and locking it: an unlocked file
belongs to a process that is gone.
"""

from __future__ import annotations

import errno
import os
import re
import stat
import sys
import time
import uuid
from collections.abc import Callable, Iterator
from contextlib import contextmanager, suppress
from pathlib import Path

from quiltor.infrastructure.platform.startup_limits import START_LOCK_SECONDS

ALONE = "alone"
OTHERS = "others"
#: The lock does not work here (a network share, a read-only folder): nothing is known, and
#: everything behaves as it did before there was a lock.
UNKNOWN = "unknown"

DIRECTORY = ".quiltor-processes"
_START_LOCK = "start.lock"
_PROCESS_FILE = re.compile(r"[0-9a-f]{32}\.lock")
#: The system may free the lock of a killed process a moment after the process is gone.
RELEASE_SECONDS = 2.0
_POLL_SECONDS = 0.02
_BUSY = frozenset({errno.EACCES, errno.EAGAIN, errno.EDEADLK})


def _try_lock(descriptor: int) -> bool:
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


def _unlock(descriptor: int) -> None:
    with suppress(OSError):
        if sys.platform == "win32":
            import msvcrt

            os.lseek(descriptor, 0, os.SEEK_SET)
            msvcrt.locking(descriptor, msvcrt.LK_UNLCK, 1)
        else:
            import fcntl

            fcntl.flock(descriptor, fcntl.LOCK_UN)


def _wait_for_lock(
    descriptor: int, seconds: float, try_lock: Callable[[int], bool] = _try_lock
) -> bool:
    deadline = time.monotonic() + seconds
    while not try_lock(descriptor):
        if time.monotonic() >= deadline:
            return False
        time.sleep(_POLL_SECONDS)
    return True


def _folder(data: Path) -> Path:
    """The lock folder, made when missing; a link or a file in its place is refused."""
    folder = data / DIRECTORY
    folder.mkdir(parents=True, exist_ok=True)
    info = folder.lstat()
    reparse = getattr(info, "st_file_attributes", 0) & getattr(
        stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0
    )
    if not stat.S_ISDIR(info.st_mode) or reparse:
        raise OSError(errno.ENOTDIR, "The process folder is not a plain folder.")
    return folder


@contextmanager
def start_lock(
    data: Path,
    *,
    seconds: float = START_LOCK_SECONDS,
    on_timeout: Callable[[], None] = lambda: None,
) -> Iterator[bool | None]:
    """One start at a time. True: held. False: another start holds it too long. None: no locks.

    It never fails a start; without the lock the retries of the databases are what is left.
    """
    descriptor: int | None = None
    held: bool | None = None
    try:
        descriptor = os.open(_folder(data) / _START_LOCK, os.O_RDWR | os.O_CREAT, 0o600)
        held = _wait_for_lock(descriptor, seconds)
    except OSError:
        held = None
    if held is False:
        on_timeout()
    try:
        yield held
    finally:
        if descriptor is not None:
            if held:
                _unlock(descriptor)
            os.close(descriptor)


class ProcessPresence:
    """This process on one data folder: `state` says who else was there when it started."""

    def __init__(self, data: Path) -> None:
        self._data = data
        self._descriptor: int | None = None
        self._path: Path | None = None
        self.state = UNKNOWN

    def join(self, held: bool | None) -> None:
        """Announce this process and look for others. Call it under `start_lock`, with its value."""
        if held is False:
            # Whoever holds the start lock lives. No file is made outside the lock: a neighbour
            # could take it for a dead process's (T-437 review).
            self.state = OTHERS
            return
        if held is None:
            self.state = UNKNOWN
            return
        try:
            folder = _folder(self._data)
            self._path = folder / f"{uuid.uuid4().hex}.lock"
            self._descriptor = os.open(self._path, os.O_RDWR | os.O_CREAT | os.O_EXCL, 0o600)
            if not _try_lock(self._descriptor):
                raise OSError(errno.ENOLCK, "The lock of a fresh file was refused.")
            self.state = OTHERS if self._others(folder) else ALONE
        except OSError:
            self.state = UNKNOWN

    def _others(self, folder: Path) -> bool:
        for path in sorted(folder.iterdir()):
            if path == self._path or not _PROCESS_FILE.fullmatch(path.name):
                continue
            if not stat.S_ISREG(path.lstat().st_mode):
                continue
            descriptor = os.open(path, os.O_RDWR)
            try:
                gone = _wait_for_lock(descriptor, RELEASE_SECONDS)
                if gone:
                    _unlock(descriptor)
            finally:
                os.close(descriptor)
            if not gone:
                return True
            with suppress(OSError):
                path.unlink()
        return False

    def leave(self) -> None:
        """Free the lock and remove the file; the system would free it anyway."""
        if self._descriptor is not None:
            _unlock(self._descriptor)
            os.close(self._descriptor)
            self._descriptor = None
        if self._path is not None:
            with suppress(OSError):
                self._path.unlink()
            self._path = None


__all__ = ["ALONE", "OTHERS", "UNKNOWN", "ProcessPresence", "start_lock"]
