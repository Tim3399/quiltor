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
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from typing import ClassVar, cast
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.bootstrap import WebApplication, build_identity, build_web_application
from quiltor.bootstrap.application import AssistantServices
from quiltor.hosts.web import server
from quiltor.infrastructure.observability import StdlibStructuredLogger
from quiltor.infrastructure.platform.ports import AppDirectories
from quiltor.modules.identity import service as identity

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
                ensure_assistant_installed=False,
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
        connection = http.client.HTTPConnection(*_address(httpd), timeout=2)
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
        connection = http.client.HTTPConnection(*_address(httpd), timeout=2)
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
                connection = http.client.HTTPConnection(*_address(httpd), timeout=2)
                connection.request(method, "/probe", headers=headers)
                response = connection.getresponse()
                response.read()
                self.assertEqual(response.status, 200 if method != "POST" else 403)
                self.assertEqual(response.getheader("Connection"), "close")
                self.assertTrue(response.will_close)
                connection.close()

    def test_http10_get_explicitly_closes(self):
        httpd = self.start_probe_server()
        with socket.create_connection(_address(httpd), timeout=2) as client:
            client.sendall(b"GET /probe HTTP/1.0\r\nHost: localhost\r\n\r\n")
            response = self._read_to_close(client)

        self.assertIn(b"HTTP/1.1 200 OK", response)
        self.assertIn(b"Connection: close", response)

    def test_expect_continue_only_advertises_close_on_the_final_response(self):
        httpd = self.start_probe_server()
        with socket.create_connection(_address(httpd), timeout=2) as client:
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
        with socket.create_connection(_address(httpd), timeout=2) as client:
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
        with socket.create_connection(_address(httpd), timeout=2) as client:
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
        connection = http.client.HTTPConnection(*_address(httpd), timeout=2)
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

        with socket.create_connection(_address(httpd), timeout=2) as client:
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

            connection = http.client.HTTPConnection(*_address(httpd), timeout=2)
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
        client.settimeout(2)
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

        with socket.create_connection(_address(httpd), timeout=10):
            with patch.object(threading.Thread, "start", out_of_threads):
                try:
                    httpd.handle_request()
                except KeyboardInterrupt:
                    self.fail("an ordinary start failure ends the server")
        self.assertIn("http.unhandled", log.getvalue())
        self.assertIn("RuntimeError", log.getvalue())
        self.assert_slots(httpd, before)

        connection = http.client.HTTPConnection(*_address(httpd), timeout=10)
        self.addCleanup(connection.close)
        connection.request("GET", "/probe")
        httpd.handle_request()
        self.assertEqual(connection.getresponse().read(), b"ok")

    @unittest.skipIf(os.name == "nt", "Windows has no SIGINT for another process")
    def test_ctrl_c_ends_a_server_that_is_busy_accepting_requests(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        for run in range(INTERRUPTED_RUNS):
            with self.subTest(run=run):
                self.interrupt_a_busy_server(Path(temporary.name))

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

    def interrupt_a_busy_server(self, root: Path) -> None:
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
                [sys.executable, "-c", SERVE],
                cwd=ROOT,
                env=environment,
                stdout=output,
                stderr=subprocess.STDOUT,
            )
        # Cleaned up even when the server never says that it listens.
        self.addCleanup(process.wait, 20)
        self.addCleanup(process.kill)
        port = self.reported_port(process, log)
        stop = threading.Event()
        answered = threading.Semaphore(0)

        def busy_client() -> None:
            while not stop.is_set():
                try:
                    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
                    try:
                        connection.request("GET", "/api/version")
                        connection.getresponse().read()
                        answered.release()
                    finally:
                        connection.close()
                except (OSError, http.client.HTTPException):
                    time.sleep(0.01)

        clients = [threading.Thread(target=busy_client, daemon=True) for _ in range(2)]
        try:
            for client in clients:
                client.start()
            self.assertTrue(answered.acquire(timeout=60), log.read_text(errors="replace"))
            time.sleep(random.uniform(0.05, 0.25))
            process.send_signal(signal.SIGINT)
            try:
                code = process.wait(timeout=20)
            except subprocess.TimeoutExpired:
                self.fail("Ctrl+C was swallowed:\n" + log.read_text(errors="replace")[-4000:])
            text = log.read_text(errors="replace")
            self.assertEqual(code, 0, text[-4000:])
            self.assertIn("Stopped. Your work is stored in data/", text)
        finally:
            stop.set()
            process.kill()
            process.wait(timeout=20)
            for client in clients:
                client.join(timeout=10)


if __name__ == "__main__":
    unittest.main()
