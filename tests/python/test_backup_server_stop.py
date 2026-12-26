"""T-601: Ctrl+C and SIGTERM (`docker stop`) end the backup server in order."""

from __future__ import annotations

import contextlib
import hashlib
import http.client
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
from unittest.mock import patch

import _isolation  # noqa: F401

from tests.python.module_loader import load_module_from_path
from tests.python.test_audit268_backupserver_support import (
    PUBLIC_URL,
    REFERENCE_SERVER,
    ScriptedIssuer,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
STOP_SIGNALS = (signal.SIGINT, signal.SIGTERM)
STOPPED_RUNS = 20
# From the signal to the exit. `docker stop` kills after 10 s.
STOP_SECONDS = 9

# The real server and its main() on a free port that it reports itself. A test run started as
# a background job hands down an ignored SIGINT.
SERVE = """
import signal, sys
from pathlib import Path
signal.signal(signal.SIGINT, signal.default_int_handler)
sys.path.insert(0, str(Path.cwd()))
from tests.python.module_loader import load_module_from_path
server = load_module_from_path("quiltor_backup_stopped", Path(sys.argv[1]))
listen = server.Server.server_activate

def listen_and_report(httpd):
    listen(httpd)
    print(f"test-port {httpd.server_address[1]}", flush=True)

server.Server.server_activate = listen_and_report
sys.argv = ["server.py", "--port", "0"]
"""
SIGNAL_DURING_THE_START = (
    SERVE
    + """
sweep = server._sweep_at_start

def signalled():
    signal.raise_signal(signal.SIGTERM)
    sweep()

server._sweep_at_start = signalled
"""
)


class ProbeHandler(socketserver.BaseRequestHandler):
    def handle(self) -> None:
        pass


@unittest.skipIf(os.name == "nt", "Windows cannot send these signals to another process")
class StoppedServerTests(unittest.TestCase):
    """A real server process; only the process this test started is ever signalled."""

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.folder = Path(temporary.name).resolve()
        self.root = self.folder / "served"
        self.log = self.folder / "server.log"
        self.issuer = ScriptedIssuer().start()
        self.addCleanup(self.issuer.stop)
        self.issuer.grant("token-a")

    def spawn(self, code: str = SERVE) -> subprocess.Popen[bytes]:
        kept = {k: v for k, v in os.environ.items() if not k.startswith("QUILTOR_")}
        environment = {
            **kept,
            "PYTHONPATH": str(REPO_ROOT / "src"),
            "PYTHONUNBUFFERED": "1",
            "QUILTOR_BACKUP_ROOT": str(self.root),
            "QUILTOR_BACKUP_OIDC_ISSUER": self.issuer.url,
            "QUILTOR_BACKUP_OIDC_CLIENT_ID": "quiltor-backup-server",
            "QUILTOR_BACKUP_OIDC_CLIENT_SECRET": "not-a-real-secret",
            "QUILTOR_BACKUP_PUBLIC_URL": PUBLIC_URL,
            "QUILTOR_BACKUP_OIDC_ALLOW_INSECURE_LOOPBACK": "1",
        }
        with self.log.open("wb") as output:
            process = subprocess.Popen(
                [sys.executable, "-c", code + "\nserver.main()\n", str(REFERENCE_SERVER)],
                cwd=REPO_ROOT,
                env=environment,
                stdout=output,
                stderr=subprocess.STDOUT,
            )
        self.addCleanup(process.wait, 20)
        self.addCleanup(process.kill)
        return process

    def text(self) -> str:
        return self.log.read_text(errors="replace")

    def start(self) -> tuple[subprocess.Popen[bytes], int]:
        process = self.spawn()
        deadline = time.monotonic() + 60
        while True:
            ended = process.poll() is not None
            if found := re.search(r"test-port (\d+)\n", self.text()):
                return process, int(found[1])
            if ended or time.monotonic() > deadline:
                self.fail("the server never listened:\n" + self.text())
            time.sleep(0.01)

    def assert_stopped(self, process: subprocess.Popen[bytes], signalled: float) -> None:
        try:
            code = process.wait(timeout=20)
        except subprocess.TimeoutExpired:
            self.fail("the stop signal was swallowed:\n" + self.text()[-4000:])
        seconds = time.monotonic() - signalled
        self.assertEqual(code, 0, self.text()[-4000:])
        self.assertLess(seconds, STOP_SECONDS, "the stop is too slow for `docker stop`")
        self.assertIn("Stopped.", self.text())
        self.assertNotIn("Traceback", self.text())

    def stop_a_busy_server(self, number: signal.Signals) -> None:
        process, port = self.start()
        done = threading.Event()
        answered = threading.Semaphore(0)

        def busy_client() -> None:
            while not done.is_set():
                connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                try:
                    connection.request("GET", "/v1/account")
                    connection.getresponse().read()
                    answered.release()
                except (OSError, http.client.HTTPException):
                    time.sleep(0.01)
                finally:
                    connection.close()

        clients = [threading.Thread(target=busy_client, daemon=True) for _ in range(2)]
        try:
            for client in clients:
                client.start()
            self.assertTrue(answered.acquire(timeout=60), self.text())
            time.sleep(random.uniform(0.02, 0.2))
            signalled = time.monotonic()
            process.send_signal(number)
            self.assert_stopped(process, signalled)
        finally:
            done.set()
            process.kill()
            for client in clients:
                client.join(timeout=10)

    def test_a_stop_signal_ends_a_server_that_is_busy_accepting_requests(self):
        for number in STOP_SIGNALS:
            for run in range(STOPPED_RUNS):
                with self.subTest(signal=number.name, run=run):
                    self.stop_a_busy_server(number)

    def test_a_stop_signal_during_the_start_ends_the_server(self):
        signalled = time.monotonic()
        self.assert_stopped(self.spawn(SIGNAL_DURING_THE_START), signalled)

    def staged(self) -> list[Path]:
        return list(self.root.rglob(".quiltor-upload-*"))

    def begin_upload(self, port: int, payload: bytes, sent: int) -> tuple[socket.socket, Path]:
        """Send the head and `sent` bytes; returns once they reached the staging file."""
        digest = hashlib.sha256(payload).hexdigest()
        client = socket.create_connection(("127.0.0.1", port), timeout=20)
        self.addCleanup(client.close)
        head = (
            f"PUT /v1/worlds/world-1/blobs/{digest} HTTP/1.1\r\nHost: x\r\n"
            f"Authorization: Bearer token-a\r\nContent-Length: {len(payload)}\r\n\r\n"
        )
        client.sendall(head.encode() + payload[:sent])
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            if any(path.stat().st_size > 0 for path in self.staged()):
                return client, Path("world-1", "blobs", digest)
            time.sleep(0.02)
        self.fail("the upload never reached its staging file:\n" + self.text())

    def test_an_upload_that_stands_still_leaves_nothing_behind(self):
        process, port = self.start()
        self.begin_upload(port, b"z" * 500_000, 400_000)
        signalled = time.monotonic()
        process.send_signal(signal.SIGTERM)
        self.assert_stopped(process, signalled)
        self.assertEqual([path for path in self.root.rglob("blobs/*")], [])

    def test_an_upload_that_ends_soon_after_the_signal_is_stored_in_full(self):
        process, port = self.start()
        payload = random.Random(601).randbytes(500_000)
        client, name = self.begin_upload(port, payload, 400_000)
        signalled = time.monotonic()
        process.send_signal(signal.SIGTERM)
        # Longer than the serving loop needs to notice the signal.
        time.sleep(1.5)
        with contextlib.suppress(OSError):
            client.sendall(payload[400_000:])
        self.assert_stopped(process, signalled)
        self.assertEqual(self.staged(), [])
        stored = list(self.root.rglob(str(name)))
        self.assertEqual([path.read_bytes() == payload for path in stored], [True])


class SignalInTheAcceptPathTests(unittest.TestCase):
    def setUp(self) -> None:
        self.server = load_module_from_path("quiltor_backup_signals", REFERENCE_SERVER)

    def accept_with_signal(self, httpd, number: int, opcode: int) -> bool:
        """Accept one request and raise `number` before that opcode; False if there is none."""
        client = socket.create_connection(httpd.server_address, timeout=10)
        self.addCleanup(client.close)
        seen = 0
        raised = handler_raised = ended = False

        def trace(frame, event, _argument):
            nonlocal seen, raised, handler_raised
            frame.f_trace_opcodes = True
            if event == "opcode" and not raised:
                if seen == opcode:
                    raised = True
                    try:
                        signal.raise_signal(number)
                    except KeyboardInterrupt:
                        handler_raised = True
                seen += 1
            return trace

        httpd.stop.asked = False
        try:
            # CPython 3.12 sends opcode events only if a frame asked for them already.
            sys._getframe().f_trace_opcodes = True
            sys.settrace(trace)
            try:
                httpd._handle_request_noblock()
            finally:
                sys.settrace(None)
            httpd.service_actions()
        except KeyboardInterrupt:
            ended = True
        client.close()
        self.assertFalse(handler_raised, f"the handler raised before opcode {opcode}")
        self.assertEqual(ended, raised, f"the signal before opcode {opcode} was lost")
        return raised

    def test_a_stop_signal_before_any_opcode_of_an_accept_ends_the_server(self):
        """The weak reference callback that forgets a finished thread included (F-609s1-1)."""
        start = threading.Thread.start

        def start_and_finish(thread: threading.Thread) -> None:
            start(thread)
            thread.join(timeout=10)

        unhandled: list[int] = []
        for number in STOP_SIGNALS:
            # Below the server's handler; the default action of SIGTERM would end the run.
            previous = signal.signal(number, lambda received, _frame: unhandled.append(received))
            try:
                with (
                    self.subTest(signal=number.name),
                    self.server.Server(("127.0.0.1", 0), ProbeHandler) as httpd,
                    patch.object(threading.Thread, "start", start_and_finish),
                    self.server._stop_on_signals() as stop,
                ):
                    httpd.stop = stop
                    opcode = 0
                    while self.accept_with_signal(httpd, number, opcode):
                        opcode += 1
                    self.assertGreater(opcode, 100, "the accept path was not traced")
            finally:
                signal.signal(number, previous)
        self.assertEqual(unhandled, [], "the server installed no handler for the signal")


if __name__ == "__main__":
    unittest.main()
