"""The lock across processes (T-536, D-659), with real second processes.

The helper process holds or tries one key of the lock file and says what it got on one line.
"""

from __future__ import annotations

import errno
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from typing import Any
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.infrastructure.platform import system
from quiltor.infrastructure.platform.adapters import process_locks as adapter
from quiltor.infrastructure.platform.ports import ProcessLockTimeout

ROOT = Path(__file__).resolve().parents[2]

HELPER = """
import sys
from pathlib import Path
from quiltor.infrastructure.platform import system
from quiltor.infrastructure.platform.ports import ProcessLockTimeout
path, key, timeout, shared = Path(sys.argv[1]), int(sys.argv[2]), float(sys.argv[3]), sys.argv[4] == "1"
try:
    with system.process_locks().hold(path, key, timeout=timeout, shared=shared) as state:
        print(state, flush=True)
        sys.stdin.readline()
except ProcessLockTimeout:
    print("busy", flush=True)
"""

X, Y = 100, 200


class Helper:
    """A second Quiltor process that holds `key` until told to let go (or is killed)."""

    def __init__(self, lock_file: Path, key: int, *, timeout: float = 0, shared: bool = False):
        env = {**os.environ, "PYTHONPATH": os.pathsep.join([str(ROOT / "src"), str(ROOT)])}
        self.process = subprocess.Popen(
            [sys.executable, "-c", HELPER, str(lock_file), str(key), str(timeout), "01"[shared]],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
            env=env,
        )
        assert self.process.stdout is not None
        self.answer = self.process.stdout.readline().strip()

    def release(self) -> None:
        self.process.communicate("\n", timeout=10)

    def kill(self) -> None:
        if self.process.poll() is None:
            self.process.kill()
        self.process.communicate(timeout=10)


def other_process_gets(lock_file: Path, key: int, *, shared: bool = False) -> str:
    helper = Helper(lock_file, key, shared=shared)
    helper.release()
    return helper.answer


class ProcessLockTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.file = Path(self.temp.name) / "lifecycle.lock"
        # A table of its own, as a fresh process has: the platform's is shared by all tests.
        self.locks = adapter.ByteRangeLocks(system.process_locks()._ranges)
        self.addCleanup(self.locks.close_for_tests)  # before the folder goes (Windows)

    def _helper(self, key: int, **options: Any) -> Helper:
        helper = Helper(self.file, key, **options)
        self.addCleanup(helper.kill)
        return helper

    def test_the_platform_offers_one_lock_table_per_process(self) -> None:
        self.assertIs(system.process_locks(), system.process_locks())

    def test_a_key_another_process_holds_is_busy_until_it_lets_go(self) -> None:
        helper = self._helper(X)
        self.assertEqual(helper.answer, "held")
        started = time.monotonic()
        with self.assertRaises(ProcessLockTimeout) as raised:
            with self.locks.hold(self.file, X, timeout=0.3):
                pass
        self.assertEqual(raised.exception.errno, errno.EBUSY)
        self.assertGreaterEqual(time.monotonic() - started, 0.25)
        threading.Timer(0.3, helper.release).start()
        with self.locks.hold(self.file, X, timeout=5) as state:
            self.assertEqual(state, "held")
            self.assertEqual(other_process_gets(self.file, X), "busy")
        self.assertEqual(other_process_gets(self.file, X), "held")

    def test_a_longer_timeout_waits_for_as_long_as_it_says(self) -> None:
        """F-536-6: the pauses go on at the last one until the timeout, not 1.55 s in all."""
        helper = self._helper(X)
        self.assertEqual(helper.answer, "held")
        started = time.monotonic()
        with self.assertRaises(ProcessLockTimeout):
            with self.locks.hold(self.file, X, timeout=1):
                pass
        self.assertAlmostEqual(time.monotonic() - started, 1, delta=0.35)
        threading.Timer(3, helper.release).start()
        started = time.monotonic()
        with self.locks.hold(self.file, X, timeout=10) as state:
            self.assertEqual(state, "held")
        self.assertGreater(time.monotonic() - started, 2.5)

    def test_a_failed_release_is_reported_and_the_next_thread_still_gets_its_turn(self) -> None:
        """F-536-7: the waiting thread is woken even when giving the byte back fails."""
        real = self.locks._ranges.unlock
        failures: list[int] = []

        def unlock_then_fail(descriptor: int, key: int) -> None:
            real(descriptor, key)
            if not failures:
                failures.append(key)
                raise OSError(errno.EIO, "unlock failed")

        holds, waited = threading.Event(), []

        def second() -> None:
            holds.wait(5)
            started = time.monotonic()
            with self.locks.hold(self.file, X, timeout=8):
                waited.append(time.monotonic() - started)

        thread = threading.Thread(target=second)
        thread.start()
        with patch.object(self.locks._ranges, "unlock", unlock_then_fail):
            with self.assertRaises(OSError) as raised:
                with self.locks.hold(self.file, X, timeout=0):
                    holds.set()
                    time.sleep(0.2)
            thread.join(10)
        self.assertEqual(raised.exception.errno, errno.EIO)
        self.assertEqual(len(waited), 1)
        self.assertLess(waited[0], 2)

    def test_the_callers_own_failure_survives_a_failed_release(self) -> None:
        """N5: a conflict inside stays a conflict, not the release's OSError (409, not 500)."""

        def fail(descriptor: int, key: int) -> None:
            raise OSError(errno.EIO, "unlock failed")

        with patch.object(self.locks._ranges, "unlock", fail):
            with self.assertRaises(LookupError) as raised:
                with self.locks.hold(self.file, X, timeout=0):
                    raise LookupError("the caller's own")
        self.assertEqual(str(raised.exception), "the caller's own")
        self.assertIn("giving the process lock back failed", "".join(raised.exception.__notes__))

    def test_a_byte_a_release_left_held_is_given_back_before_it_is_asked_for(self) -> None:
        """N4: Windows would refuse the handle its own byte; the next holder frees it first."""
        calls: list[str] = []
        real_lock, real_unlock = self.locks._ranges.try_lock, self.locks._ranges.unlock

        def try_lock(descriptor: int, key: int, *, shared: bool) -> bool:
            calls.append("lock")
            return real_lock(descriptor, key, shared=shared)

        def unlock(descriptor: int, key: int) -> None:
            calls.append("unlock")
            if calls.count("unlock") == 1:
                raise OSError(errno.EIO, "unlock failed")
            real_unlock(descriptor, key)

        with (
            patch.object(self.locks._ranges, "try_lock", try_lock),
            patch.object(self.locks._ranges, "unlock", unlock),
        ):
            with self.assertRaises(OSError):
                with self.locks.hold(self.file, X, timeout=0):
                    pass
            with self.locks.hold(self.file, X, timeout=0) as state:
                self.assertEqual(state, "held")
        self.assertEqual(calls, ["lock", "unlock", "unlock", "lock", "unlock"])

    def test_no_timeout_means_one_try(self) -> None:
        helper = self._helper(X)
        self.assertEqual(helper.answer, "held")
        tries: list[int] = []
        real = self.locks._ranges.try_lock

        def counted(*args: Any, **options: Any) -> bool:
            tries.append(1)
            return real(*args, **options)

        with patch.object(self.locks._ranges, "try_lock", counted):
            with self.assertRaises(ProcessLockTimeout):
                with self.locks.hold(self.file, X, timeout=0):
                    pass
        self.assertEqual(len(tries), 1)

    def test_a_process_that_dies_holding_a_key_frees_it(self) -> None:
        helper = self._helper(X)
        self.assertEqual(helper.answer, "held")
        helper.kill()
        with self.locks.hold(self.file, X, timeout=2) as state:
            self.assertEqual(state, "held")
        self.assertTrue(self.file.exists(), "the lock file is never removed")

    def test_two_keys_never_stand_in_each_others_way(self) -> None:
        helper = self._helper(X)
        self.assertEqual(helper.answer, "held")
        with self.locks.hold(self.file, Y, timeout=0) as state:
            self.assertEqual(state, "held")

    def test_shared_holders_share_and_an_exclusive_one_waits_for_them(self) -> None:
        helper = self._helper(X, shared=True)
        self.assertEqual(helper.answer, "held")
        with self.locks.hold(self.file, X, timeout=0, shared=True) as state:
            self.assertEqual(state, "held")
        with self.assertRaises(ProcessLockTimeout):
            with self.locks.hold(self.file, X, timeout=0.2):
                pass
        with self.locks.hold(self.file, X, timeout=0, shared=True):
            self.assertEqual(other_process_gets(self.file, X), "busy")
            self.assertEqual(other_process_gets(self.file, X, shared=True), "held")

    def test_giving_back_one_key_keeps_the_other_held(self) -> None:
        """F-536-1: on POSIX, closing any descriptor of the file drops every lock on it."""
        holding_x = threading.Event()
        done = threading.Event()

        def hold_x() -> None:
            with self.locks.hold(self.file, X, timeout=0):
                holding_x.set()
                done.wait(10)

        thread = threading.Thread(target=hold_x)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(done.set)
        self.assertTrue(holding_x.wait(5))
        with self.locks.hold(self.file, Y, timeout=0):
            pass
        self.assertEqual(other_process_gets(self.file, X), "busy")

    def test_a_second_thread_waits_and_the_key_stays_held_until_the_last_lets_go(self) -> None:
        """F-536-3: the system lock belongs to the process; threads take turns here."""
        first_holds, first_goes, second_holds, second_goes = (threading.Event() for _ in range(4))
        answers: list[str] = []

        def first() -> None:
            with self.locks.hold(self.file, X, timeout=0):
                first_holds.set()
                first_goes.wait(10)

        def second() -> None:
            first_holds.wait(10)
            with self.locks.hold(self.file, X, timeout=5):
                second_holds.set()
                second_goes.wait(10)

        threads = [threading.Thread(target=first), threading.Thread(target=second)]
        for thread in threads:
            thread.start()
        self.assertTrue(first_holds.wait(5))
        time.sleep(0.1)
        self.assertFalse(second_holds.is_set(), "the second thread waits for the first")
        first_goes.set()
        self.assertTrue(second_holds.wait(5))
        answers.append(other_process_gets(self.file, X))
        second_goes.set()
        for thread in threads:
            thread.join(10)
        answers.append(other_process_gets(self.file, X))
        self.assertEqual(answers, ["busy", "held"])

    def test_a_thread_holding_a_key_twice_is_a_mistake_not_a_hang(self) -> None:
        with self.locks.hold(self.file, X, timeout=0):
            with self.assertRaises(RuntimeError):
                with self.locks.hold(self.file, X, timeout=0):
                    pass

    def test_a_key_outside_the_range_is_refused(self) -> None:
        for key in (-1, 2**31):
            with self.subTest(key), self.assertRaises(ValueError):
                with self.locks.hold(self.file, key, timeout=0):
                    pass

    def test_a_lock_file_that_cannot_be_made_runs_without_a_lock_and_says_so_once(self) -> None:
        reported: list[str] = []
        self.locks.report_unavailable_to(reported.append)
        refused = OSError(errno.EROFS, "read-only file system")
        with patch.object(self.locks._ranges, "open", side_effect=refused):
            for _ in range(2):
                with self.locks.hold(self.file, X, timeout=0) as state:
                    self.assertEqual(state, "unavailable")
        self.assertEqual(reported, ["EROFS"])

    def test_a_system_without_locks_runs_without_a_lock_and_says_so_once(self) -> None:
        reported: list[str] = []
        self.locks.report_unavailable_to(reported.append)

        def no_locks(*args: Any, **options: Any) -> bool:
            raise adapter.Unavailable("ENOLCK")

        with patch.object(self.locks._ranges, "try_lock", no_locks):
            for key in (X, Y):
                with self.locks.hold(self.file, key, timeout=1) as state:
                    self.assertEqual(state, "unavailable")
        self.assertEqual(reported, ["ENOLCK"])
        with self.locks.hold(self.file, X, timeout=0) as state:
            self.assertEqual(state, "held", "a failed try leaves no turn taken")

    def test_any_other_failure_is_not_taken_for_a_missing_lock(self) -> None:
        with patch.object(self.locks._ranges, "open", side_effect=OSError(errno.ENOSPC, "full")):
            with self.assertRaises(OSError) as raised:
                with self.locks.hold(self.file, X, timeout=0):
                    pass
        self.assertEqual(raised.exception.errno, errno.ENOSPC)

    @unittest.skipUnless(
        system.os_name() == "windows", "a file held open without sharing is Windows"
    )
    def test_a_lock_file_another_program_keeps_open_is_busy_not_missing(self) -> None:
        # F-536-9: a real handle without sharing (a virus scanner, a backup tool).
        import ctypes
        from ctypes import wintypes

        library: Any = vars(ctypes)["WinDLL"]  # absent from the types of the other platforms
        kernel = library("kernel32", use_last_error=True)
        kernel.CreateFileW.restype = wintypes.HANDLE
        kernel.CreateFileW.argtypes = (
            wintypes.LPCWSTR,
            wintypes.DWORD,
            wintypes.DWORD,
            ctypes.c_void_p,
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.HANDLE,
        )
        handle = kernel.CreateFileW(str(self.file), 0x80000000, 0, None, 4, 0x80, None)
        self.assertNotEqual(handle, wintypes.HANDLE(-1).value)
        closed = threading.Event()

        def close() -> None:
            if not closed.is_set():
                closed.set()
                kernel.CloseHandle(handle)

        self.addCleanup(close)
        reported: list[str] = []
        self.locks.report_unavailable_to(reported.append)
        started = time.monotonic()
        with self.assertRaises(ProcessLockTimeout):
            with self.locks.hold(self.file, X, timeout=0.3):
                pass
        self.assertGreaterEqual(time.monotonic() - started, 0.3, "it waited")
        threading.Timer(0.3, close).start()
        with self.locks.hold(self.file, X, timeout=5) as state:
            self.assertEqual(state, "held")
        self.assertEqual(reported, [], "a busy file is not a system without locks")

    def test_a_refused_lock_file_is_still_a_system_without_locks(self) -> None:
        refused = OSError(errno.EACCES, "denied")
        with patch.object(self.locks._ranges, "open", side_effect=refused):
            with self.locks.hold(self.file, X, timeout=5) as state:
                self.assertEqual(state, "unavailable")


if __name__ == "__main__":
    unittest.main()
