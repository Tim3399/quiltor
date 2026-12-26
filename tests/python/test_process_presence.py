"""Who else runs on a data folder, and the start that is made safe by it (T-437)."""

from __future__ import annotations

import errno
import io
import os
import signal
import socket
import sqlite3
import subprocess
import tempfile
import threading
import time
import unittest
from contextlib import contextmanager, redirect_stdout
from functools import partial
from pathlib import Path
from types import SimpleNamespace
from typing import cast
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.bootstrap import web
from quiltor.bootstrap.application import build_identity
from quiltor.hosts.desktop import app as desktop_app
from quiltor.hosts.web import server
from quiltor.infrastructure.persistence import start_retry
from quiltor.infrastructure.persistence.assistant_jobs import AssistantJobStore
from quiltor.infrastructure.persistence.assistant_progress import SQLiteAssistantProgressStore
from quiltor.infrastructure.persistence.sqlite import schema
from quiltor.infrastructure.persistence.start_retry import retry_colliding_start
from quiltor.infrastructure.platform import process_presence as presence
from quiltor.infrastructure.platform.directories import AppDirectories
from quiltor.infrastructure.platform.process_presence import (
    ALONE,
    OTHERS,
    UNKNOWN,
    ProcessPresence,
    start_lock,
)
from quiltor.infrastructure.platform.startup_limits import (
    DESKTOP_READY_SECONDS,
    START_LOCK_SECONDS,
)
from tests.python.narrowing import present


class _TempTestCase(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.data = Path(temp.name) / "data"
        self.folder = self.data / presence.DIRECTORY

    def join(self) -> ProcessPresence:
        with start_lock(self.data) as held:
            joined = ProcessPresence(self.data)
            joined.join(held)
        self.addCleanup(joined.leave)
        return joined

    def process_files(self) -> list[Path]:
        return sorted(p for p in self.folder.glob("*.lock") if p.name != "start.lock")


class PresenceTests(_TempTestCase):
    def test_alone_then_others_then_alone_again(self):
        first = self.join()
        self.assertEqual(first.state, ALONE)
        second = self.join()
        self.assertEqual(second.state, OTHERS)
        first.leave()
        second.leave()
        self.assertEqual(self.process_files(), [])
        self.assertEqual(self.join().state, ALONE)

    def test_a_fresh_unlocked_file_is_a_dead_process_and_stays_until_its_jobs_are_released(self):
        self.folder.mkdir(parents=True)
        dead = self.folder / f"{'a' * 32}.lock"
        dead.touch()
        self.assertEqual(self.join().state, ALONE)
        # Removed only by release_ended, once its jobs are given back (T-453).
        self.assertTrue(dead.exists())

    def test_a_dead_file_that_cannot_be_deleted_changes_nothing(self):
        self.folder.mkdir(parents=True)
        dead = self.folder / f"{'a' * 32}.lock"
        dead.touch()
        with patch.object(Path, "unlink", side_effect=PermissionError):
            self.assertEqual(self.join().state, ALONE)

    def test_a_neighbour_whose_lock_is_freed_late_is_gone(self):
        first = self.join()
        timer = threading.Timer(0.5, first.leave)
        timer.start()
        self.addCleanup(timer.join)
        self.assertEqual(self.join().state, ALONE)

    def test_other_files_are_left_alone(self):
        self.folder.mkdir(parents=True)
        other = self.folder / "notes.txt"
        other.touch()
        self.assertEqual(self.join().state, ALONE)
        self.assertTrue(other.exists())

    def test_a_folder_that_is_no_plain_folder_is_unknown(self):
        self.data.mkdir(parents=True)
        self.folder.touch()
        self.assertEqual(self.join().state, UNKNOWN)

    def test_a_linked_folder_is_unknown_and_nothing_is_written_behind_it(self):
        self.data.mkdir(parents=True)
        target = self.data.parent / "elsewhere"
        target.mkdir()
        if os.name == "nt":
            subprocess.run(
                ["cmd", "/c", "mklink", "/J", str(self.folder), str(target)],
                check=True,
                capture_output=True,
            )
        else:
            self.folder.symlink_to(target, target_is_directory=True)
        self.assertEqual(self.join().state, UNKNOWN)
        self.assertEqual(list(target.iterdir()), [])

    def test_any_error_but_contention_is_unknown(self):
        """A file system without locks: no other process is claimed to be there."""
        no_locks = OSError(errno.ENOLCK, "no locks")
        with patch.object(presence, "_try_lock", side_effect=no_locks):
            self.assertEqual(self.join().state, UNKNOWN)
        # The start lock works, a neighbour's file cannot be judged.
        self.folder.mkdir(parents=True, exist_ok=True)
        (self.folder / f"{'a' * 32}.lock").touch()
        with patch.object(presence, "_wait_for_lock", side_effect=[True, no_locks]):
            self.assertEqual(self.join().state, UNKNOWN)

    def test_the_lock_itself_raises_what_is_no_contention(self):
        descriptor = os.open(self.data.parent / "file", os.O_RDWR | os.O_CREAT)
        os.close(descriptor)
        with self.assertRaises(OSError):
            presence._try_lock(descriptor)

    def test_a_start_lock_held_too_long_means_others_and_makes_no_file(self):
        told: list[str] = []
        with (
            start_lock(self.data) as held,
            start_lock(self.data, seconds=0.1, on_timeout=lambda: told.append("late")) as second,
        ):
            self.assertIs(held, True)
            self.assertIs(second, False)
            joined = ProcessPresence(self.data)
            joined.join(second)
            self.assertEqual(joined.state, OTHERS)
        self.assertEqual(told, ["late"])
        self.assertEqual(self.process_files(), [])
        joined.leave()

    def test_the_start_lock_is_waited_for_and_freed(self):
        freed = threading.Event()

        def hold() -> None:
            with start_lock(self.data):
                freed.set()
                time.sleep(0.3)

        holder = threading.Thread(target=hold)
        holder.start()
        freed.wait()
        with start_lock(self.data, seconds=5) as held:
            self.assertIs(held, True)
        holder.join()


class RetryTests(_TempTestCase):
    def _failing(self, times: int, error: Exception):
        calls: list[int] = []

        def build() -> str:
            calls.append(1)
            if len(calls) <= times:
                raise error
            return "built"

        return calls, build

    def test_a_collision_is_tried_again_at_most_three_times(self):
        for error in (
            sqlite3.OperationalError("database is locked"),
            RuntimeError("Database changed while migration was starting."),
        ):
            pauses: list[float] = []
            calls, build = self._failing(3, error)
            self.assertEqual(retry_colliding_start(build, sleep=pauses.append), "built")
            self.assertEqual(pauses, [0.1, 0.2, 0.3])
            calls, build = self._failing(4, error)
            with self.assertRaises(type(error)):
                retry_colliding_start(build, sleep=pauses.append)
            self.assertEqual(len(calls), 4)

    def test_another_failure_and_one_that_already_waited_are_not(self):
        calls, build = self._failing(1, sqlite3.OperationalError("disk I/O error"))
        with self.assertRaises(sqlite3.OperationalError):
            retry_colliding_start(build, sleep=lambda _s: None)
        self.assertEqual(len(calls), 1)
        calls, build = self._failing(1, sqlite3.OperationalError("database is locked"))
        with (
            patch.object(start_retry.time, "monotonic", side_effect=[0.0, 15.0]),
            self.assertRaises(sqlite3.OperationalError),
        ):
            retry_colliding_start(build, sleep=lambda _s: None)
        self.assertEqual(len(calls), 1)

    def _collides_once(self, owner, name: str):
        real = getattr(owner, name)
        calls: list[int] = []

        def build(*args):
            calls.append(1)
            if len(calls) == 1:
                raise sqlite3.OperationalError("database is locked")
            return real(*args)

        return patch.object(owner, name, build)

    def test_every_database_of_the_start_is_tried_again(self):
        with self._collides_once(AssistantJobStore, "_create"):
            AssistantJobStore(self.data / "jobs.sqlite3")
        with self._collides_once(SQLiteAssistantProgressStore, "_create"):
            SQLiteAssistantProgressStore(self.data / "progress.sqlite3")
        with self._collides_once(schema, "_initialize_once"):
            schema.initialize(self.data / "world.sqlite3")


class StartOrderTests(_TempTestCase):
    """Which step of the start happens under the start lock, before and after the port."""

    def _free(self) -> bool:
        with start_lock(self.data, seconds=0) as held:
            return held is True

    def _build(self):
        root = self.data.parent
        directories = AppDirectories(
            data=self.data,
            config=root / "c",
            cache=root / "h",
            models=root / "m",
            logs=root / "l",
            temp=root,
        )
        application = web.build_web_application(
            identity=build_identity(False), app_directories=directories
        )
        self.addCleanup(application.close)
        return application

    def test_the_build_is_locked_and_the_lock_is_free_afterwards(self):
        seen: list[tuple[str, bool]] = []

        def watched(name: str):
            real = getattr(web, name)

            def call(*args, **kwargs):
                seen.append((name, self._free()))
                return real(*args, **kwargs)

            return patch.object(web, name, call)

        with (
            watched("build_assistant_services"),
            watched("build_writing_assistance_service"),
        ):
            self._build()
        self.assertEqual(
            seen,
            [("build_assistant_services", False), ("build_writing_assistance_service", False)],
        )
        self.assertTrue(self._free())

    def test_presence_and_the_recover_rule_are_settled_under_the_lock(self):
        application = self._build()
        for state, recover in ((ALONE, True), (UNKNOWN, True), (OTHERS, False)):

            def join(joined, _held, state=state):
                self.assertFalse(self._free())
                joined.state = state

            with (
                patch.object(ProcessPresence, "join", join),
                # The sweep would run over the real system temp (F-473-2).
                patch("quiltor.bootstrap.web.start_restore_sweep"),
                application.starting(),
            ):
                self.assertFalse(self._free())
                self.assertIs(application.assistant_jobs.recover_on_start, recover)
            self.assertTrue(self._free())

    def test_the_runner_is_named_after_the_file_of_this_process(self):
        application = self._build()
        with application.starting():
            presence = present(application.presence)
            self.addCleanup(presence.leave)
            self.assertEqual(len(presence.name), 32)
            self.assertEqual(application.assistant_jobs.runner, presence.name)

    def _run(
        self, *, bind=None, start=None, close=None, signal_in: str = "", no_open: bool = True
    ) -> tuple[list[str], MagicMock, BaseException | None]:
        steps: list[str] = []
        application = MagicMock()

        def step(name: str) -> None:
            steps.append(name)
            if name == signal_in:
                signal.raise_signal(signal.SIGTERM)

        @contextmanager
        def starting():
            steps.append("locked")
            yield
            steps.append("free")

        application.starting = starting
        application.prepare.side_effect = lambda: step("prepare")
        application.assistant_jobs.prepare_store.side_effect = lambda: step("store")
        application.assistant_jobs.start.side_effect = start or (lambda: step("recover"))
        application.sweep_staging.side_effect = lambda: step("sweep")
        application.close.side_effect = close or (lambda: step("close"))
        httpd = MagicMock()
        httpd.__enter__.return_value.serve_forever.side_effect = KeyboardInterrupt
        # The real SIGTERM handler, so a test can send the signal.
        httpd.request_stop = partial(server.Server.request_stop, httpd)

        def bound(*_args):
            step("bind")
            if bind is not None:
                raise bind
            return httpd

        error: BaseException | None = None
        with patch.object(server, "Server", bound), redirect_stdout(io.StringIO()):
            try:
                server.run(
                    port=1,
                    no_open=no_open,
                    application=application,
                    on_listening=lambda: steps.append("listening"),
                )
            except BaseException as raised:
                error = raised
        return steps, httpd, error

    def test_the_order_of_a_start(self):
        steps, _, error = self._run()
        self.assertIsNone(error)
        self.assertEqual(
            steps,
            [
                "locked",
                "prepare",
                "store",
                "free",
                "bind",
                "recover",
                "sweep",
                "listening",
                "close",
            ],
        )

    def _no_signal_goes_unhandled(self) -> list[int]:
        # Below the start's handler: the default action would end the test runner.
        unhandled: list[int] = []
        previous = signal.signal(signal.SIGTERM, lambda received, _: unhandled.append(received))
        self.addCleanup(signal.signal, signal.SIGTERM, previous)
        return unhandled

    def test_a_stop_signal_ends_the_start_at_the_next_step(self):
        unhandled = self._no_signal_goes_unhandled()
        for during, done in (
            ("prepare", ["locked", "prepare", "close"]),
            ("store", ["locked", "prepare", "store", "free", "close"]),
            ("bind", ["locked", "prepare", "store", "free", "bind", "close"]),
            ("recover", ["locked", "prepare", "store", "free", "bind", "recover", "close"]),
        ):
            with self.subTest(during=during):
                steps, httpd, error = self._run(signal_in=during)
                self.assertIsNone(error)
                self.assertEqual(steps, done)
                httpd.__enter__.return_value.serve_forever.assert_not_called()
        self.assertEqual(unhandled, [], "the start held no SIGTERM")

    def test_a_stop_signal_after_the_last_step_reaches_the_server(self):
        unhandled = self._no_signal_goes_unhandled()
        steps, httpd, error = self._run(signal_in="sweep")
        self.assertIsNone(error)
        self.assertIs(httpd.stop_requested, True, "the server never learned of the signal")
        self.assertEqual(steps[-2:], ["listening", "close"])
        self.assertEqual(unhandled, [])

    def test_a_stopped_start_opens_no_browser(self):
        unhandled = self._no_signal_goes_unhandled()
        with patch.object(server.threading, "Timer") as timer:
            self._run(signal_in="store", no_open=False)
            timer.assert_not_called()
            # A signal that comes after the browser was asked for, and before it opens.
            self._run(signal_in="bind", no_open=False)
            timer.return_value.cancel.assert_called_once_with()
            # One that comes after the last step, and a stop right after the start.
            for signal_in in ("sweep", ""):
                with self.subTest(signal_in=signal_in):
                    timer.reset_mock()
                    self._run(signal_in=signal_in, no_open=False)
                    timer.return_value.cancel.assert_called_once_with()
        self.assertEqual(unhandled, [])

    def test_a_stopped_start_sweeps_no_restore_folder(self):
        unhandled = self._no_signal_goes_unhandled()
        application = self._build()
        joined = ProcessPresence.join

        def join(presence_of_this, held):
            joined(presence_of_this, held)
            signal.raise_signal(signal.SIGTERM)

        with (
            patch.object(ProcessPresence, "join", join),
            patch.object(web, "start_restore_sweep") as sweep,
            patch.object(web.WebApplication, "prepare") as prepare,
            patch.object(server, "Server") as bound,
            redirect_stdout(io.StringIO()),
        ):
            server.run(port=1, no_open=True, application=application)
        sweep.assert_not_called()
        prepare.assert_not_called()
        bound.assert_not_called()
        self.assertEqual(unhandled, [])
        self.assertTrue(self._free())

    def test_a_sigterm_while_closing_does_not_cut_the_cleanup_short(self):
        # Below the server's handler: the default action would end the test runner.
        unhandled: list[int] = []

        def before(received: int, _frame: object) -> None:
            unhandled.append(received)

        previous = signal.signal(signal.SIGTERM, before)
        self.addCleanup(signal.signal, signal.SIGTERM, previous)
        closed: list[bool] = []

        def close() -> None:
            signal.raise_signal(signal.SIGTERM)
            closed.append(True)

        _, _, error = self._run(close=close)
        self.assertEqual(unhandled, [], "the server installed no handler for SIGTERM")
        self.assertIsNone(error)
        self.assertEqual(closed, [True])
        self.assertIs(signal.getsignal(signal.SIGTERM), before)

    def test_a_ctrl_c_the_shell_ignores_stays_ignored(self):
        previous = signal.signal(signal.SIGINT, signal.SIG_IGN)
        self.addCleanup(signal.signal, signal.SIGINT, previous)
        while_closing: list[object] = []

        _, _, error = self._run(close=lambda: while_closing.append(signal.getsignal(signal.SIGINT)))
        self.assertIsNone(error)
        self.assertEqual(while_closing, [signal.SIG_IGN])

    def test_a_server_in_a_thread_leaves_sigterm_alone(self):
        before = signal.getsignal(signal.SIGTERM)
        results: list[tuple[list[str], BaseException | None]] = []

        def serve() -> None:
            steps, _, error = self._run()
            results.append((steps, error))

        thread = threading.Thread(target=serve)
        thread.start()
        thread.join(timeout=30)
        steps, error = results[0]
        self.assertIsNone(error)
        self.assertEqual(steps[-1], "close")
        self.assertIs(signal.getsignal(signal.SIGTERM), before)

    def test_a_refused_port_touches_no_job(self):
        steps, _, error = self._run(bind=OSError("taken"))
        self.assertIsInstance(error, server.PortUnavailable)
        self.assertEqual(cast(SystemExit, error).code, 1)
        self.assertEqual(steps, ["locked", "prepare", "store", "free", "bind", "close"])

    def test_a_queue_that_fails_ends_the_server_without_a_traceback(self):
        def fail() -> None:
            raise sqlite3.OperationalError("database is locked")

        steps, httpd, error = self._run(start=fail)
        self.assertIsInstance(error, SystemExit)
        self.assertNotIsInstance(error, server.PortUnavailable)
        httpd.__exit__.assert_called_once()
        self.assertNotIn("listening", steps)
        self.assertEqual(steps[-1], "close")

    def test_the_port_is_never_shared(self):
        self.assertEqual(server.Server.allow_reuse_address, os.name != "nt")
        exclusive = getattr(socket, "SO_EXCLUSIVEADDRUSE", None)
        if exclusive is not None:
            with server.Server(("127.0.0.1", 0), server.Handler, MagicMock()) as httpd:
                self.assertTrue(httpd.socket.getsockopt(socket.SOL_SOCKET, exclusive))


class DesktopStartTests(_TempTestCase):
    def test_the_desktop_waits_longer_than_both_start_locks(self):
        self.assertGreater(DESKTOP_READY_SECONDS, 2 * START_LOCK_SECONDS)

    def test_a_server_that_ended_is_not_waited_for(self):
        def run(**_kwargs):
            raise ValueError("broken")

        fake = SimpleNamespace(run=run, PortUnavailable=server.PortUnavailable)
        builds: list[int] = []
        started = time.monotonic()
        with self.assertRaises(RuntimeError) as failed:
            desktop_app._start_server(fake, lambda: builds.append(1))
        self.assertLess(time.monotonic() - started, 5)
        self.assertIsInstance(failed.exception.__cause__, ValueError)
        self.assertEqual(len(builds), 1)

    def test_a_server_that_never_listens_is_a_timeout(self):
        done = threading.Event()
        fake = SimpleNamespace(run=lambda **_kwargs: done.wait(10))
        thread = desktop_app.ServerThread(fake, None, 1)
        thread.start()
        with self.assertRaisesRegex(RuntimeError, "did not start"):
            thread.wait_until_ready(0.2)
        done.set()

    def test_a_taken_port_is_tried_three_times_with_a_new_application_each(self):
        ports: list[int | None] = []
        built: list[int] = []

        def run(**_kwargs):
            raise server.PortUnavailable(1)

        def free_port(preferred: int | None = None) -> int:
            ports.append(preferred)
            return 1

        fake = SimpleNamespace(run=run, PortUnavailable=server.PortUnavailable)
        with (
            patch.object(desktop_app, "_free_port", free_port),
            self.assertRaises(RuntimeError),
        ):
            desktop_app._start_server(fake, lambda: built.append(1))
        self.assertEqual((ports, len(built)), ([None, 0, 0], 3))


if __name__ == "__main__":
    unittest.main()
