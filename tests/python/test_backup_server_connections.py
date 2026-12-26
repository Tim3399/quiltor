"""T-609: the backup server gives a connection slot back once.

Ctrl+C that lands while the accepting thread starts a handler thread must end the server: a
second release of the slot raised a ValueError in place of the KeyboardInterrupt.
"""

from __future__ import annotations

import os
import re
import socket
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import _isolation  # noqa: F401

from tests.python.module_loader import load_module_from_path
from tests.python.request_timeout import REQUEST_TIMEOUT
from tests.python.test_audit268_backupserver_support import PUBLIC_URL, REFERENCE_SERVER

REPO_ROOT = Path(__file__).resolve().parents[2]

# The real server and its main(), with one interrupt where the accept thread starts the first
# handler thread, after that thread has finished. It takes a free port itself and reports it
# once it listens.
INTERRUPTED_SERVER = """
import sys, threading
from pathlib import Path
sys.path.insert(0, str(Path.cwd()))
from tests.python.module_loader import load_module_from_path
server = load_module_from_path("quiltor_backup_interrupted", Path(sys.argv[1]))
start = threading.Thread.start
listen = server.Server.server_activate

def listen_and_report(httpd):
    listen(httpd)
    print(f"test-port {httpd.server_address[1]}", flush=True)

def interrupted(thread):
    start(thread)
    if "process_request_thread" in thread.name:
        thread.join(timeout=10)
        threading.Thread.start = start
        raise KeyboardInterrupt

server.Server.server_activate = listen_and_report
threading.Thread.start = interrupted
sys.argv = ["server.py", "--port", "0"]
server.main()
"""


class ProbeHandler(socketserver.BaseRequestHandler):
    def handle(self) -> None:
        pass


class InterruptedAcceptTests(unittest.TestCase):
    def setUp(self) -> None:
        self.server = load_module_from_path("quiltor_backup_connections", REFERENCE_SERVER)

    def accept_one(self, started, raised: BaseException, expected: type[BaseException]):
        """Accept one request whose thread start ends in `raised`; `started` runs the start."""
        httpd = self.server.Server(("127.0.0.1", 0), ProbeHandler)
        self.addCleanup(httpd.server_close)
        # One slot is in use elsewhere: a second release would not raise, it would free it.
        self.assertTrue(httpd._thread_slots.acquire(blocking=False))
        before = httpd._thread_slots._value
        request, client = socket.socketpair()
        self.addCleanup(request.close)
        client.close()
        start = threading.Thread.start

        def interrupted(thread: threading.Thread) -> None:
            started(start, thread)
            raise raised

        # Caught whole: unittest lets a KeyboardInterrupt end the run instead of the test.
        outcome = None
        with patch.object(threading.Thread, "start", interrupted):
            try:
                httpd.process_request(request, ("127.0.0.1", 1))
            except BaseException as error:
                outcome = type(error)
        self.assertIs(outcome, expected)
        self.assertEqual(httpd._thread_slots._value, before)

    @staticmethod
    def finished(start, thread: threading.Thread) -> None:
        start(thread)
        thread.join(timeout=10)

    @staticmethod
    def never(start, thread: threading.Thread) -> None:
        pass

    def test_an_interrupt_after_the_handler_thread_finished_releases_the_slot_once(self):
        self.accept_one(self.finished, KeyboardInterrupt(), KeyboardInterrupt)

    def test_an_interrupt_before_the_handler_thread_started_releases_the_slot(self):
        self.accept_one(self.never, KeyboardInterrupt(), KeyboardInterrupt)

    def test_an_interrupt_that_became_a_lock_error_still_ends_the_server(self):
        error = RuntimeError("release unlocked lock")
        error.__context__ = KeyboardInterrupt()
        self.accept_one(self.finished, error, KeyboardInterrupt)

    def test_a_failed_thread_start_releases_the_slot_and_stays_an_error(self):
        self.accept_one(self.never, RuntimeError("can't start new thread"), RuntimeError)


class InterruptedServerTests(unittest.TestCase):
    def test_an_interrupt_in_the_accept_path_ends_the_server_with_its_stop_line(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name).resolve()
        kept = {k: v for k, v in os.environ.items() if not k.startswith("QUILTOR_")}
        environment = {
            **kept,
            "PYTHONPATH": str(REPO_ROOT / "src"),
            "PYTHONUNBUFFERED": "1",
            "QUILTOR_BACKUP_ROOT": str(root / "served"),
            # Never contacted: the one request carries no token.
            "QUILTOR_BACKUP_OIDC_ISSUER": "http://127.0.0.1:1",
            "QUILTOR_BACKUP_OIDC_CLIENT_ID": "quiltor-backup-server",
            "QUILTOR_BACKUP_OIDC_CLIENT_SECRET": "not-a-real-secret",
            "QUILTOR_BACKUP_PUBLIC_URL": PUBLIC_URL,
            "QUILTOR_BACKUP_OIDC_ALLOW_INSECURE_LOOPBACK": "1",
        }
        log = root / "server.log"
        with log.open("wb") as output:
            process = subprocess.Popen(
                [sys.executable, "-c", INTERRUPTED_SERVER, str(REFERENCE_SERVER)],
                cwd=REPO_ROOT,
                env=environment,
                stdout=output,
                stderr=subprocess.STDOUT,
            )
        try:
            self.send_one_request(self.reported_port(process, log))
            try:
                code = process.wait(timeout=20)
            except subprocess.TimeoutExpired:
                self.fail("the interrupt was swallowed:\n" + log.read_text(errors="replace"))
            text = log.read_text(errors="replace")
            self.assertEqual(code, 0, text)
            self.assertIn("Stopped.", text)
        finally:
            process.kill()
            process.wait(timeout=20)

    def reported_port(self, process: subprocess.Popen, log: Path) -> int:
        """The port this server listens on, as it says so itself."""
        deadline = time.monotonic() + 30
        while True:
            ended = process.poll() is not None
            text = log.read_text(errors="replace")
            if found := re.search(r"test-port (\d+)\n", text):
                return int(found[1])
            if ended or time.monotonic() > deadline:
                self.fail("the server never listened: " + text)
            time.sleep(0.01)

    def send_one_request(self, port: int) -> None:
        with socket.create_connection(("127.0.0.1", port), timeout=REQUEST_TIMEOUT) as client:
            client.sendall(b"GET /v1/account HTTP/1.0\r\n\r\n")
            client.recv(200)


if __name__ == "__main__":
    unittest.main()
