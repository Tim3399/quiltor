"""How long tests/python/late_body.py waits for an answer (T-450).

`send` waits as long as every other test client: a server under load answers late, and that
is no failure. `trickle` keeps its own short bound, which is what ends a sending that would
otherwise go on.
"""

from __future__ import annotations

import errno
import inspect
import socket
import threading
import time
import unittest
from contextlib import suppress
from unittest.mock import patch

import _isolation  # noqa: F401

from tests.python import late_body
from tests.python.request_timeout import REQUEST_TIMEOUT

SHORT_SECONDS = 0.2
LATE_SECONDS = 0.6


class LateAnswerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.listener = socket.create_server(("127.0.0.1", 0))
        self.addCleanup(self.listener.close)
        self.port = self.listener.getsockname()[1]
        self.thread = threading.Thread(target=self._answer_late, daemon=True)
        self.thread.start()
        self.addCleanup(self.thread.join, 5)

    def _answer_late(self) -> None:
        connection, _ = self.listener.accept()
        with connection:
            while connection.recv(65536):
                pass
            time.sleep(LATE_SECONDS)
            with suppress(OSError):  # the client has given up, as one test wants
                connection.sendall(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 2\r\n\r\n{}")

    def test_send_takes_an_answer_that_comes_after_the_trickle_deadline(self) -> None:
        with patch.object(late_body, "DEADLINE_SECONDS", SHORT_SECONDS):
            answer = late_body.send(self.port, "POST", "/", body=b"{}")
        self.assertEqual((answer.status, answer.body), (403, b"{}"))
        self.assertGreaterEqual(answer.elapsed, LATE_SECONDS)

    def test_send_reads_the_answer_of_a_server_that_has_closed_already(self) -> None:
        real = socket.socket.shutdown

        def refuse(code: int):
            def shutdown(client: socket.socket, how: int) -> None:
                real(client, how)
                raise OSError(code, "refused")

            return patch.object(socket.socket, "shutdown", shutdown)

        with refuse(errno.ENOTCONN):
            answer = late_body.send(self.port, "POST", "/", body=b"{}")
        self.assertEqual((answer.status, answer.body), (403, b"{}"))

    def test_send_hides_no_other_error_of_the_shutdown(self) -> None:
        refused = patch.object(
            socket.socket, "shutdown", side_effect=OSError(errno.ECONNRESET, "reset")
        )
        with refused, self.assertRaises(ConnectionResetError):
            late_body.send(self.port, "POST", "/", body=b"{}")

    def test_send_still_gives_up_after_the_request_timeout(self) -> None:
        with (
            patch.object(late_body, "REQUEST_TIMEOUT", SHORT_SECONDS),
            self.assertRaises(TimeoutError),
        ):
            late_body.send(self.port, "POST", "/", body=b"{}")


class BoundsTests(unittest.TestCase):
    def test_the_two_bounds_are_the_ones_they_are_meant_to_be(self) -> None:
        self.assertEqual(late_body.REQUEST_TIMEOUT, REQUEST_TIMEOUT)
        deadline = inspect.signature(late_body.trickle).parameters["deadline"].default
        self.assertEqual(deadline, 5.0)


if __name__ == "__main__":
    unittest.main()
