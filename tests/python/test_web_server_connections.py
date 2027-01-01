"""What the web server does when many connections arrive at once.

Both tests here came out of a CI run in which four tests failed against a port that was
open: the server kept running and logging while the caller got "connection refused". The
cause was not in the server but in the number it gives the operating system for its
queue -- and it was found later than it needed to be, because the log was full of
tracebacks from browsers that had simply walked away.
"""

import http.client
import io
import json
import os
import random
import re
import signal
import socket
import socketserver
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from typing import ClassVar, cast
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor import start_stop
from quiltor.bootstrap import WebApplication, build_identity, build_web_application
from quiltor.bootstrap.application import AssistantServices
from quiltor.hosts.cli import main as cli
from quiltor.hosts.web import server, stop_signals
from quiltor.infrastructure.observability import StdlibStructuredLogger
from quiltor.infrastructure.platform.ports import AppDirectories
from quiltor.modules.identity import service as identity
from tests.python.request_timeout import REQUEST_TIMEOUT

ROOT = Path(__file__).resolve().parents[2]
# A web server that takes a free port itself and reports it once it listens. It installs
# the handler for Ctrl+C: a test run started as a background job hands down an ignored SIGINT.
SERVE = """
import signal
from quiltor.hosts.web import server

listen = server.Server.server_activate


def listen_and_report(httpd):
    listen(httpd)
    print(f"test-port {httpd.server_address[1]}", flush=True)


server.Server.server_activate = listen_and_report
signal.signal(signal.SIGINT, signal.default_int_handler)
server.run(port=0, no_open=True)
"""
INTERRUPTED_RUNS = 20
# From the stop signal to the exit. `docker stop` kills after 10 s; a stop with a running
# job was measured at 0.58 s and at up to 1.89 s under load. Half the grace period leaves
# room for a loaded machine and still turns red well before Docker would kill (F-451s3-1).
STOP_SECONDS = 5
STOP_SIGNALS = (signal.SIGINT, signal.SIGTERM)
# A test run started as a background job hands down an ignored SIGINT.
SIGNAL_DEFAULTS = """
import signal
signal.signal(signal.SIGINT, signal.default_int_handler)
"""
# The review's probe: the signal arrives in Thread.start() of the first request, after the
# handler thread has already finished.
SIGTERM_IN_THREAD_START = (
    """
import signal, threading
start = threading.Thread.start
def interrupted(thread):
    start(thread)
    if "process_request_thread" in thread.name:
        thread.join(10)
        threading.Thread.start = start
        print("SIGTERM in Thread.start", flush=True)
        signal.raise_signal(signal.SIGTERM)
        print("Thread.start went on", flush=True)
threading.Thread.start = interrupted
"""
    + SERVE
)

# Construction-only tests pass no application; the server never routes a request.
_NO_APPLICATION = cast(WebApplication, None)


class ProbeHandler(server.Handler):
    handled: ClassVar[list["ProbeHandler"]] = []
    state_before_head: ClassVar[list[tuple[list, object, int]]] = []

    def _respond(self, code: int = 200, body: bytes = b"ok") -> None:
        self.send_response(code)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def end_headers(self) -> None:
        redirect = getattr(self, identity.REDIRECT_ATTR, None)
        if redirect is not None:
            self.send_header("X-Probe-Redirect", redirect)
        super().end_headers()

    def do_GET(self) -> None:
        self.handled.append(self)
        if self.path == "/prime-state":
            self._pending_cookies.append(("Set-Cookie", "request-state=leaked"))
            setattr(self, identity.REDIRECT_ATTR, "/leaked")
        self._respond()

    def do_HEAD(self) -> None:
        self.handled.append(self)
        self.state_before_head.append(
            (
                list(self._pending_cookies),
                getattr(self, identity.REDIRECT_ATTR, None),
                self._response_status,
            )
        )
        self._respond()

    def do_POST(self) -> None:
        # Deliberately reject without reading the body. The connection policy must
        # prevent those bytes from being parsed as another request.
        self.handled.append(self)
        if self.path == "/header-blocks":
            self.send_response_only(103)
            self.send_header("Connection", "keep-alive")
            self.close_connection = True
            self.end_headers()
        self._respond(403, b"rejected")


def _address(httpd: server.Server) -> tuple[str, int]:
    """The IPv4 (host, port) these tests bind; socketserver types it more widely."""
    return cast(tuple[str, int], httpd.server_address)


class ServerConnectionTests(unittest.TestCase):
    def setUp(self):
        ProbeHandler.handled = []
        ProbeHandler.state_before_head = []

    def start_probe_server(self):
        application = SimpleNamespace(public_assets=Path.cwd())
        httpd = server.Server(("127.0.0.1", 0), ProbeHandler, cast(WebApplication, application))
        thread = threading.Thread(
            target=httpd.serve_forever,
            kwargs={"poll_interval": 0.01},
            daemon=True,
        )
        thread.start()

        def stop():
            httpd.shutdown()
            httpd.server_close()
            thread.join(timeout=2)

        self.addCleanup(stop)
        return httpd

    def build_application(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        directories = AppDirectories(
            data=root,
            config=root / "config",
            cache=root / "cache",
            models=root / "models",
            logs=root / "logs",
            temp=root / "temp",
        )
        assistant_services = AssistantServices(MagicMock(), MagicMock())
        environment = patch.dict(
            os.environ, {"QUILTOR_HOST": "127.0.0.1", "QUILTOR_PUBLIC_URL": ""}
        )
        environment.start()
        self.addCleanup(environment.stop)
        with patch(
            "quiltor.bootstrap.web.build_assistant_services",
            return_value=assistant_services,
        ):
            application = build_web_application(
                identity=build_identity(False),
                app_directories=directories,
            )
        application.prepare()
        self.addCleanup(application.close)
        public_assets = root / "public"
        public_assets.mkdir()
        application.public_assets = public_assets
        return application

    def test_real_static_and_api_gets_reuse_one_accepted_connection(self):
        application = self.build_application()
        (application.public_assets / "asset.js").write_text("real asset", encoding="utf-8")
        httpd = server.Server(("127.0.0.1", 0), server.Handler, application)
        accepted_clients = []
        original_get_request = httpd.get_request

        def record_accepted_client():
            request, address = original_get_request()
            accepted_clients.append(address)
            return request, address

        httpd.get_request = record_accepted_client
        thread = threading.Thread(
            target=httpd.serve_forever,
            kwargs={"poll_interval": 0.01},
            daemon=True,
        )
        thread.start()

        def stop():
            httpd.shutdown()
            httpd.server_close()
            thread.join(timeout=2)

        self.addCleanup(stop)
        connection = http.client.HTTPConnection(*_address(httpd), timeout=REQUEST_TIMEOUT)
        self.addCleanup(connection.close)

        connection.request("GET", "/asset.js")
        static_response = connection.getresponse()
        self.assertEqual(static_response.read(), b"real asset")
        client_port = connection.sock.getsockname()[1]

        connection.request("GET", "/api/version")
        api_response = connection.getresponse()
        api_body = json.loads(api_response.read())

        self.assertEqual(static_response.version, 11)
        self.assertEqual(api_response.version, 11)
        self.assertTrue(api_body["ok"])
        self.assertEqual(len(accepted_clients), 1)
        self.assertEqual(accepted_clients[0][1], client_port)

    def test_bodyless_http11_gets_reuse_one_connection_for_static_and_api(self):
        httpd = self.start_probe_server()
        connection = http.client.HTTPConnection(*_address(httpd), timeout=REQUEST_TIMEOUT)
        self.addCleanup(connection.close)

        connection.request("GET", "/asset.js")
        first = connection.getresponse()
        self.assertEqual(first.read(), b"ok")
        first_socket = connection.sock

        connection.request("GET", "/api/version")
        second = connection.getresponse()
        self.assertEqual(second.read(), b"ok")

        self.assertEqual(first.version, 11)
        self.assertEqual(second.version, 11)
        self.assertIs(connection.sock, first_socket)
        self.assertEqual(len(ProbeHandler.handled), 2)
        self.assertIs(ProbeHandler.handled[0], ProbeHandler.handled[1])

    def test_ambiguous_or_non_read_requests_explicitly_close(self):
        cases = (
            ("GET", {"Connection": "close"}),
            ("GET", {"Content-Length": "0"}),
            ("GET", {"Transfer-Encoding": "chunked"}),
            ("GET", {"Expect": "100-continue"}),
            ("GET", {"Connection": "Upgrade", "Upgrade": "websocket"}),
            ("HEAD", {}),
            ("POST", {"Content-Length": "0"}),
        )

        for method, headers in cases:
            with self.subTest(method=method, headers=headers):
                httpd = self.start_probe_server()
                connection = http.client.HTTPConnection(*_address(httpd), timeout=REQUEST_TIMEOUT)
                connection.request(method, "/probe", headers=headers)
                response = connection.getresponse()
                response.read()
                self.assertEqual(response.status, 200 if method != "POST" else 403)
                self.assertEqual(response.getheader("Connection"), "close")
                self.assertTrue(response.will_close)
                connection.close()

    def test_http10_get_explicitly_closes(self):
        httpd = self.start_probe_server()
        with socket.create_connection(_address(httpd), timeout=REQUEST_TIMEOUT) as client:
            client.sendall(b"GET /probe HTTP/1.0\r\nHost: localhost\r\n\r\n")
            response = self._read_to_close(client)

        self.assertIn(b"HTTP/1.1 200 OK", response)
        self.assertIn(b"Connection: close", response)

    def test_expect_continue_only_advertises_close_on_the_final_response(self):
        httpd = self.start_probe_server()
        with socket.create_connection(_address(httpd), timeout=REQUEST_TIMEOUT) as client:
            client.sendall(
                b"POST /reject HTTP/1.1\r\n"
                b"Host: localhost\r\n"
                b"Content-Length: 0\r\n"
                b"Expect: 100-continue\r\n"
                b"Connection: close\r\n\r\n"
            )
            response = self._read_to_close(client)

        interim, final = response.split(b"HTTP/1.1 403 Forbidden", 1)
        self.assertEqual(interim, b"HTTP/1.1 100 Continue\r\n\r\n")
        self.assertIn(b"Connection: close\r\n", final)

    def test_connection_header_tracking_is_scoped_to_one_header_block(self):
        httpd = self.start_probe_server()
        with socket.create_connection(_address(httpd), timeout=REQUEST_TIMEOUT) as client:
            client.sendall(
                b"POST /header-blocks HTTP/1.1\r\n"
                b"Host: localhost\r\n"
                b"Content-Length: 0\r\n"
                b"Connection: close\r\n\r\n"
            )
            response = self._read_to_close(client)

        informational, final = response.split(b"HTTP/1.1 403 Forbidden", 1)
        self.assertIn(b"HTTP/1.1 103 Early Hints", informational)
        self.assertIn(b"Connection: keep-alive\r\n", informational)
        self.assertIn(b"Connection: close\r\n", final)

    def test_rejected_post_does_not_parse_unread_body_as_a_second_request(self):
        httpd = self.start_probe_server()
        with socket.create_connection(_address(httpd), timeout=REQUEST_TIMEOUT) as client:
            client.sendall(
                b"POST /reject HTTP/1.1\r\n"
                b"Host: localhost\r\n"
                b"Content-Length: 4\r\n\r\n"
                b"GET /must-not-run HTTP/1.1\r\nHost: localhost\r\n\r\n"
            )
            response = self._read_to_close(client)

        self.assertIn(b"HTTP/1.1 403 Forbidden", response)
        self.assertEqual(len(ProbeHandler.handled), 1)
        self.assertEqual(ProbeHandler.handled[0].command, "POST")

    def test_request_state_is_reset_before_head_and_malformed_requests(self):
        httpd = self.start_probe_server()
        connection = http.client.HTTPConnection(*_address(httpd), timeout=REQUEST_TIMEOUT)
        self.addCleanup(connection.close)
        connection.request("GET", "/prime-state")
        first = connection.getresponse()
        first.read()
        self.assertEqual(first.getheader("Set-Cookie"), "request-state=leaked")
        self.assertEqual(first.getheader("X-Probe-Redirect"), "/leaked")

        connection.request("HEAD", "/probe")
        head = connection.getresponse()
        head.read()
        self.assertIsNone(head.getheader("Set-Cookie"))
        self.assertIsNone(head.getheader("X-Probe-Redirect"))
        self.assertEqual(ProbeHandler.state_before_head, [([], None, 0)])

        with socket.create_connection(_address(httpd), timeout=REQUEST_TIMEOUT) as client:
            client.sendall(
                b"GET /prime-state HTTP/1.1\r\nHost: localhost\r\n\r\n"
                b"GET /bad HTTP/1.1\r\nHost: localhost\r\nX-Long: " + (b"x" * 65537) + b"\r\n\r\n"
            )
            response = self._read_to_close(client)

        self.assertEqual(response.count(b"Set-Cookie: request-state=leaked"), 1)
        self.assertEqual(response.count(b"X-Probe-Redirect: /leaked"), 1)
        self.assertIn(b"HTTP/1.1 431 Line too long", response)

    def test_idle_connection_expires(self):
        with patch.object(server, "REQUEST_HEADER_TIMEOUT_SECONDS", 0.05):
            httpd = self.start_probe_server()
            for partial_request in (b"", b"GET / HTTP/1.1\r\nHost:"):
                with self.subTest(partial_request=partial_request):
                    with socket.create_connection(_address(httpd), timeout=2) as client:
                        if partial_request:
                            client.sendall(partial_request)
                        client.settimeout(1)
                        self.assertEqual(client.recv(1), b"")

            connection = http.client.HTTPConnection(*_address(httpd), timeout=REQUEST_TIMEOUT)
            self.addCleanup(connection.close)
            connection.request("GET", "/probe")
            response = connection.getresponse()
            self.assertEqual(response.read(), b"ok")
            kept_alive_socket = connection.sock
            kept_alive_socket.settimeout(1)
            self.assertEqual(kept_alive_socket.recv(1), b"")

    def test_connection_backlog_exceeds_the_socketserver_default(self):
        """What is checked is the number that really reaches ``listen()``.

        Not the class attribute: ``server_activate`` passes it on, and only what arrives
        there tells the operating system how many may wait.
        """

        passed_backlogs: list[int | None] = []
        original_listen = socket.socket.listen

        def listen_spy(self, backlog=None):
            passed_backlogs.append(backlog)
            return original_listen(self) if backlog is None else original_listen(self, backlog)

        with patch.object(socket.socket, "listen", listen_spy):
            httpd = server.Server(("127.0.0.1", 0), server.Handler, _NO_APPLICATION)
            httpd.server_close()

        self.assertEqual(len(passed_backlogs), 1)
        backlog = passed_backlogs[0]
        assert backlog is not None
        # Five is socketserver's default and the reason Windows refused.
        self.assertGreater(backlog, socketserver.TCPServer.request_queue_size)
        self.assertGreaterEqual(backlog, 128)

    def test_a_disconnected_browser_does_not_produce_a_traceback(self):
        httpd = server.Server(("127.0.0.1", 0), server.Handler, _NO_APPLICATION)
        self.addCleanup(httpd.server_close)

        for error in (
            BrokenPipeError("disconnected"),
            ConnectionAbortedError("disconnected"),
            ConnectionResetError("disconnected"),
        ):
            with self.subTest(error=type(error).__name__):
                self.assertEqual(self._error_log(httpd, error), "")

    def test_an_unexpected_error_remains_visible(self):
        httpd = server.Server(("127.0.0.1", 0), server.Handler, _NO_APPLICATION)
        self.addCleanup(httpd.server_close)

        self.assertIn("ValueError", self._error_log(httpd, ValueError("broken")))

    @staticmethod
    def _error_log(httpd: server.Server, error: Exception) -> str:
        buffer = io.StringIO()
        # handle_error writes through the application's structured logger; point it at
        # the same buffer stderr goes to, so "nothing written" covers both.
        httpd.application = cast(
            WebApplication,
            SimpleNamespace(
                observability=SimpleNamespace(
                    logger=StdlibStructuredLogger("quiltor.test.connections", buffer)
                )
            ),
        )
        previous, sys.stderr = sys.stderr, buffer
        try:
            raise error
        except Exception:
            # No request object: handle_error only reads the exception being handled.
            httpd.handle_error(cast(socket.socket, None), ("127.0.0.1", 0))
        finally:
            sys.stderr = previous
        return buffer.getvalue()

    @staticmethod
    def _read_to_close(client: socket.socket) -> bytes:
        # Shorter than the server's own limit for an idle connection: one that is kept open by
        # mistake would end there too, and look closed.
        client.settimeout(server.REQUEST_HEADER_TIMEOUT_SECONDS - 5)
        chunks = []
        while chunk := client.recv(65536):
            chunks.append(chunk)
        return b"".join(chunks)


class InterruptedAcceptTests(unittest.TestCase):
    """Ctrl+C that lands while the accepting thread starts a handler thread (T-602)."""

    def interrupted_accept(self, started, raised: BaseException) -> tuple[server.Server, int]:
        """Accept one request whose thread start ends in `raised`; `started` runs the start."""
        application = SimpleNamespace(public_assets=Path.cwd())
        httpd = server.Server(("127.0.0.1", 0), ProbeHandler, cast(WebApplication, application))
        self.addCleanup(httpd.server_close)
        # One slot is in use elsewhere: a second release would not raise, it would free it.
        self.assertTrue(httpd._thread_slots.acquire(blocking=False))
        before = httpd._thread_slots._value  # type: ignore[attr-defined]
        request, client = socket.socketpair()
        self.addCleanup(request.close)
        client.close()
        start = threading.Thread.start

        def interrupted(thread: threading.Thread) -> None:
            started(start, thread)
            raise raised

        with patch.object(threading.Thread, "start", interrupted):
            with self.assertRaises(KeyboardInterrupt):
                httpd.process_request(request, ("127.0.0.1", 1))
        return httpd, before

    @staticmethod
    def finished(start, thread: threading.Thread) -> None:
        start(thread)
        thread.join(timeout=10)

    def assert_slots(self, httpd: server.Server, expected: int) -> None:
        self.assertEqual(httpd._thread_slots._value, expected)  # type: ignore[attr-defined]

    def test_an_interrupt_after_the_handler_thread_finished_releases_the_slot_once(self):
        self.assert_slots(*self.interrupted_accept(self.finished, KeyboardInterrupt()))

    def test_an_interrupt_before_the_handler_thread_started_releases_the_slot(self):
        self.assert_slots(*self.interrupted_accept(lambda *_: None, KeyboardInterrupt()))

    def test_an_interrupt_that_became_a_lock_error_still_ends_the_server(self):
        error = RuntimeError("release unlocked lock")
        error.__context__ = KeyboardInterrupt()
        self.assert_slots(*self.interrupted_accept(self.finished, error))

    def test_a_thread_that_cannot_be_started_is_logged_and_the_server_serves_on(self):
        log = io.StringIO()
        application = SimpleNamespace(
            public_assets=Path.cwd(),
            observability=SimpleNamespace(
                logger=StdlibStructuredLogger("quiltor.test.connections", log)
            ),
        )
        httpd = server.Server(("127.0.0.1", 0), ProbeHandler, cast(WebApplication, application))
        self.addCleanup(httpd.server_close)
        httpd.timeout = 10
        before = httpd._thread_slots._value  # type: ignore[attr-defined]

        def out_of_threads(thread: threading.Thread) -> None:
            raise RuntimeError("can't start new thread")

        with socket.create_connection(_address(httpd), timeout=REQUEST_TIMEOUT):
            with patch.object(threading.Thread, "start", out_of_threads):
                try:
                    httpd.handle_request()
                except KeyboardInterrupt:
                    self.fail("an ordinary start failure ends the server")
        self.assertIn("http.unhandled", log.getvalue())
        self.assertIn("RuntimeError", log.getvalue())
        self.assert_slots(httpd, before)

        connection = http.client.HTTPConnection(*_address(httpd), timeout=REQUEST_TIMEOUT)
        self.addCleanup(connection.close)
        connection.request("GET", "/probe")
        httpd.handle_request()
        self.assertEqual(connection.getresponse().read(), b"ok")

    @unittest.skipIf(os.name == "nt", "Windows has no SIGINT for another process")
    def test_ctrl_c_ends_a_server_that_is_busy_accepting_requests(self):
        self.stop_busy_servers(signal.SIGINT)

    @unittest.skipIf(os.name == "nt", "Windows has no SIGTERM to send: terminate() is a hard end")
    def test_sigterm_ends_a_server_that_is_busy_accepting_requests(self):
        self.stop_busy_servers(signal.SIGTERM)

    @unittest.skipIf(os.name == "nt", "Windows has no SIGTERM to send: terminate() is a hard end")
    def test_sigterm_during_the_start_of_a_handler_thread_ends_the_server(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        process, log, port = self.start_server(Path(temporary.name), SIGTERM_IN_THREAD_START)
        try:
            # The first request brings the signal, so the stop takes no longer than from here.
            asked = time.monotonic()
            deadline = asked + 60
            while process.poll() is None and time.monotonic() < deadline:
                try:
                    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
                    try:
                        connection.request("GET", "/api/version")
                        connection.getresponse().read()
                    finally:
                        connection.close()
                    break
                except (OSError, http.client.HTTPException):
                    time.sleep(0.05)
            self.assert_stopped_orderly(Path(temporary.name), process, log, asked)
            # The handler raised nothing into the start it arrived in.
            self.assertIn("Thread.start went on", log.read_text(errors="replace"))
        finally:
            process.kill()
            process.wait(timeout=20)

    def stop_busy_servers(self, stop_signal: signal.Signals) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        for run in range(INTERRUPTED_RUNS):
            with self.subTest(run=run):
                self.stop_a_busy_server(Path(temporary.name), stop_signal)

    def reported_port(self, process: subprocess.Popen, log: Path) -> int:
        """The port this server listens on, as it says so itself."""
        deadline = time.monotonic() + 60
        while True:
            ended = process.poll() is not None
            text = log.read_text(errors="replace")
            if found := re.search(r"test-port (\d+)\n", text):
                return int(found[1])
            if ended or time.monotonic() > deadline:
                self.fail("The server never listened:\n" + text[-4000:])
            time.sleep(0.01)

    def start_server(self, root: Path, code: str) -> tuple[subprocess.Popen[bytes], Path, int]:
        environment = {
            **os.environ,
            "QUILTOR_HOME": str(root),
            "QUILTOR_HOST": "127.0.0.1",
            "PYTHONPATH": str(ROOT / "src"),
            "PYTHONUNBUFFERED": "1",
        }
        log = root / "server.log"
        with log.open("wb") as output:
            process = subprocess.Popen(
                [sys.executable, "-c", code],
                cwd=ROOT,
                env=environment,
                stdout=output,
                stderr=subprocess.STDOUT,
            )
        # Cleaned up even when the server never says that it listens.
        self.addCleanup(process.wait, 20)
        self.addCleanup(process.kill)
        return process, log, self.reported_port(process, log)

    def assert_stopped_orderly(
        self, root: Path, process: subprocess.Popen[bytes], log: Path, signalled: float
    ) -> None:
        try:
            code = process.wait(timeout=20)
        except subprocess.TimeoutExpired:
            self.fail("The stop signal was swallowed:\n" + log.read_text(errors="replace")[-4000:])
        seconds = time.monotonic() - signalled
        text = log.read_text(errors="replace")
        self.assertEqual(code, 0, text[-4000:])
        self.assertLess(seconds, STOP_SECONDS, "the stop is too slow for `docker stop`")
        self.assertIn("Stopped. Your work is stored in data/", text)
        presence = root / "data" / ".quiltor-processes"
        self.assertEqual([p.name for p in presence.iterdir() if p.name != "start.lock"], [])

    def ask_and_free_the_port(self, port: int) -> int:
        """Ask the server once over a new connection; says which local port that took.

        The side that closes first keeps its port for a while (TIME_WAIT). macOS gives no port
        to a second connection meanwhile and has 16384 of them, so clients that ask without a
        pause used them all up, and the tests after them could not connect (T-647). A close
        that resets the connection frees the port at once.
        """
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
        try:
            connection.connect()
            linger = struct.pack("hh" if os.name == "nt" else "ii", 1, 0)
            connection.sock.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, linger)
            local_port = connection.sock.getsockname()[1]
            connection.request("GET", "/api/version")
            connection.getresponse().read()
            return local_port
        finally:
            connection.close()

    def stop_a_busy_server(self, root: Path, stop_signal: signal.Signals) -> None:
        process, log, port = self.start_server(root, SERVE)
        stop = threading.Event()
        answered = threading.Semaphore(0)

        def busy_client() -> None:
            while not stop.is_set():
                try:
                    self.ask_and_free_the_port(port)
                    answered.release()
                except (OSError, http.client.HTTPException):
                    time.sleep(0.01)

        clients = [threading.Thread(target=busy_client, daemon=True) for _ in range(2)]
        try:
            for client in clients:
                client.start()
            self.assertTrue(answered.acquire(timeout=60), log.read_text(errors="replace"))
            time.sleep(random.uniform(0.05, 0.25))
            signalled = time.monotonic()
            process.send_signal(stop_signal)
            self.assert_stopped_orderly(root, process, log, signalled)
        finally:
            stop.set()
            process.kill()
            process.wait(timeout=20)
            for client in clients:
                client.join(timeout=10)

    def test_a_busy_client_leaves_no_port_taken(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        _process, _log, port = self.start_server(Path(temporary.name), SERVE)
        # Another program may take the freed port first; a port in TIME_WAIT is refused every time.
        refused: list[OSError] = []
        while len(refused) < 5:
            local_port = self.ask_and_free_the_port(port)
            with socket.socket() as probe:  # without SO_REUSEADDR, which TIME_WAIT would pass
                try:
                    probe.bind(("127.0.0.1", local_port))
                except OSError as error:
                    refused.append(error)
                    continue
            return
        self.fail(f"every port stayed taken: {refused[-1]}")

    def test_a_stop_signal_before_any_opcode_of_an_accept_ends_the_server(self):
        """The handler raises nothing, wherever it arrives, and the loop ends itself."""
        for number in STOP_SIGNALS:
            with self.subTest(signal=number.name), self.traced_server(number) as httpd:
                opcode = 0
                while self.accept_with_signal(
                    httpd, number, lambda _frame, seen, at=opcode: seen == at
                ):
                    opcode += 1
                self.assertGreater(opcode, 100, "the accept path was not traced")

    def test_a_stop_signal_in_a_weak_reference_callback_ends_the_server(self):
        """Python drops an exception raised in the callback that forgets a finished thread
        (F-602s1-1)."""

        def in_the_callback(frame, _seen) -> bool:
            code = frame.f_code
            return code.co_name == "_remove" and code.co_filename.endswith("_weakrefset.py")

        for number in STOP_SIGNALS:
            with self.subTest(signal=number.name), self.traced_server(number) as httpd:
                self.assertTrue(
                    self.accept_with_signal(httpd, number, in_the_callback, let_it_raise=True),
                    "the callback was not reached",
                )

    @contextmanager
    def traced_server(self, number: signal.Signals) -> Iterator[server.Server]:
        """A server that handles `number`, whose handler threads end as they start."""
        application = SimpleNamespace(public_assets=Path.cwd())
        httpd = server.Server(("127.0.0.1", 0), ProbeHandler, cast(WebApplication, application))
        self.addCleanup(httpd.server_close)
        start = threading.Thread.start

        def start_and_finish(thread: threading.Thread) -> None:
            start(thread)
            thread.join(timeout=10)

        # Below the server's handler. Whatever the calling shell left: Python's own for
        # SIGINT; for SIGTERM a guard, since the default action would end the test runner.
        self.unhandled: list[int] = []
        below = (
            signal.default_int_handler
            if number == signal.SIGINT
            else lambda received, _frame: self.unhandled.append(received)
        )
        previous = signal.signal(number, below)
        try:
            with (
                patch.object(threading.Thread, "start", start_and_finish),
                server._stop_on_signals(httpd),
            ):
                yield httpd
        finally:
            signal.signal(number, previous)

    def accept_with_signal(
        self, httpd: server.Server, number: int, here, *, let_it_raise: bool = False
    ) -> bool:
        """Accept one request and raise `number` before the first opcode `here` chooses.

        Says whether there was such an opcode.
        """
        client = socket.create_connection(_address(httpd), timeout=REQUEST_TIMEOUT)
        self.addCleanup(client.close)
        client.sendall(b"GET / HTTP/1.0\r\n\r\n")
        seen = 0
        raised = False
        handler_raised = False

        def trace(frame, event, _argument):
            nonlocal seen, raised, handler_raised
            frame.f_trace_opcodes = True
            if event == "opcode" and not raised:
                if here(frame, seen):
                    raised = True
                    try:
                        signal.raise_signal(number)
                    except KeyboardInterrupt:
                        handler_raised = True
                        # Let into a lock region, it can leave the lock taken for good.
                        if let_it_raise:
                            raise
                seen += 1
            return trace

        httpd.stop_requested = False
        ended = False
        try:
            # CPython 3.12 sends opcode events only if a frame asked for them already.
            sys._getframe().f_trace_opcodes = True
            sys.settrace(trace)
            try:
                httpd._handle_request_noblock()  # pyright: ignore[reportAttributeAccessIssue]
            finally:
                sys.settrace(None)
            httpd.service_actions()
        except KeyboardInterrupt:
            ended = True
        client.close()
        self.assertEqual(self.unhandled, [], "the server installed no handler for the signal")
        if not let_it_raise:
            self.assertFalse(handler_raised, f"the handler raised before opcode {seen - 1}")
        self.assertEqual(ended, raised, f"the signal before opcode {seen - 1} was lost")
        return raised


ENTRY = str(ROOT / "apps" / "web" / "server.py")
# The entry script as Docker starts it, with a stop signal while it imports the application.
SIGNAL_DURING_THE_IMPORTS = f"""
import runpy, signal, sys


class Signal:
    def find_spec(self, name, path, target=None):
        if name == "MODULE":
            sys.meta_path.remove(self)
            print("signal in the imports", flush=True)
            signal.raise_signal(signal.SIGNAL)


sys.meta_path.insert(0, Signal())
sys.argv = [{ENTRY!r}, "0", "--no-open"]
runpy.run_path({ENTRY!r}, run_name="__main__")
"""


def signal_at_the_import_of(module: str, number: signal.Signals) -> str:
    script = SIGNAL_DURING_THE_IMPORTS.replace("MODULE", module)
    return script.replace("SIGNAL)", number.name + ")")


# A migration that takes its time, under both ways into the server.
SLOW_PREPARE = """
import time
from quiltor.bootstrap.web import WebApplication

prepare = WebApplication.prepare


def slow(application):
    print("preparing", flush=True)
    time.sleep(SECONDS)
    prepare(application)
    print("prepared", flush=True)


WebApplication.prepare = slow
"""
SLOW_ENTRY = (
    SLOW_PREPARE
    + f"""
import runpy, sys
sys.argv = [{ENTRY!r}, "0", "--no-open"]
runpy.run_path({ENTRY!r}, run_name="__main__")
"""
)
SLOW_RUN = (
    SLOW_PREPARE
    + """
from quiltor.hosts.web import server

server.run(port=0, no_open=True)
"""
)
WAYS = (("entry script", SLOW_ENTRY), ("run", SLOW_RUN))
# The product's own start, up to the wait inside SQLite for a writer on the job queue.
QUEUE_ENTRY = f"""
import runpy, sys
from quiltor.modules.assistant.jobs import AssistantJobRunner

prepare_store = AssistantJobRunner.prepare_store


def reported(jobs):
    print("opening the queue", flush=True)
    prepare_store(jobs)


AssistantJobRunner.prepare_store = reported
sys.argv = [{ENTRY!r}, "0", "--no-open"]
runpy.run_path({ENTRY!r}, run_name="__main__")
"""
# Another process that writes to the job queue until its input is closed.
HOLD_QUEUE = """
import sqlite3, sys
from pathlib import Path

path = Path(sys.argv[1])
path.parent.mkdir(parents=True, exist_ok=True)
connection = sqlite3.connect(path, isolation_level=None)
connection.execute("PRAGMA journal_mode = WAL")
connection.execute("BEGIN IMMEDIATE")
print("held", flush=True)
sys.stdin.read()
connection.execute("ROLLBACK")
"""
# A cleanup that takes its time, and the moment in which the server serves.
SLOW_CLOSE = """
import time
from quiltor.bootstrap.web import WebApplication
from quiltor.hosts.web import server

close = WebApplication.close
serve_forever = server.Server.serve_forever


def slow_close(application):
    print("closing", flush=True)
    time.sleep(1)
    close(application)
    print("closed", flush=True)


def serve(httpd):
    print("serving", flush=True)
    serve_forever(httpd)


WebApplication.close = slow_close
server.Server.serve_forever = serve
"""
# Says that the start lock was refused: the start waits for it from here on.
REPORT_LOCK_WAIT = f"""
import runpy, sys
from quiltor.infrastructure.platform.adapters import file_locks

try_lock = file_locks.try_lock


def reported(descriptor):
    held = try_lock(descriptor)
    if not held:
        print("waiting for the start lock", flush=True)
    return held


file_locks.try_lock = reported
sys.argv = [{ENTRY!r}, "0", "--no-open"]
runpy.run_path({ENTRY!r}, run_name="__main__")
"""
HEARD = "A second signal ends it at once."
# Python makes its socket pair out of two TCP sockets where the system has none: Windows.
WINDOWS_SOCKET_PAIR = """
import _socket
del _socket.socketpair
import socket
for end in socket.socketpair():
    assert end.family == socket.AF_INET
    end.close()
"""
# A stop signal when the handlers are in place and the thread is not yet.
SIGNAL_BEFORE_THE_THREAD = """
import signal, socket

pair = socket.socketpair


def signalled(*arguments):
    socket.socketpair = pair
    signal.raise_signal(signal.SIGTERM)
    return pair(*arguments)


socket.socketpair = signalled
"""
# Two ways in which the thread that reads the signals cannot be started.
NO_WATCH = {
    "OSError": """
import socket


def refused(*_arguments):
    raise OSError("no socket pair")


socket.socketpair = refused
""",
    "ValueError": """
import signal

set_wakeup_fd = signal.set_wakeup_fd


def refused(descriptor, **options):
    if descriptor != -1:
        raise ValueError("no wakeup descriptor")
    return set_wakeup_fd(descriptor, **options)


signal.set_wakeup_fd = refused
""",
}
# Another process that is starting on the same data folder, and does not get done.
HOLD_START_LOCK = """
import sys, time
from pathlib import Path
from quiltor.infrastructure.platform.process_presence import start_lock

with start_lock(Path(sys.argv[1])) as held:
    print(held, flush=True)
    time.sleep(120)
"""


# Windows: CTRL_C_EVENT cannot be sent to one process group, only to every process on the
# console, the test run included (GenerateConsoleCtrlEvent). CTRL_BREAK_EVENT can, and arrives
# as SIGBREAK, which the server does not take.
@unittest.skipIf(os.name == "nt", "Windows has no stop signal a test can send to the server alone")
class EarlyStopSignalTests(unittest.TestCase):
    """A stop signal while the server is still starting (T-615)."""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.log = self.root / "server.log"
        self.environment = {
            **os.environ,
            "QUILTOR_HOME": str(self.root),
            "QUILTOR_HOST": "127.0.0.1",
            "PYTHONPATH": str(ROOT / "src"),
            "PYTHONUNBUFFERED": "1",
        }

    def start(self, arguments: list[str]) -> subprocess.Popen[bytes]:
        with self.log.open("wb") as output:
            process = subprocess.Popen(
                [sys.executable, *arguments],
                cwd=ROOT,
                env=self.environment,
                stdout=output,
                stderr=subprocess.STDOUT,
            )
        self.addCleanup(process.wait, 20)
        self.addCleanup(process.kill)
        return process

    def text(self) -> str:
        return self.log.read_text(errors="replace")

    def wait_for(self, words: str, process: subprocess.Popen[bytes]) -> None:
        deadline = time.monotonic() + 60
        while words not in self.text():
            self.assertIsNone(process.poll(), self.text())
            self.assertLess(time.monotonic(), deadline, self.text())
            time.sleep(0.01)

    def exit_code(self, process: subprocess.Popen[bytes]) -> int:
        try:
            return process.wait(timeout=20)
        except subprocess.TimeoutExpired:
            self.fail("The stop signal was swallowed:\n" + self.text())

    def assert_stopped(self, process: subprocess.Popen[bytes]) -> str:
        code = self.exit_code(process)
        text = self.text()
        self.assertEqual(code, 0, text[-4000:])
        self.assertIn("Stopped. Your work is stored in data/", text)
        return text

    def test_a_stop_signal_during_the_imports_of_the_entry_script_ends_orderly(self):
        for number in STOP_SIGNALS:
            with self.subTest(signal=number.name):
                script = signal_at_the_import_of("quiltor.bootstrap.web", number)
                text = self.assert_stopped(self.start(["-c", SIGNAL_DEFAULTS + script]))
                self.assertIn("signal in the imports", text)
                # The start ended before the application was built.
                self.assertEqual(sorted(path.name for path in self.root.iterdir()), ["server.log"])

    def test_a_stop_signal_at_an_import_of_the_thread_is_held(self):
        for module in ("socket", "ctypes"):
            for number in STOP_SIGNALS:
                with self.subTest(module=module, signal=number.name):
                    script = signal_at_the_import_of(module, number)
                    text = self.assert_stopped(self.start(["-c", SIGNAL_DEFAULTS + script]))
                    self.assertIn("signal in the imports", text)

    def test_a_signal_before_the_thread_counts_as_the_first(self):
        # The start would end at its next step, so it hangs in an import before that.
        hanging = signal_at_the_import_of("quiltor.bootstrap.web", signal.SIGTERM).replace(
            "signal.raise_signal(signal.SIGTERM)", "__import__('time').sleep(30)"
        )
        process = self.start(["-c", SIGNAL_DEFAULTS + SIGNAL_BEFORE_THE_THREAD + hanging])
        self.wait_for("signal in the imports", process)
        self.wait_for(HEARD, process)
        process.send_signal(signal.SIGTERM)
        self.assertEqual(self.exit_code(process), -signal.SIGTERM, self.text())

    def test_a_stop_signal_during_a_migration_ends_the_start_after_it(self):
        for way, code in WAYS:
            for number in STOP_SIGNALS:
                with self.subTest(way=way, signal=number.name):
                    script = code.replace("SECONDS", "1")
                    process = self.start(["-c", SIGNAL_DEFAULTS + script])
                    self.wait_for("preparing", process)
                    signalled = time.monotonic()
                    process.send_signal(number)
                    text = self.assert_stopped(process)
                    self.assertLess(time.monotonic() - signalled, STOP_SECONDS)
                    # The migration is not cut short, and nothing is opened after it.
                    self.assertIn("prepared", text)
                    self.assertNotIn("Address", text)

    def test_a_second_stop_signal_ends_a_start_that_hangs_at_once(self):
        for way, code in WAYS:
            for first, second in (
                (signal.SIGTERM, signal.SIGTERM),
                (signal.SIGINT, signal.SIGINT),
                # What `npm start` sends on Ctrl+C.
                (signal.SIGINT, signal.SIGTERM),
            ):
                with self.subTest(way=way, first=first.name, second=second.name):
                    script = code.replace("SECONDS", "30")
                    process = self.start(["-c", SIGNAL_DEFAULTS + script])
                    self.wait_for("preparing", process)
                    process.send_signal(first)
                    self.wait_for(HEARD, process)
                    signalled = time.monotonic()
                    process.send_signal(second)
                    self.assertEqual(self.exit_code(process), -second, self.text())
                    self.assertLess(time.monotonic() - signalled, STOP_SECONDS)
                    self.assertNotIn("prepared", self.text())

    def hold_the_queue(self) -> subprocess.Popen[str]:
        holder = subprocess.Popen(
            [sys.executable, "-c", HOLD_QUEUE, str(self.root / "data" / "assistant-jobs.sqlite3")],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        )
        self.addCleanup(holder.communicate, timeout=20)
        self.addCleanup(holder.kill)
        assert holder.stdout is not None
        self.assertEqual(holder.stdout.readline().strip(), "held")
        return holder

    def test_a_second_stop_signal_ends_a_start_that_waits_inside_sqlite_at_once(self):
        # SQLite waits 15 s for the writer, and no Python handler runs meanwhile.
        self.hold_the_queue()
        for number in STOP_SIGNALS:
            with self.subTest(signal=number.name):
                process = self.start(["-c", SIGNAL_DEFAULTS + QUEUE_ENTRY])
                self.wait_for("opening the queue", process)
                time.sleep(1)
                signalled = time.monotonic()
                process.send_signal(number)
                self.wait_for(HEARD, process)
                self.assertLess(time.monotonic() - signalled, STOP_SECONDS)
                signalled = time.monotonic()
                process.send_signal(number)
                self.assertEqual(self.exit_code(process), -number, self.text())
                self.assertLess(time.monotonic() - signalled, STOP_SECONDS)

    def test_the_socket_pair_of_windows_carries_both_signals(self):
        # The pair is the one Windows gets; the process still runs on this system.
        self.hold_the_queue()
        process = self.start(["-c", WINDOWS_SOCKET_PAIR + SIGNAL_DEFAULTS + QUEUE_ENTRY])
        self.wait_for("opening the queue", process)
        time.sleep(1)
        signalled = time.monotonic()
        process.send_signal(signal.SIGINT)
        self.wait_for(HEARD, process)
        process.send_signal(signal.SIGINT)
        self.assertEqual(self.exit_code(process), -signal.SIGINT, self.text())
        self.assertLess(time.monotonic() - signalled, STOP_SECONDS)
        self.assertNotIn("may take effect late", self.text())

    def test_a_server_starts_without_the_thread_that_reads_the_signals(self):
        for error, no_watch in NO_WATCH.items():
            with self.subTest(error=error):
                script = no_watch + SLOW_CLOSE + SLOW_ENTRY.replace("SECONDS", "0")
                process = self.start(["-c", SIGNAL_DEFAULTS + script])
                self.wait_for("serving", process)
                process.send_signal(signal.SIGTERM)
                text = self.assert_stopped(process)
                self.assertEqual(text.count(f"may take effect late in this start ({error})"), 1)

    def test_without_that_thread_a_second_signal_still_ends_a_start(self):
        for error, no_watch in NO_WATCH.items():
            with self.subTest(error=error):
                script = no_watch + SLOW_ENTRY.replace("SECONDS", "30")
                process = self.start(["-c", SIGNAL_DEFAULTS + script])
                self.wait_for("preparing", process)
                process.send_signal(signal.SIGTERM)
                self.wait_for(HEARD, process)
                process.send_signal(signal.SIGTERM)
                self.assertEqual(self.exit_code(process), -signal.SIGTERM, self.text())
                self.assertNotIn("prepared", self.text())

    def test_one_stop_signal_during_a_wait_inside_sqlite_ends_orderly_after_it(self):
        for number in STOP_SIGNALS:
            with self.subTest(signal=number.name):
                holder = self.hold_the_queue()
                process = self.start(["-c", SIGNAL_DEFAULTS + QUEUE_ENTRY])
                self.wait_for("opening the queue", process)
                time.sleep(1)
                process.send_signal(number)
                self.wait_for(HEARD, process)
                self.assertIsNone(process.poll(), self.text())
                holder.communicate(timeout=20)
                self.assertNotIn("Address", self.assert_stopped(process))

    def test_a_further_signal_leaves_the_cleanup_of_a_stopped_start_alone(self):
        for way, code in WAYS:
            for number in STOP_SIGNALS:
                with self.subTest(way=way, signal=number.name):
                    script = SLOW_CLOSE + code.replace("SECONDS", "1")
                    process = self.start(["-c", SIGNAL_DEFAULTS + script])
                    self.wait_for("preparing", process)
                    process.send_signal(number)
                    self.wait_for("closing", process)
                    process.send_signal(number)
                    self.assertIn("closed", self.assert_stopped(process))

    def test_further_signals_leave_the_stop_of_a_serving_process_alone(self):
        for number in STOP_SIGNALS:
            with self.subTest(signal=number.name):
                script = SLOW_CLOSE + SLOW_ENTRY.replace("SECONDS", "0")
                process = self.start(["-c", SIGNAL_DEFAULTS + script])
                self.wait_for("serving", process)
                process.send_signal(number)
                self.wait_for("closing", process)
                process.send_signal(number)
                time.sleep(0.2)
                process.send_signal(number)
                text = self.assert_stopped(process)
                self.assertIn("closed", text)
                self.assertNotIn(HEARD, text)

    def test_without_a_standard_error_stream_no_file_gets_the_answer_to_a_signal(self):
        # The first file the process opens gets the free descriptor 2.
        taken = f"taken = open({str(self.root / 'taken')!r}, 'wb')\n"
        taken += "assert taken.fileno() == 2\n"
        script = taken + SIGNAL_DEFAULTS + SLOW_ENTRY.replace("SECONDS", "1")
        with self.log.open("wb") as output:
            process = subprocess.Popen(
                ["/bin/sh", "-c", 'exec "$0" -c "$1" 2>&-', sys.executable, script],
                cwd=ROOT,
                env=self.environment,
                stdout=output,
            )
        self.addCleanup(process.wait, 20)
        self.addCleanup(process.kill)
        self.wait_for("preparing", process)
        process.send_signal(signal.SIGTERM)
        self.assert_stopped(process)
        written = [
            str(path)
            for path in self.root.rglob("*")
            if path.is_file() and HEARD.encode() in path.read_bytes()
        ]
        self.assertEqual(written, [])

    def test_a_stop_signal_cuts_the_wait_for_another_start_short(self):
        holder = subprocess.Popen(
            [sys.executable, "-c", HOLD_START_LOCK, str(self.root / "data")],
            cwd=ROOT,
            env=self.environment,
            stdout=subprocess.PIPE,
            text=True,
        )
        self.addCleanup(holder.communicate, timeout=20)
        self.addCleanup(holder.kill)
        assert holder.stdout is not None
        self.assertEqual(holder.stdout.readline().strip(), "True")
        for number in STOP_SIGNALS:
            with self.subTest(signal=number.name):
                process = self.start(["-c", SIGNAL_DEFAULTS + REPORT_LOCK_WAIT])
                self.wait_for("waiting for the start lock", process)
                signalled = time.monotonic()
                process.send_signal(number)
                self.assertNotIn("Address", self.assert_stopped(process))
                self.assertLess(time.monotonic() - signalled, STOP_SECONDS)


class StopSignalHoldTests(unittest.TestCase):
    """What the start of a server holds, in this process."""

    def setUp(self):
        # Below everything: the default actions would end the test runner.
        self.unhandled: list[int] = []
        for number in STOP_SIGNALS:
            previous = signal.signal(number, lambda received, _: self.unhandled.append(received))
            self.addCleanup(signal.signal, number, previous)

    def test_the_cli_holds_a_signal_that_comes_while_it_builds_the_application(self):
        held: list[bool] = []

        def build(**_options):
            signal.raise_signal(signal.SIGTERM)
            return SimpleNamespace(observability=SimpleNamespace(logger=None))

        with (
            # Not the shell's: the start would warn about a sandbox that is off (T-285).
            patch.dict(os.environ, {"QUILTOR_PDF_SANDBOX": ""}),
            patch.object(server, "build_web_application", build),
            patch.object(server, "run", lambda **_: held.append(start_stop.asked())),
        ):
            cli._start_server(0, True, False)
        self.assertEqual(self.unhandled, [], "the CLI held no signal")
        self.assertEqual(held, [True])

    def test_a_held_signal_is_dropped_with_the_run(self):
        with stop_signals.held():
            signal.raise_signal(signal.SIGTERM)
            self.assertTrue(start_stop.asked())
        self.assertFalse(start_stop.asked(), "the next server would stop at once")
        self.assertEqual(self.unhandled, [])

    def test_the_signals_and_the_thread_of_a_start_end_with_the_run(self):
        before = [signal.getsignal(number) for number in STOP_SIGNALS]
        threads = threading.enumerate()
        stop_signals.hold()
        self.assertGreater(len(threading.enumerate()), len(threads))
        with stop_signals.held():
            pass
        self.assertEqual([signal.getsignal(number) for number in STOP_SIGNALS], before)
        self.assertEqual(threading.enumerate(), threads)
        self.assertEqual(signal.set_wakeup_fd(-1), -1)

    def test_without_that_thread_a_signal_is_noted_before_it_is_answered(self):
        said: list[str] = []
        ended: list[int] = []

        def say(line: str) -> None:
            said.append(line)
            if len(said) == 1:
                # The second signal, while the answer to the first is being written.
                signal.raise_signal(signal.SIGTERM)

        with (
            patch.object(stop_signals, "_unwatched", True),
            patch.object(stop_signals, "_say", say),
            patch.object(stop_signals, "_end_process", ended.append),
            stop_signals.held(),
        ):
            signal.raise_signal(signal.SIGTERM)
        self.assertEqual(ended, [signal.SIGTERM])

    def test_a_thread_that_cannot_be_started_leaves_nothing_behind(self):
        pairs: list[tuple[socket.socket, socket.socket]] = []
        pair = socket.socketpair

        def opened() -> tuple[socket.socket, socket.socket]:
            pairs.append(pair())
            return pairs[-1]

        start = threading.Thread.start

        def refused(thread: threading.Thread) -> None:
            if thread.name == "quiltor-stop-signals":
                raise RuntimeError("can't start new thread")
            start(thread)

        with (
            patch.object(socket, "socketpair", opened),
            patch.object(threading.Thread, "start", refused),
            patch.object(stop_signals, "_say") as say,
            stop_signals.held(),
        ):
            self.assertEqual(signal.set_wakeup_fd(-1), -1, "the signals are still written")
            self.assertEqual([end.fileno() for end in pairs[0]], [-1, -1])
        say.assert_called_once()

    def test_a_server_off_the_main_thread_asks_for_no_thread_and_says_nothing(self):
        def serve() -> None:
            stop_signals.hold()
            with stop_signals.held():
                pass

        with (
            patch.object(stop_signals, "_start_watch") as start_watch,
            patch.object(stop_signals, "_say") as say,
        ):
            thread = threading.Thread(target=serve)
            thread.start()
            thread.join(timeout=30)
        self.assertFalse(thread.is_alive())
        start_watch.assert_not_called()
        say.assert_not_called()


if __name__ == "__main__":
    unittest.main()
