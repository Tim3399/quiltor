"""Byte-range locks across processes, with turns between threads (T-536, D-659).

Three rules carry the whole design; each one closes a way the lock silently stopped working:

- **One descriptor per lock file, for the life of the process, never closed.** On POSIX, closing
  any descriptor of a file drops every `lockf` lock the process holds on it (F-536-1). Only the
  byte range is ever given back.
- **Threads take turns here, per (file, key).** POSIX range locks belong to the process: a second
  thread would get the byte at once and its release would free it for the first one too; Windows
  locks belong to the handle and would refuse it. So the system lock is taken by the first holder
  in the process and given back by the last (F-536-3).
- **Byte `key`, not the whole file:** two keys never stand in each other's way. `LockFileEx` with
  an offset on Windows, not `msvcrt.locking`, which locks at the shared file position (F-536-5).
"""

from __future__ import annotations

import errno
import os
import sys
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import ClassVar, Protocol

from quiltor.infrastructure.platform.ports.process_locks import (
    LockState,
    ProcessLockTimeout,
    ReportUnavailable,
)

#: The pauses between tries, as for a file another program holds (T-535); the last one repeats
#: until the timeout, which cuts the final pause short (F-536-6).
RETRY_DELAYS = (0.05, 0.1, 0.2, 0.4, 0.8)
KEY_LIMIT = 2**31

#: Failures that say locks do not work on this folder, not that somebody holds the key.
_UNAVAILABLE = frozenset(
    code
    for code in (
        errno.ENOLCK,
        errno.EROFS,
        errno.EACCES,
        errno.EPERM,
        errno.ENOSYS,
        getattr(errno, "EOPNOTSUPP", None),
        getattr(errno, "ENOTSUP", None),
    )
    if code is not None
)
#: Windows: another program has the lock file open without sharing it (sharing violation,
#: lock violation). Busy for now, not a system without locks.
_HELD_OPEN = frozenset({32, 33})


class Unavailable(Exception):
    """Locks do not work here; `errno_name` says why, without a path."""

    def __init__(self, errno_name: str) -> None:
        super().__init__(errno_name)
        self.errno_name = errno_name


class ByteRanges(Protocol):
    """What the system offers: one byte of an open file, without waiting."""

    def open(self, path: str) -> int:
        """A descriptor of the lock file, made when missing; OSError when that fails."""
        ...

    def try_lock(self, descriptor: int, key: int, *, shared: bool) -> bool:
        """True when the byte is this process's now, False when somebody else holds it.

        Raises Unavailable when locks do not work on this file, OSError for anything else.
        """
        ...

    def unlock(self, descriptor: int, key: int) -> None: ...


def errno_name(code: int | None) -> str:
    return errno.errorcode.get(code or 0, "unknown")


@dataclass
class _Turns:
    """Who in this process holds one key of one file, and how."""

    condition: threading.Condition = field(default_factory=threading.Condition)
    readers: int = 0
    writer: bool = False
    #: A thread is asking the system for the lock; nobody else may start until it knows.
    asking: bool = False
    users: int = 0


class ByteRangeLocks:
    def __init__(self, ranges: ByteRanges) -> None:
        self._ranges = ranges
        self._table = threading.Lock()
        self._descriptors: dict[str, int] = {}
        self._unavailable: set[str] = set()
        self._turns: dict[tuple[str, int], _Turns] = {}
        self._mine = threading.local()
        self._report: ReportUnavailable | None = None
        #: Bytes a release failed to give back; given back again before they are asked for (N4).
        self._stuck: set[tuple[int, int]] = set()

    def report_unavailable_to(self, report: ReportUnavailable) -> None:
        self._report = report

    @contextmanager
    def hold(
        self, lock_file: Path, key: int, *, timeout: float, shared: bool = False
    ) -> Iterator[LockState]:
        if not 0 <= key < KEY_LIMIT:
            raise ValueError("A lock key lies between 0 and 2**31.")
        path = os.path.realpath(lock_file)
        mine: set[tuple[str, int]] = self._mine.__dict__.setdefault("held", set())
        if (path, key) in mine:
            raise RuntimeError("A thread holds a process lock key once at a time.")
        deadline = time.monotonic() + max(timeout, 0.0)
        try:
            descriptor = self._descriptor(path, deadline)
        except Unavailable as unavailable:
            self._unavailable_here(path, unavailable.errno_name)
            yield "unavailable"
            return
        turns = self._enter(path, key)
        try:
            try:
                self._take(turns, descriptor, key, shared=shared, deadline=deadline)
            except Unavailable as unavailable:
                why: str | None = unavailable.errno_name
            else:
                why = None
            if why is not None:
                self._unavailable_here(path, why)
                yield "unavailable"
                return
            mine.add((path, key))
            try:
                yield "held"
            except BaseException as failure:
                # The caller's own failure stays what it was (a 409 stays a 409): a release
                # that fails as well is noted on it, never put in its place (N5).
                mine.discard((path, key))
                try:
                    self._give(turns, descriptor, key, shared=shared)
                except OSError as release:
                    failure.add_note(f"giving the process lock back failed: {release!r}")
                raise
            mine.discard((path, key))
            self._give(turns, descriptor, key, shared=shared)
        finally:
            self._leave(path, key, turns)

    # ------------------------------------------------------------------ the descriptor

    def _descriptor(self, path: str, deadline: float) -> int:
        """The one descriptor of this lock file in this process, opened on first use.

        A file another program has open without sharing it (Windows: a sharing or lock
        violation) is busy, not a system without locks: it is waited for like a held byte
        (F-536-9). Waiting happens outside the table, so other files stay reachable."""
        tries = 0
        while True:
            with self._table:
                descriptor = self._descriptors.get(path)
                if descriptor is not None:
                    return descriptor
                try:
                    descriptor = self._ranges.open(path)
                except OSError as error:
                    if getattr(error, "winerror", None) not in _HELD_OPEN:
                        if error.errno in _UNAVAILABLE:
                            raise Unavailable(errno_name(error.errno)) from error
                        raise
                else:
                    self._descriptors[path] = descriptor
                    return descriptor
            left = deadline - time.monotonic()
            if left <= 0:
                raise ProcessLockTimeout()
            time.sleep(min(RETRY_DELAYS[min(tries, len(RETRY_DELAYS) - 1)], left))
            tries += 1

    def close_for_tests(self) -> None:
        """What the end of the process does: only for a test's own table, never in Quiltor."""
        with self._table:
            for descriptor in self._descriptors.values():
                os.close(descriptor)
            self._descriptors.clear()

    def _unavailable_here(self, path: str, why: str) -> None:
        with self._table:
            first = path not in self._unavailable
            self._unavailable.add(path)
        if first and self._report is not None:
            self._report(why)

    # ------------------------------------------------------------------ turns between threads

    def _enter(self, path: str, key: int) -> _Turns:
        with self._table:
            turns = self._turns.setdefault((path, key), _Turns())
            turns.users += 1
            return turns

    def _leave(self, path: str, key: int, turns: _Turns) -> None:
        with self._table:
            turns.users -= 1
            if not turns.users:
                del self._turns[(path, key)]

    def _take(
        self, turns: _Turns, descriptor: int, key: int, *, shared: bool, deadline: float
    ) -> None:
        """Wait for this process's turn, then ask the system if nobody here holds it yet."""
        with turns.condition:
            while turns.asking or turns.writer or (not shared and turns.readers):
                left = deadline - time.monotonic()
                if left <= 0:
                    raise ProcessLockTimeout()
                turns.condition.wait(left)
            if turns.readers:  # shared, and the system lock is already shared by this process
                turns.readers += 1
                return
            turns.asking = True
        taken = False
        try:
            self._ask_the_system(descriptor, key, shared=shared, deadline=deadline)
            taken = True
        finally:
            with turns.condition:
                turns.asking = False
                if taken:
                    if shared:
                        turns.readers = 1
                    else:
                        turns.writer = True
                turns.condition.notify_all()

    def _ask_the_system(self, descriptor: int, key: int, *, shared: bool, deadline: float) -> None:
        if (descriptor, key) in self._stuck:
            self._ranges.unlock(descriptor, key)
            self._stuck.discard((descriptor, key))
        tries = 0
        while not self._ranges.try_lock(descriptor, key, shared=shared):
            left = deadline - time.monotonic()
            if left <= 0:
                raise ProcessLockTimeout()
            time.sleep(min(RETRY_DELAYS[min(tries, len(RETRY_DELAYS) - 1)], left))
            tries += 1

    def _give(self, turns: _Turns, descriptor: int, key: int, *, shared: bool) -> None:
        with turns.condition:
            if shared:
                turns.readers -= 1
                last = not turns.readers
            else:
                turns.writer = False
                last = True
            try:
                if last:
                    # A failure is raised, never swallowed: the system may still hold the byte.
                    try:
                        self._ranges.unlock(descriptor, key)
                    except OSError:
                        self._stuck.add((descriptor, key))
                        raise
            finally:
                turns.condition.notify_all()


class PosixRanges:
    """`lockf` on one byte: per process, and never the whole file (`flock` would be)."""

    def open(self, path: str) -> int:
        return os.open(path, os.O_RDWR | os.O_CREAT, 0o600)

    def try_lock(self, descriptor: int, key: int, *, shared: bool) -> bool:
        if sys.platform == "win32":
            raise NotImplementedError("POSIX locks on Windows")
        import fcntl

        mode = fcntl.LOCK_SH if shared else fcntl.LOCK_EX
        try:
            fcntl.lockf(descriptor, mode | fcntl.LOCK_NB, 1, key, os.SEEK_SET)
        except OSError as error:
            if error.errno in (errno.EACCES, errno.EAGAIN):
                return False
            if error.errno in _UNAVAILABLE:
                raise Unavailable(errno_name(error.errno)) from error
            raise
        return True

    def unlock(self, descriptor: int, key: int) -> None:
        if sys.platform == "win32":
            raise NotImplementedError("POSIX locks on Windows")
        import fcntl

        fcntl.lockf(descriptor, fcntl.LOCK_UN, 1, key, os.SEEK_SET)


class WindowsRanges:
    """`LockFileEx` at an offset: atomic, unlike `msvcrt.locking` at the file position."""

    _EXCLUSIVE = 0x2  # LOCKFILE_EXCLUSIVE_LOCK
    _IMMEDIATELY = 0x1  # LOCKFILE_FAIL_IMMEDIATELY
    _HELD = frozenset({32, 33})  # ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION
    _NOT_SUPPORTED: ClassVar[dict[int, str]] = {1: "ENOSYS", 50: "EOPNOTSUPP", 19: "EROFS"}

    def open(self, path: str) -> int:
        """Shared for deleting too: the descriptor lives as long as the process, and a folder
        that holds the lock file (a test's, an emptied data folder) can still go."""
        if sys.platform != "win32":
            raise NotImplementedError("Windows locks off Windows")
        import ctypes
        import msvcrt
        from ctypes import wintypes

        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        create = kernel.CreateFileW
        create.argtypes = (
            wintypes.LPCWSTR,
            wintypes.DWORD,
            wintypes.DWORD,
            ctypes.c_void_p,
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.HANDLE,
        )
        create.restype = wintypes.HANDLE
        generic_read_write = 0x80000000 | 0x40000000
        share_all = 0x1 | 0x2 | 0x4  # read, write, delete
        open_always, normal = 4, 0x80
        handle = create(path, generic_read_write, share_all, None, open_always, normal, None)
        if handle in (None, wintypes.HANDLE(-1).value):
            raise ctypes.WinError(ctypes.get_last_error())
        return msvcrt.open_osfhandle(handle, os.O_RDWR)

    def _call(self, descriptor: int, key: int, flags: int | None) -> int:
        """0 when done, else the system's error code; `flags` None gives the byte back."""
        if sys.platform != "win32":
            raise NotImplementedError("Windows locks off Windows")
        import ctypes
        import msvcrt
        from ctypes import wintypes

        class Overlapped(ctypes.Structure):
            _fields_ = (
                ("Internal", ctypes.c_void_p),
                ("InternalHigh", ctypes.c_void_p),
                ("Offset", wintypes.DWORD),
                ("OffsetHigh", wintypes.DWORD),
                ("hEvent", wintypes.HANDLE),
            )

        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        overlapped = Overlapped(Offset=key)
        handle = wintypes.HANDLE(msvcrt.get_osfhandle(descriptor))
        if flags is None:
            done = kernel.UnlockFileEx(handle, 0, 1, 0, ctypes.byref(overlapped))
        else:
            done = kernel.LockFileEx(handle, flags, 0, 1, 0, ctypes.byref(overlapped))
        return 0 if done else ctypes.get_last_error()

    def try_lock(self, descriptor: int, key: int, *, shared: bool) -> bool:
        flags = self._IMMEDIATELY | (0 if shared else self._EXCLUSIVE)
        failure = self._call(descriptor, key, flags)
        if not failure:
            return True
        if failure in self._HELD:
            return False
        if failure in self._NOT_SUPPORTED:
            raise Unavailable(self._NOT_SUPPORTED[failure])
        raise OSError(errno.EIO, f"LockFileEx failed ({failure})")

    def unlock(self, descriptor: int, key: int) -> None:
        failure = self._call(descriptor, key, None)
        # 158, ERROR_NOT_LOCKED: the byte is free already, which is what was asked for.
        if failure and failure != 158:
            raise OSError(errno.EIO, f"UnlockFileEx failed ({failure})")


__all__ = [
    "RETRY_DELAYS",
    "ByteRangeLocks",
    "ByteRanges",
    "PosixRanges",
    "Unavailable",
    "WindowsRanges",
]
