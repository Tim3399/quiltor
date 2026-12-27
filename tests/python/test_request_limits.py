"""No client takes the whole web server (T-691): its threads, or its memory for bodies."""

from __future__ import annotations

import http.client
import json
import socket
import threading
import time
import unittest
from collections.abc import Callable
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.hosts.web import server
from quiltor.hosts.web.admission import Shares
from tests.python.serving import serve
from tests.python.test_audit268_identity_support import SESSION_COOKIE, HostedHarness
from tests.python.test_server_logging import _LiveServer

TIMEOUT = 20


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
            f"POST /api/state?world={world} HTTP/1.1\r\nHost: localhost\r\n"
            f"Cookie: {SESSION_COOKIE}={account}\r\nContent-Type: application/json\r\n"
            f"{extra}Content-Length: {length}\r\n\r\n"
        ).encode()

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
        port = self.limited(MAX_HANDLER_THREADS=8)
        alice, bob = self.login("alice"), self.login("bob")
        world = self.create_world(alice)
        for _ in range(2):
            self.connect(port, self.head_of_save(alice, world, 20) + b"{")
        self.eventually(
            lambda: self.limited_server.account_requests._held.get("alice") == 2, "not both read"
        )
        status, body = self.get(port, "/api/worlds", {"Cookie": f"{SESSION_COOKIE}={alice}"})
        self.assertEqual((status, json.loads(body)["error"]["code"]), (503, "server.busy"))
        self.assertTrue(json.loads(body)["error"]["retryable"])
        self.assertEqual(
            self.get(port, "/api/worlds", {"Cookie": f"{SESSION_COOKIE}={bob}"})[0], 200
        )

    def held_by_two_accounts(self, trusted: frozenset[str]) -> int:
        """A server of four threads, two of them taken from one forwarded address; its port."""
        accounts = [self.login("alice"), self.login("bob")]
        worlds = [self.create_world(account) for account in accounts]
        self.application.trusted_proxies = trusted
        port = self.limited(MAX_HANDLER_THREADS=4)
        for account, world in zip(accounts, worlds, strict=True):
            forwarded = "X-Forwarded-For: 192.0.2.7\r\n"
            self.connect(port, self.head_of_save(account, world, 20, forwarded) + b"{")
        self.eventually(
            lambda: sum(self.limited_server.address_requests._held.values()) == 2, "not both read"
        )
        return port

    def test_an_address_behind_a_trusted_proxy_leaves_threads_to_the_others(self) -> None:
        port = self.held_by_two_accounts(frozenset({"127.0.0.1"}))
        for address, status in (("192.0.2.7", 503), ("192.0.2.8", 200)):
            with self.subTest(address=address):
                answer = self.get(port, "/api/version", {"X-Forwarded-For": address})
                self.assertEqual(answer[0], status)

    def test_a_proxy_nobody_named_is_not_taken_for_one_client(self) -> None:
        port = self.held_by_two_accounts(frozenset())
        self.assertEqual(self.get(port, "/api/version")[0], 200)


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


class BodyBudgetTests(LimitedServer):
    SIZE = 400 * 1024

    def saves(self, port: int, accounts: list[str], count: int) -> list[tuple[int, str]]:
        """`count` bodies at once, none complete before all are answered or admitted."""
        world = {account: self.create_world(account) for account in accounts}
        arrived = threading.Barrier(count + 1)
        answers: list[tuple[int, str]] = []
        lock = threading.Lock()

        def save(account: str) -> None:
            head = self.head_of_save(account, world[account], self.SIZE)
            with socket.create_connection(("127.0.0.1", port), timeout=TIMEOUT) as connection:
                connection.sendall(head + b'{"elements":[')
                arrived.wait(TIMEOUT)
                arrived.wait(TIMEOUT)
                connection.sendall(b" " * (self.SIZE - 15) + b"]}")
                response = http.client.HTTPResponse(connection)
                response.begin()
                payload = json.loads(response.read())
            with lock:
                answers.append((response.status, payload.get("error", {}).get("code", "")))

        threads = [
            threading.Thread(target=save, args=(accounts[index % len(accounts)],))
            for index in range(count)
        ]
        for thread in threads:
            thread.start()
        arrived.wait(TIMEOUT)
        time.sleep(0.5)
        arrived.wait(TIMEOUT)
        for thread in threads:
            thread.join(TIMEOUT)
        self.assertEqual(len(answers), count)
        return answers

    def test_bodies_beyond_the_total_get_503_and_their_answer(self) -> None:
        port = self.limited(MAX_BODY_BYTES=3 * self.SIZE)
        answers = self.saves(port, [self.login("alice"), self.login("bob")], 10)
        self.assertEqual(answers.count((503, "server.busy")), 7, answers)
        self.assertEqual(self.limited_server.bodies._held, {})

    def test_bodies_of_one_account_have_a_share_of_their_own(self) -> None:
        port = self.limited(MAX_BODY_BYTES_PER_ACCOUNT=2 * self.SIZE)
        answers = self.saves(port, [self.login("alice")], 5)
        self.assertEqual(answers.count((503, "server.busy")), 3, answers)

    def test_a_small_body_passes_while_the_budget_is_used_up(self) -> None:
        port = self.limited(MAX_BODY_BYTES=0)
        alice = self.login("alice")
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=TIMEOUT)
        self.addCleanup(connection.close)
        connection.request(
            "POST",
            "/api/worlds/create",
            json.dumps({"title": "Klein", "backupUrl": ""}),
            {"Content-Type": "application/json", "Cookie": f"{SESSION_COOKIE}={alice}"},
        )
        self.assertEqual(connection.getresponse().status, 200)

    def test_a_body_of_another_type_is_refused_before_it_is_read(self) -> None:
        port = self.limited()
        alice = self.login("alice")
        connection = self.connect(
            port,
            (
                "POST /api/worlds/create HTTP/1.1\r\nHost: localhost\r\n"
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
        self.httpd.address_requests = Shares(0)
        self.httpd.account_requests = Shares(0)
        self.assertEqual(self.request("GET", "/api/worlds")[0], 200)


if __name__ == "__main__":
    unittest.main()
