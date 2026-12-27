"""Who else runs on this data folder, and one start at a time (T-437).

Two Quiltor processes on one data folder are not supported (D-335), but they happen: a desktop
app beside a server, a container that restarts while the old one still lives. What lies here
keeps the second from failing the first one's running jobs and both from tripping over each
other while they start.

Once started, the two still share every world: removing, restoring or setting one aside holds
it across processes in `lifecycle.lock` (T-536, `persistence.world_locks`), so neither changes a
world the other is removing.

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
import time
import uuid
from collections.abc import Callable, Iterator
from contextlib import contextmanager, suppress
from pathlib import Path

from quiltor import start_stop
from quiltor.infrastructure.platform.adapters.file_locks import try_lock as _try_lock
from quiltor.infrastructure.platform.adapters.file_locks import unlock as _unlock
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


def _wait_for_lock(
    descriptor: int, seconds: float, try_lock: Callable[[int], bool] = _try_lock
) -> bool:
    deadline = time.monotonic() + seconds
    while not try_lock(descriptor):
        if time.monotonic() >= deadline:
            return False
        # A server that is asked to stop while it starts waits for nobody (T-615).
        start_stop.checkpoint()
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
    except BaseException:
        if descriptor is not None:
            os.close(descriptor)
        raise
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
            if self._descriptor is not None:
                with suppress(OSError):
                    os.close(self._descriptor)
                self._descriptor = None

    def _others(self, folder: Path) -> bool:
        # Judges only: a file of an ended process stays until release_ended has given its
        # jobs back, after this process has its port (T-453).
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
        return False

    @property
    def name(self) -> str:
        """The name of this process's file, written with the jobs it claims; empty without one."""
        return self._path.stem if self._path is not None and self._descriptor is not None else ""

    def release_ended(
        self, release: Callable[[str], object], *, seconds: float | None = None
    ) -> None:
        """Hand every file whose process has ended to `release`, then remove it (T-453).

        Called once this process has its port, and now and then while it runs, then with
        `seconds=0`: a start under way is not waited for (T-464). The start lock is taken again, so no start makes
        a file meanwhile. Without it nothing is released and nothing removed: a file is the only
        proof that its jobs are an ended process's. A file whose `release` fails stays.
        """
        own = self._path
        if own is None:
            return
        wait = START_LOCK_SECONDS if seconds is None else seconds
        with start_lock(self._data, seconds=wait) as held:
            if not held:
                return
            folder = _folder(self._data)
            for path in sorted(folder.iterdir()):
                if path == own or not _PROCESS_FILE.fullmatch(path.name):
                    continue
                try:
                    if not stat.S_ISREG(path.lstat().st_mode):
                        continue
                except FileNotFoundError:
                    # A neighbour that ended orderly removes its file without the start lock
                    # (leave); gone is gone, and the start goes on (F-453-6).
                    continue
                try:
                    descriptor = os.open(path, os.O_RDWR)
                except OSError:
                    continue
                try:
                    # One look, no wait: this runs under the start lock, and waiting on every
                    # living neighbour kept other starts out past START_LOCK_SECONDS. A file
                    # that still looks held stays for the next look.
                    ended = _try_lock(descriptor)
                    if ended:
                        _unlock(descriptor)
                finally:
                    os.close(descriptor)
                if not ended:
                    continue
                try:
                    release(path.stem)
                except Exception:  # noqa: BLE001, S112 - the file stays, the next look tries again
                    continue
                with suppress(OSError):
                    path.unlink()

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
