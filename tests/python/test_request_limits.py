"""No client takes the whole web server (T-691): its threads, or its memory for bodies."""

from __future__ import annotations

import http.client
import ipaddress
import json
import os
import socket
import threading
import time
import tracemalloc
import unittest
from collections.abc import Callable
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.application.history.use_cases import HistoryUseCases
from quiltor.hosts.web import server
from quiltor.hosts.web.admission import Shares
from tests.python.serving import serve
from tests.python.test_audit268_identity_support import (
    PUBLIC_URL,
    SESSION_COOKIE,
    HostedHarness,
)
from tests.python.test_server_logging import _LiveServer

TIMEOUT = 20
# The shares hold from this many threads on; a small server is enough to fill them.
SMALL = {"MAX_HANDLER_THREADS": 16, "MIN_SHARED_THREADS": 8, "MIN_ACCOUNT_THREADS": 4}


class SharesTests(unittest.TestCase):
    def test_a_key_is_bounded_and_so_are_all_together(self) -> None:
        shares = Shares(each=2, total=3)
        with shares.held("a", 2) as first, shares.held("a") as second, shares.held("b") as third:
            self.assertEqual((first, second, third), (True, False, True))
            with shares.held("c") as fourth:
                self.assertFalse(fourth)
        with shares.held("c", 2) as again:
            self.assertTrue(again, "what was held is given back, what was refused is not")
        self.assertEqual(shares._held, {})

    def test_a_client_nobody_can_name_is_bounded_by_the_total_only(self) -> None:
        shares = Shares(each=1, total=3)
        with shares.held("", 3) as three, shares.held("") as fourth:
            self.assertEqual((three, fourth), (True, False))

    def test_two_holders_of_nothing_under_one_key_may_overlap(self) -> None:
        shares = Shares(each=1, total=1)
        first, second = shares.held("a", 0), shares.held("a", 0)
        self.assertTrue(first.__enter__() and second.__enter__())
        first.__exit__(None, None, None)
        second.__exit__(None, None, None)
        self.assertEqual(shares._held, {})

    def test_an_error_in_the_block_gives_back(self) -> None:
        shares = Shares(each=1)
        with self.assertRaises(ValueError), shares.held("a"):
            raise ValueError
        with shares.held("a") as admitted:
            self.assertTrue(admitted)


class LimitedServer(HostedHarness):
    """Its own server, built after the limits are patched; no tests of its own."""

    def limited(self, **limits: float) -> int:
        """Start a server with these module limits; its port. Everything ends with the test."""
        for name, value in limits.items():
            patched = patch.object(server, name, value)
            patched.start()
            self.addCleanup(patched.stop)
        httpd = server.Server(("127.0.0.1", 0), server.Handler, self.application)
        stop: Callable[[], None] = serve(httpd)
        self._stops.append(stop)
        self.limited_server = httpd
        return httpd.server_address[1]

    def setUp(self) -> None:
        self._stops: list[Callable[[], None]] = []
        self._sockets: list[socket.socket] = []
        super().setUp()

    def tearDown(self) -> None:
        for connection in self._sockets:
            connection.close()
        for stop in self._stops:
            stop()
        super().tearDown()

    def connect(self, port: int, sent: bytes = b"") -> socket.socket:
        connection = socket.create_connection(("127.0.0.1", port), timeout=TIMEOUT)
        self._sockets.append(connection)
        connection.sendall(sent)
        return connection

    @staticmethod
    def get(port: int, path: str, headers: dict[str, str] | None = None) -> tuple[int, bytes]:
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=TIMEOUT)
        try:
            connection.request("GET", path, headers=headers or {})
            response = connection.getresponse()
            return response.status, response.read()
        finally:
            connection.close()

    def head_of_save(self, account: str, world: str, length: int, extra: str = "") -> bytes:
        return (
            f"POST /api/state?world={world} HTTP/1.1\r\nHost: localhost\r\nOrigin: {PUBLIC_URL}\r\n"
            f"Cookie: {SESSION_COOKIE}={account}\r\nContent-Type: application/json\r\n"
            f"{extra}Content-Length: {length}\r\n\r\n"
        ).encode()

    def hold_files(self) -> threading.Event:
        """Client files are not answered until the returned event is set."""
        release = threading.Event()
        self.addCleanup(release.set)
        real = server.Handler.serve_client

        def slow(handler) -> None:
            release.wait(TIMEOUT)
            real(handler)

        patched = patch.object(server.Handler, "serve_client", slow)
        patched.start()
        self.addCleanup(patched.stop)
        return release

    def ask(self, port: int, path: str, account: str = "", extra: str = "") -> socket.socket:
        """A GET that is sent and not yet read."""
        cookie = f"Cookie: {SESSION_COOKIE}={account}\r\n" if account else ""
        head = f"GET {path} HTTP/1.1\r\nHost: localhost\r\n{cookie}{extra}\r\n"
        return self.connect(port, head.encode())

    @staticmethod
    def to_the_end(connection: socket.socket) -> bytes:
        """All the server sends until it closes the connection."""
        reply = b""
        while chunk := connection.recv(4096):
            reply += chunk
        return reply

    def threads_held(self, count: int) -> None:
        """Wait until no more than these threads are taken: an answered one is not free at once."""
        self.eventually(
            lambda: len(self.limited_server._slot_holders) == count, f"not {count} threads held"
        )

    def eventually(self, held: Callable[[], bool], what: str) -> None:
        deadline = time.monotonic() + TIMEOUT
        while not held():
            self.assertLess(time.monotonic(), deadline, what)
            time.sleep(0.01)


class HeaderDeadlineTests(LimitedServer):
    def test_a_header_block_has_one_deadline_however_many_lines_come(self) -> None:
        port = self.limited(REQUEST_HEADER_TIMEOUT_SECONDS=1.0)
        connection = self.connect(port, b"GET /api/version HTTP/1.1\r\n")
        connection.settimeout(0.1)
        started = time.monotonic()
        closed = False
        while not closed and time.monotonic() - started < 10:
            try:
                connection.sendall(b"X-Slow: 1\r\n")
                closed = connection.recv(1) == b""
            except TimeoutError:
                continue
            except OSError:
                closed = True
        self.assertTrue(closed, "a line now and then kept the connection open")
        self.assertLess(time.monotonic() - started, 5)

    def test_a_header_block_has_one_size(self) -> None:
        port = self.limited(MAX_HEADER_BYTES=20_000)
        for lines, answered in ((1, True), (50, False)):
            with self.subTest(lines=lines):
                block = b"GET /api/version HTTP/1.1\r\nHost: localhost\r\n"
                block += b"X-Long: " + b"x" * 1000 + b"\r\n"
                connection = self.connect(port)
                reply = b""
                try:
                    connection.sendall(block + (b"X-Long: " + b"x" * 1000 + b"\r\n") * (lines - 1))
                    connection.sendall(b"\r\n")
                    reply = connection.recv(64)
                except OSError:
                    pass
                self.assertEqual(reply.startswith(b"HTTP/1.1 200"), answered, reply)

    def test_a_kept_connection_gets_the_whole_deadline_for_its_next_request(self) -> None:
        port = self.limited(REQUEST_HEADER_TIMEOUT_SECONDS=2.0)
        connection = self.connect(port, b"GET /api/version HTTP/1.1\r\nHost: localhost\r\n\r\n")
        self.assertIn(b"200", connection.recv(64))
        time.sleep(1.2)
        connection.sendall(b"GET /api/version HTTP/1.1\r\n")
        time.sleep(1.2)
        connection.sendall(b"Host: localhost\r\nConnection: close\r\n\r\n")
        reply = b""
        while chunk := connection.recv(4096):
            reply += chunk
        self.assertIn(b"HTTP/1.1 200", reply)


class WaitingConnectionTests(LimitedServer):
    # The server for many accounts runs on Linux; on Windows it serves the machine's own user.
    @unittest.skipIf(
        os.name == "nt", "a socket shut down here does not wake its own wait on Windows"
    )
    def test_connections_without_a_request_keep_nobody_out(self) -> None:
        for opened in (b"", b"GET /api/version HTTP/1.1\r\nX-Slow: 1\r\n"):
            with self.subTest(opened=opened):
                port = self.limited(MAX_HANDLER_THREADS=8, MIN_REQUEST_WAIT_SECONDS=0.2)
                httpd = self.limited_server
                holders = [self.connect(port, opened) for _ in range(8)]
                self.eventually(lambda httpd=httpd: len(httpd._waiting) == 8, "not all accepted")
                time.sleep(0.3)
                for _ in range(3):
                    self.assertEqual(self.get(port, "/api/version")[0], 200)
                for holder in holders:
                    holder.close()

    def test_a_request_being_answered_keeps_its_thread(self) -> None:
        port = self.limited(MAX_HANDLER_THREADS=1, MIN_REQUEST_WAIT_SECONDS=0.0)
        alice = self.login("alice")
        world = self.create_world(alice)
        saving = self.connect(port, self.head_of_save(alice, world, 20) + b"{")
        self.eventually(
            lambda: bool(self.limited_server.account_requests._held), "the save did not arrive"
        )
        self.assertEqual(self.connect(port).recv(64)[:12], b"HTTP/1.0 503")
        saving.sendall(b'"elements":[]     }')
        self.assertIn(b"HTTP/1.1 ", saving.recv(64))


class ShareOfOneClientTests(LimitedServer):
    def test_an_account_leaves_threads_to_the_others(self) -> None:
        port = self.limited(**SMALL)
        alice, bob = self.login("alice"), self.login("bob")
        world = self.create_world(alice)
        for _ in range(4):
            self.connect(port, self.head_of_save(alice, world, 20) + b"{")
        self.eventually(
            lambda: self.limited_server.account_requests._held.get("alice") == 4, "not all read"
        )
        status, body = self.get(port, "/api/worlds", {"Cookie": f"{SESSION_COOKIE}={alice}"})
        self.assertEqual((status, json.loads(body)["error"]["code"]), (503, "server.busy"))
        self.assertTrue(json.loads(body)["error"]["retryable"])
        self.assertEqual(
            self.get(port, "/api/worlds", {"Cookie": f"{SESSION_COOKIE}={bob}"})[0], 200
        )


class OverlappingSmallRequestTests(LimitedServer):
    def test_a_stale_save_overlapped_by_a_read_still_conflicts(self) -> None:
        port = self.limited()
        alice = self.login("alice")
        world = self.create_world(alice)
        cookie = {"Cookie": f"{SESSION_COOKIE}={alice}"}
        status, raw = self.get(port, f"/api/state?world={world}", cookie)
        self.assertEqual(status, 200)
        body = json.dumps(json.loads(raw)).encode()
        head = self.head_of_save(alice, world, len(body))
        for expected in (200, 409):
            with self.subTest(expected=expected):
                saving = self.connect(port, head + body[:1])
                self.eventually(
                    lambda: bool(self.limited_server.account_requests._held), "not being read"
                )
                self.assertEqual(self.get(port, "/api/worlds", cookie)[0], 200)
                saving.sendall(body[1:])
                response = http.client.HTTPResponse(saving)
                response.begin()
                self.assertEqual(response.status, expected, response.read())


class RefusedShareTests(LimitedServer):
    def test_a_refused_request_gives_its_thread_back_at_once(self) -> None:
        port = self.limited(**SMALL)
        alice = self.login("alice")
        world = self.create_world(alice)
        for _ in range(4):
            self.connect(port, self.head_of_save(alice, world, 20) + b"{")
        self.eventually(
            lambda: self.limited_server.account_requests._held.get("alice") == 4, "not all read"
        )
        refused = {
            "a save whose body never comes": lambda: self.connect(
                port, self.head_of_save(alice, world, 60_000)
            ),
            "a read, which could ask again": lambda: self.ask(port, "/api/worlds", alice),
        }
        for name, send in refused.items():
            with self.subTest(name):
                started = time.monotonic()
                self.assertIn(b"503", self.to_the_end(send()))
                self.assertLess(time.monotonic() - started, 1.5, "the connection stayed open")

    def test_a_foreign_origin_is_answered_without_waiting_for_its_body(self) -> None:
        self.application.bound_to_loopback = False
        port = self.limited()
        started = time.monotonic()
        connection = self.connect(
            port,
            b"POST /api/state HTTP/1.1\r\nHost: localhost\r\n"
            b"Origin: https://other.example\r\nContent-Length: 60000\r\n\r\n",
        )
        self.assertIn(b" 403 ", self.to_the_end(connection))
        self.assertLess(time.monotonic() - started, 1.5, "waited for a body nobody sends")

    def test_a_request_that_fails_before_its_body_keeps_its_share_while_it_waits(self) -> None:
        port = self.limited(**SMALL)
        alice, bob = self.login("alice"), self.login("bob")
        failing = (
            "POST /api/project-transfer/preview HTTP/1.1\r\nHost: localhost\r\n"
            f"Origin: {PUBLIC_URL}\r\n"
            f"Cookie: {SESSION_COOKIE}={alice}\r\nContent-Type: text/plain\r\n"
            "Content-Length: 10\r\n\r\n"
        ).encode()
        for _ in range(4):
            self.connect(port, failing)
        self.eventually(
            lambda: self.limited_server.account_requests._held.get("alice") == 4,
            "given back while the thread still waits",
        )
        self.assertIn(b"503", self.to_the_end(self.connect(port, failing)))
        cookie = {"Cookie": f"{SESSION_COOKIE}={bob}"}
        self.assertEqual(self.get(port, "/api/worlds", cookie)[0], 200)

    def test_a_target_nobody_can_read_is_refused_at_once(self) -> None:
        port = self.limited()
        started = time.monotonic()
        connection = self.connect(
            port, b"GET http://[x HTTP/1.1\r\nHost: localhost\r\nContent-Length: 10\r\n\r\n"
        )
        self.assertIn(b" 400 ", self.to_the_end(connection))
        self.assertLess(time.monotonic() - started, 1.5, "waited for a body nobody sends")

    def test_a_refused_origin_closes_the_connection_of_a_read(self) -> None:
        # Only a server of this machine alone looks at the origin of a read.
        self.application.bound_to_loopback = True
        port = self.limited()
        started = time.monotonic()
        connection = self.ask(port, "/api/version", extra="Origin: https://other.example\r\n")
        self.assertIn(b" 403 ", self.to_the_end(connection))
        self.assertLess(time.monotonic() - started, 1.5, "the connection stayed open")


class BodyTimeTests(unittest.TestCase):
    def test_a_slow_line_can_still_save_a_whole_manuscript(self) -> None:
        length = 600 * 1024
        self.assertGreaterEqual(server.body_read_seconds(length), length / (8 * 1024))
        self.assertLessEqual(server.body_read_seconds(64 * 1024 * 1024), 180)


class AnonymousShareTests(LimitedServer):
    def test_readers_without_an_account_leave_threads_to_those_with_one(self) -> None:
        self.hold_files()
        port = self.limited(**SMALL)
        httpd = self.limited_server
        # These hold half of the threads before the others ask: of sixteen at once any eight could.
        holding = [self.ask(port, "/") for _ in range(8)]
        self.eventually(
            lambda: httpd.anonymous_requests._held.get("anonymous") == 8, "not half of them"
        )
        cookie = {"Cookie": f"{SESSION_COOKIE}={self.login('alice')}"}
        refused = [self.ask(port, "/") for _ in range(8)]
        # The refused ones ask again and again.
        for _ in range(3):
            for reader in refused:
                self.assertIn(b"503", self.to_the_end(reader))
            self.threads_held(8)
            self.assertEqual(self.get(port, "/api/worlds", cookie)[0], 200)
            self.threads_held(8)
            refused = [self.ask(port, "/") for _ in range(8)]
        self.assertEqual(httpd.anonymous_requests._held.get("anonymous"), len(holding))


class SharedThreadsTests(LimitedServer):
    """D-836 at the default and on a small server."""

    def test_at_128_threads(self) -> None:
        self.hold_files()
        port = self.limited(MAX_HANDLER_THREADS=128)
        httpd = self.limited_server
        alice, bob = self.login("alice"), self.login("bob")
        for _ in range(70):
            self.ask(port, "/")
        self.eventually(
            lambda: httpd.anonymous_requests._held.get("anonymous") == 64, "not half of them"
        )

        def held() -> int:
            return httpd.account_requests._held.get("alice", 0)

        # A page over HTTP/2 asks for all its files at once.
        for _ in range(21):
            self.ask(port, "/assets/app.js", alice)
        self.eventually(lambda: held() == 21, "a file of one page load was refused")
        for _ in range(11):
            self.ask(port, "/assets/app.js", alice)
        self.eventually(lambda: held() == 32, "not a quarter")
        cookie = {"Cookie": f"{SESSION_COOKIE}={alice}"}
        self.assertEqual(self.get(port, "/api/worlds", cookie)[0], 503)
        self.assertEqual(
            self.get(port, "/api/worlds", {"Cookie": f"{SESSION_COOKIE}={bob}"})[0], 200
        )
        self.assertEqual(self.get(port, "/api/version")[0], 200, "the health check")
        # A whole sign-in and the session answer, on the loaded server.
        self.port = port
        self.login("carol")
        self.assertEqual(self.get(port, "/api/whoami")[0], 401)

    def test_one_account_and_the_others_without_one_leave_a_quarter(self) -> None:
        for threads in (32, 48, 64, 96, 128):
            with self.subTest(threads=threads):
                self.limited(MAX_HANDLER_THREADS=threads)
                account = self.limited_server.account_requests._each
                anonymous = self.limited_server.anonymous_requests._each
                if threads < 64:
                    self.assertEqual((account, anonymous), (threads, threads), "nothing shared")
                else:
                    self.assertGreaterEqual(account, 24)
                    self.assertGreaterEqual(threads - account - anonymous, threads // 4)

    def test_the_reserve_is_eight_in_all(self) -> None:
        port = self.limited(**SMALL)
        httpd = self.limited_server
        with httpd.anonymous_requests.held("anonymous", 8):
            with httpd.reserve.held("", 8):
                self.assertEqual(self.get(port, "/api/version")[0], 503)
            self.assertEqual(self.get(port, "/api/version")[0], 200)

    def test_a_reserved_path_waits_for_no_body(self) -> None:
        port = self.limited(**SMALL)
        with self.limited_server.anonymous_requests.held("anonymous", 8):
            started = time.monotonic()
            announced = [
                self.connect(
                    port,
                    f"{method} {path} HTTP/1.1\r\nHost: localhost\r\n{header}\r\n\r\n".encode(),
                )
                for method, path, header in (
                    ("GET", "/api/version", "Content-Length: 10"),
                    ("POST", "/login", f"Origin: {PUBLIC_URL}\r\nContent-Length: 10"),
                    ("GET", "/api/whoami", "Transfer-Encoding: chunked"),
                )
                for _ in range(3)
            ]
            answers = [connection.recv(4096) for connection in announced]
            self.assertEqual(self.get(port, "/api/version")[0], 200, "the reserve is held")
            for connection, answer in zip(announced, answers, strict=True):
                self.assertIn(b" 400 ", answer + self.to_the_end(connection))
            self.assertLess(time.monotonic() - started, 1.5, "waited for a body nobody sends")

    def test_at_8_threads(self) -> None:
        self.hold_files()
        port = self.limited(MAX_HANDLER_THREADS=8)
        alice = self.login("alice")
        for _ in range(6):
            self.ask(port, "/")
        self.eventually(
            lambda: self.limited_server.anonymous_requests._held.get("anonymous") == 6,
            "a small server has no half",
        )
        self.assertEqual(self.get(port, "/api/version")[0], 200)
        self.threads_held(6)
        self.ask(port, "/assets/app.js", alice)
        cookie = {"Cookie": f"{SESSION_COOKIE}={alice}"}
        self.assertEqual(self.get(port, "/api/worlds", cookie)[0], 200)

    def test_the_reserve_is_two_per_address(self) -> None:
        self.application.trusted_proxies = frozenset({"127.0.0.1"})
        port = self.limited(**SMALL)
        httpd = self.limited_server
        line = server._client_key(ipaddress.ip_address("2001:db8:1:2::1"))
        with httpd.anonymous_requests.held("anonymous", 8), httpd.reserve.held(line, 2):
            for address, status in (("2001:db8:1:2:ffff::9", 503), ("2001:db8:1:3::1", 200)):
                with self.subTest(address=address):
                    answer = self.get(port, "/api/version", {"X-Forwarded-For": address})
                    self.assertEqual(answer[0], status)

    def test_renewing_a_session_counts_for_its_account(self) -> None:
        port = self.limited(**SMALL)
        alice = self.login("alice")
        release = threading.Event()
        self.addCleanup(release.set)

        def hanging(session):
            release.wait(TIMEOUT)
            return session

        patched = patch.object(self.application.identity, "renewed", hanging)
        patched.start()
        self.addCleanup(patched.stop)
        for _ in range(4):
            self.ask(port, "/api/worlds", alice)
        self.eventually(
            lambda: self.limited_server.account_requests._held.get("alice") == 4,
            "waits outside the share",
        )
        self.assertIn(b"503", self.to_the_end(self.ask(port, "/api/worlds", alice)))


class ClientKeyTests(unittest.TestCase):
    def test_one_ipv6_line_is_one_client(self) -> None:

        def key(text: str) -> str:
            return server._client_key(ipaddress.ip_address(text))

        self.assertEqual(key("2001:db8:1:2::1"), key("2001:db8:1:2:ffff::9"))
        self.assertNotEqual(key("2001:db8:1:2::1"), key("2001:db8:1:3::1"))
        self.assertEqual(key("::ffff:192.0.2.7"), "192.0.2.7")


class BodyBudgetTests(LimitedServer):
    SIZE = 400 * 1024

    def body(self) -> bytes:
        return b'{"elements":[' + b" " * (self.SIZE - 15) + b"]}"

    def start(self, port: int, account: str, world: str) -> socket.socket:
        """A save of which all but the last byte has been sent."""
        head = self.head_of_save(account, world, self.SIZE)
        return self.connect(port, head + self.body()[:-1])

    def held(self, bytes_: int) -> None:
        self.eventually(
            lambda: sum(self.limited_server.bodies._held.values()) == bytes_,
            f"never held {bytes_} bytes",
        )

    @staticmethod
    def answer(connection: socket.socket) -> tuple[int, str]:
        response = http.client.HTTPResponse(connection)
        response.begin()
        payload = json.loads(response.read())
        return response.status, payload.get("error", {}).get("code", "")

    def one_too_many(self, port: int, accounts: list[str], admitted: int) -> None:
        worlds = [self.create_world(account) for account in accounts]
        saves = []
        for index in range(admitted):
            saves.append(
                self.start(port, accounts[index % len(accounts)], worlds[index % len(accounts)])
            )
            self.held((index + 1) * (self.SIZE - 1))
        refused = self.start(port, accounts[0], worlds[0])
        self.assertEqual(self.answer(refused), (503, "server.busy"))
        for save in saves:
            save.sendall(self.body()[-1:])
            self.assertNotEqual(self.answer(save)[0], 503)
        self.held(0)

    def test_bodies_beyond_the_total_get_503_and_their_answer(self) -> None:
        port = self.limited(MAX_BODY_BYTES=3 * self.SIZE)
        self.one_too_many(port, [self.login("alice"), self.login("bob")], 3)

    def test_bodies_of_one_account_have_a_share_of_their_own(self) -> None:
        port = self.limited(MAX_BODY_BYTES_PER_ACCOUNT=2 * self.SIZE)
        self.one_too_many(port, [self.login("alice")], 2)

    def test_json_bodies_of_one_account_are_no_more_than_the_largest(self) -> None:
        port = self.limited(MAX_BODY=self.SIZE + 100)
        self.one_too_many(port, [self.login("alice")], 1)

    def test_a_refused_body_is_let_go_before_the_rest_is_thrown_away(self) -> None:
        size = 8 * 1024 * 1024
        port = self.limited(MAX_BODY_BYTES=6 * 1024 * 1024)
        alice = self.login("alice")
        head = self.head_of_save(alice, self.create_world(alice), size)
        payload = bytes(size)
        traced: list[int] = []
        real = server.Handler._discard_unread_body

        def measuring(handler, *args, **kwargs) -> None:
            if "unread" in kwargs:
                traced.append(tracemalloc.get_traced_memory()[0])
            real(handler, *args, **kwargs)

        patched = patch.object(server.Handler, "_discard_unread_body", measuring)
        patched.start()
        self.addCleanup(patched.stop)
        tracemalloc.start()
        self.addCleanup(tracemalloc.stop)
        before = tracemalloc.get_traced_memory()[0]
        connection = self.connect(port, head)
        connection.sendall(payload)
        self.assertEqual(self.answer(connection), (503, "server.busy"))
        self.eventually(lambda: bool(traced), "never refused")
        self.assertLess(traced[0] - before, 2 * 1024 * 1024)

    def test_an_upload_is_in_the_body_budget_and_not_in_the_document_bound(self) -> None:
        alice = self.login("alice")
        size = self.SIZE
        for limits, refused in (
            ({"MAX_BODY": size // 2}, False),
            ({"MAX_BODY_BYTES_PER_ACCOUNT": size // 2}, True),
        ):
            with self.subTest(limits=limits):
                port = self.limited(**limits)
                connection = http.client.HTTPConnection("127.0.0.1", port, timeout=TIMEOUT)
                self.addCleanup(connection.close)
                connection.request(
                    "POST",
                    "/api/project-transfer/preview",
                    bytes(size),
                    {
                        "Content-Type": "application/zip",
                        "Cookie": f"{SESSION_COOKIE}={alice}",
                        "Origin": PUBLIC_URL,
                    },
                )
                self.assertEqual(connection.getresponse().status == 503, refused)

    def test_an_announced_body_costs_nothing_until_it_arrives(self) -> None:
        port = self.limited(MAX_BODY_BYTES=self.SIZE)
        alice, bob = self.login("alice"), self.login("bob")
        world = self.create_world(alice)
        for _ in range(4):
            self.connect(port, self.head_of_save(alice, world, self.SIZE))
        save = self.start(port, bob, self.create_world(bob))
        save.sendall(self.body()[-1:])
        self.assertNotEqual(self.answer(save)[0], 503)

    def test_a_small_body_passes_while_the_budget_is_used_up(self) -> None:
        port = self.limited(MAX_BODY_BYTES=0)
        alice = self.login("alice")
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=TIMEOUT)
        self.addCleanup(connection.close)
        connection.request(
            "POST",
            "/api/worlds/create",
            json.dumps({"title": "Klein", "backupUrl": ""}),
            {
                "Content-Type": "application/json",
                "Cookie": f"{SESSION_COOKIE}={alice}",
                "Origin": PUBLIC_URL,
            },
        )
        self.assertEqual(connection.getresponse().status, 200)

    def test_a_body_of_another_type_is_refused_before_it_is_read(self) -> None:
        port = self.limited()
        alice = self.login("alice")
        connection = self.connect(
            port,
            (
                "POST /api/worlds/create HTTP/1.1\r\nHost: localhost\r\n"
                f"Origin: {PUBLIC_URL}\r\n"
                f"Cookie: {SESSION_COOKIE}={alice}\r\nContent-Type: text/plain\r\n"
                f"Content-Length: {self.SIZE}\r\n\r\n"
            ).encode(),
        )
        # Nothing of the body was sent: an answer means that nobody waited for it.
        self.assertIn(b"HTTP/1.1 400", connection.recv(64))

    def test_a_small_body_has_less_time_than_a_large_one(self) -> None:
        port = self.limited(BODY_READ_BASE_SECONDS=0.5)
        alice = self.login("alice")
        world = self.create_world(alice)
        connection = self.connect(port, self.head_of_save(alice, world, 1000))
        connection.settimeout(0.1)
        started = time.monotonic()
        reply = b""
        while not reply and time.monotonic() - started < 10:
            try:
                connection.sendall(b" ")
                reply = connection.recv(64)
            except TimeoutError:
                continue
            except OSError:
                break
        self.assertLess(time.monotonic() - started, 5)


class LocalServerTests(_LiveServer):
    def test_the_one_user_of_a_local_server_has_no_share(self) -> None:
        self.httpd.anonymous_requests = Shares(0, 0)
        self.httpd.account_requests = Shares(0)
        self.assertEqual(self.request("GET", "/api/worlds")[0], 200)


class AnswerBudgetTests(LimitedServer):
    """T-692: comparisons that were made and not read yet, in the server's memory."""

    LARGE = 24 * 1024 * 1024  # the largest answer; more than the sockets take for a client

    def setUp(self) -> None:
        super().setUp()
        self.accounts = {name: self.login(name) for name in ("alice", "bob")}
        self.worlds = {name: self.create_world(one) for name, one in self.accounts.items()}
        self.letters = self.LARGE
        for name in ("diff", "chapter_text", "chapter_comparison", "chapter_timeline"):
            patched = patch.object(
                HistoryUseCases,
                f"render_{name}",
                lambda *_args, **_kwargs: {"ok": True, "diff": "x" * self.letters},
            )
            patched.start()
            self.addCleanup(patched.stop)

    def needs_an_answer_that_waits(self) -> None:
        """Skip where the system takes the largest answer at once from a client that reads nothing.

        Windows buffers a whole send, whatever its size: the server then holds nothing, and there
        is no bound to see. Measured here, so that a system that does wait is always tested."""
        with (
            socket.create_server(("127.0.0.1", 0)) as listener,
            socket.create_connection(listener.getsockname()),
        ):
            sender, _ = listener.accept()
            with sender:
                sender.settimeout(1)
                try:
                    sender.sendall(b"x" * self.LARGE)
                except TimeoutError:
                    return
        self.skipTest("this system buffers a whole answer, so the server holds none")

    def compared(self, port: int, name: str, path: str = "diff?ref=WORK") -> socket.socket:
        """A comparison that was asked for and is not read."""
        path = f"/api/history/{path}&world={self.worlds[name]}"
        return self.ask(port, path, self.accounts[name], "Connection: close\r\n")

    def held(self, name: str, count: int) -> None:
        self.eventually(
            lambda: sum(self.limited_server.answers._held.values()) // self.LARGE == count,
            f"never held {count} answers, {name}",
        )

    def test_a_client_that_does_not_read_holds_no_more_than_its_share(self) -> None:
        self.needs_an_answer_that_waits()
        port = self.limited()
        unread = self.compared(port, "alice")
        self.held("alice", 1)
        for _ in range(2):
            self.assertEqual(
                BodyBudgetTests.answer(self.compared(port, "alice")),
                (503, "history.comparison_busy"),
            )
        # Another account has its own share, and the place for comparing is free again.
        self.compared(port, "bob")
        self.held("bob", 2)
        self.letters = 100
        self.assertEqual(BodyBudgetTests.answer(self.compared(port, "alice"))[0], 200)
        unread.close()
        self.held("alice", 1)
        self.letters = self.LARGE
        self.assertEqual(BodyBudgetTests.answer(self.compared(port, "alice"))[0], 200)

    def test_all_accounts_together_have_a_limit(self) -> None:
        self.needs_an_answer_that_waits()
        port = self.limited(MAX_ANSWER_BYTES=self.LARGE + 1000)
        self.compared(port, "alice")
        self.held("alice", 1)
        refused = BodyBudgetTests.answer(self.compared(port, "bob"))
        self.assertEqual(refused, (503, "history.comparison_busy"))

    def test_every_answer_made_of_a_history_is_counted(self) -> None:
        port = self.limited(MAX_ANSWER_BYTES_PER_ACCOUNT=1000)
        # The new world has no version yet to compare a chapter with.
        inputs = patch.object(HistoryUseCases, "chapter_comparison_inputs", lambda *_args: None)
        inputs.start()
        self.addCleanup(inputs.stop)
        for path in (
            "diff?ref=WORK",
            "chapter-text?chapter=1&title=Kapitel",
            "chapter-comparison?chapterId=k1",
            "chapter-timeline?chapterId=k1",
        ):
            with self.subTest(path):
                self.letters = 100
                self.assertEqual(BodyBudgetTests.answer(self.compared(port, "bob", path))[0], 200)
                self.letters = 1000
                self.assertEqual(
                    BodyBudgetTests.answer(self.compared(port, "bob", path)),
                    (503, "history.comparison_busy"),
                )


if __name__ == "__main__":
    unittest.main()
