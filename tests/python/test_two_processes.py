"""Two real Quiltor processes on one data folder (T-437, D-335).

Every server is a process of its own on a free port, with a data folder that is thrown away.
It is ended only through the handle it was started with.
"""

from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from contextlib import suppress
from pathlib import Path
from typing import Any
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.bootstrap.application import build_identity
from quiltor.hosts.desktop import app as desktop_app
from quiltor.hosts.web import server as web_server
from quiltor.infrastructure.platform import process_presence as presence
from quiltor.infrastructure.platform.directories import AppDirectories
from tests.python.narrowing import present
from tests.python.request_timeout import REQUEST_TIMEOUT

ROOT = Path(__file__).resolve().parents[2]

# `stop` on stdin is what Ctrl+C is in a terminal: KeyboardInterrupt on the main thread.
SERVER = """
import _thread, sys, threading
def stop():
    if sys.stdin.readline().strip() == "stop":
        _thread.interrupt_main()
threading.Thread(target=stop, daemon=True).start()
from quiltor.hosts.web import server
server.run(port=int(sys.argv[1]), no_open=True)
"""

# The same on a file system whose locks answer with an error.
WITHOUT_LOCKS = (
    """
import errno
from quiltor.infrastructure.platform import process_presence
def refuse(_descriptor):
    raise OSError(errno.ENOLCK, "no locks")
process_presence._try_lock = refuse
process_presence._wait_for_lock.__defaults__ = (refuse,)
"""
    + SERVER
)

HOLD_START_LOCK = """
import sys, time
from pathlib import Path
from quiltor.infrastructure.platform.process_presence import start_lock
with start_lock(Path(sys.argv[1])) as held:
    print(held, flush=True)
    time.sleep(120)
"""


def free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


class Running:
    def __init__(self, case: TwoProcessTestCase, port: int, code: str) -> None:
        self.port = port
        self.log = case.root / f"log-{time.monotonic_ns()}.txt"
        with self.log.open("wb") as log:
            self.process = subprocess.Popen(
                [sys.executable, "-c", code, str(port)],
                cwd=ROOT,
                env=case.environment(),
                stdin=subprocess.PIPE,
                stdout=log,
                stderr=subprocess.STDOUT,
                text=True,
            )
        case.processes.append(self.process)

    def up(self, seconds: float = 60) -> bool:
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline and self.process.poll() is None:
            try:
                with urllib.request.urlopen(
                    f"http://127.0.0.1:{self.port}/api/version", timeout=2
                ) as answer:
                    return answer.status == 200
            except OSError:
                time.sleep(0.05)
        return False

    def crash(self) -> None:
        self.process.kill()
        self.process.wait(timeout=20)

    def stop(self) -> None:
        assert self.process.stdin is not None
        self.process.stdin.write("stop\n")
        self.process.stdin.flush()
        self.process.wait(timeout=30)

    def terminate(self) -> float:
        """Send what `docker stop` sends; say how many seconds the exit took."""
        signalled = time.monotonic()
        self.process.terminate()
        self.process.wait(timeout=30)
        return time.monotonic() - signalled

    def text(self) -> str:
        return self.log.read_text(encoding="utf-8", errors="replace")

    def call(self, path: str, body: Any = None) -> tuple[int, dict[str, Any]]:
        request = urllib.request.Request(
            f"http://127.0.0.1:{self.port}{path}",
            None if body is None else json.dumps(body).encode(),
            {"Content-Type": "application/json", "Idempotency-Key": f"k-{time.monotonic_ns()}"},
        )
        try:
            with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT) as answer:
                return answer.status, json.loads(answer.read() or b"{}")
        except urllib.error.HTTPError as error:
            with error:
                return error.code, json.loads(error.read() or b"{}")

    def world(self) -> str:
        _, body = self.call("/api/worlds/create", {"title": "Welt", "backupUrl": ""})
        return body["world"]["id"]

    def submit(self, world: str) -> tuple[int, dict[str, Any]]:
        return self.call(
            "/api/assistant/jobs",
            {"worldId": world, "question": "Wer ist das?", "engine": {"kind": "webllm"}},
        )

    def running_job(self, world: str) -> tuple[str, dict[str, Any]]:
        """A client job whose first call this test's browser has picked up."""
        job = self.submit(world)[1]["job"]["id"]
        for _ in range(4):
            status, body = self.call(f"/api/assistant/relay/next?job={job}&world={world}&runner=r")
            if status == 200:
                return job, body["request"]
        raise AssertionError("no call was handed out")

    def state(self, world: str, job: str) -> tuple[str, str]:
        body = self.call(f"/api/assistant/job?id={job}&world={world}")[1]["job"]
        return body["status"], body.get("errorType") or ""

    def answer(self, world: str, request: dict[str, Any]) -> int:
        content = json.dumps({"message": "x", "citations": [], "proposals": []})
        return self.call(
            f"/api/assistant/relay/answer?world={world}",
            {
                "ticket": request["ticket"],
                "seq": request["seq"],
                "output": {"content": content, "finishReason": "stop"},
            },
        )[0]


class TwoProcessTestCase(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.home = self.root / "home"
        # A start sweeps restore folders in the temp: this one, not the machine's (F-473-2).
        self.temp = self.root / "tmp"
        self.temp.mkdir()
        self.processes: list[subprocess.Popen[str]] = []
        self.addCleanup(self._end_all)

    def _end_all(self) -> None:
        for process in self.processes:
            process.kill()
            process.wait(timeout=20)
            for pipe in (process.stdin, process.stdout):
                if pipe is not None:
                    with suppress(OSError):
                        pipe.close()

    def environment(self) -> dict[str, str]:
        return {
            **os.environ,
            "QUILTOR_HOME": str(self.home),
            "QUILTOR_DATA_DIR": str(self.home / "data"),
            "QUILTOR_CREDENTIAL_BACKEND": "memory",
            "PYTHONPATH": str(ROOT / "src"),
            "PYTHONUNBUFFERED": "1",
            "PYTHONUTF8": "1",
            "TMP": str(self.temp),
            "TEMP": str(self.temp),
            "TMPDIR": str(self.temp),
        }

    def start(self, port: int | None = None, *, code: str = SERVER) -> Running:
        return Running(self, free_port() if port is None else port, code)

    def started(self, port: int | None = None, *, code: str = SERVER) -> Running:
        running = self.start(port, code=code)
        self.assertTrue(running.up(), running.text())
        return running

    def presence_files(self) -> list[str]:
        folder = self.home / "data" / presence.DIRECTORY
        return [p.name for p in folder.glob("*.lock") if p.name != "start.lock"]


class OneProcessTests(TwoProcessTestCase):
    def test_after_a_hard_end_the_immediate_restart_frees_the_job(self):
        port = free_port()
        server = self.started(port)
        world = server.world()
        for _ in range(3):
            job, _ = server.running_job(world)
            self.assertEqual(server.state(world, job)[0], "running")
            server.crash()
            server = self.started(port)
            self.assertEqual(server.state(world, job), ("failed", "client_unavailable"))
            self.assertEqual(len(self.presence_files()), 1)
            # The account is free again at once.
            status, body = server.submit(world)
            self.assertEqual(status, 202, body)
            server.crash()
            server = self.started(port)

    def test_without_locks_the_restart_recovers_as_before(self):
        server = self.started(code=WITHOUT_LOCKS)
        world = server.world()
        job, _ = server.running_job(world)
        server.crash()
        server = self.started(code=WITHOUT_LOCKS)
        self.assertEqual(server.state(world, job), ("failed", "client_unavailable"))

    def test_an_orderly_end_frees_the_running_job_and_the_presence(self):
        server = self.started()
        world = server.world()
        job, _ = server.running_job(world)
        server.stop()
        self.assertEqual(server.process.returncode, 0, server.text())
        self.assertEqual(self.presence_files(), [])
        server = self.started()
        # The closed runtime ended it, as before: not the restart.
        self.assertEqual(server.state(world, job), ("failed", "runtime_unavailable"))

    @unittest.skipIf(os.name == "nt", "Windows has no SIGTERM to send: terminate() is a hard end")
    def test_sigterm_ends_as_orderly_as_ctrl_c(self):
        server = self.started()
        world = server.world()
        job, _ = server.running_job(world)
        seconds = server.terminate()
        self.assertEqual(server.process.returncode, 0, server.text())
        # `docker stop` kills after 10 s; this stop, with a running job, was measured at
        # 0.58 s and at up to 1.89 s under load. Half the grace period does not flake and
        # turns red well before Docker would kill.
        self.assertLess(seconds, 5, "the stop is too slow for `docker stop`")
        self.assertIn("Stopped.", server.text())
        self.assertEqual(self.presence_files(), [])
        server = self.started()
        self.assertEqual(server.state(world, job), ("failed", "runtime_unavailable"))


class NeighbourTests(TwoProcessTestCase):
    def test_a_second_start_leaves_the_running_job_alone(self):
        first = self.started()
        world = first.world()
        job, request = first.running_job(world)
        second = self.started()
        self.assertEqual(first.state(world, job)[0], "running")
        self.assertEqual(second.state(world, job)[0], "running")
        self.assertEqual(first.answer(world, request), 200)

    def test_the_price_a_crashed_neighbours_job_stays_until_one_starts_alone(self):
        first = self.started()
        world = first.world()
        job, _ = first.running_job(world)
        second = self.started()
        first.crash()
        self.assertEqual(second.state(world, job)[0], "running")
        self.assertEqual(second.submit(world)[0], 429)
        second.crash()
        alone = self.started()
        self.assertEqual(alone.state(world, job), ("failed", "client_unavailable"))

    def test_an_orderly_end_beside_a_neighbour_frees_only_its_own_job(self):
        first = self.started()
        world = first.world()
        job, _ = first.running_job(world)
        second = self.started()
        second.stop()
        self.assertEqual(first.state(world, job)[0], "running")
        third = self.started()
        first.stop()
        self.assertEqual(third.state(world, job)[0], "failed")
        self.assertEqual(third.submit(world)[0], 202)

    def test_an_answer_to_a_job_another_process_ended_is_410_and_never_429(self):
        first = self.started()
        world = first.world()
        job, request = first.running_job(world)
        # What an older version beside does when it starts; it knows no presence.
        from quiltor.infrastructure.persistence.assistant_jobs import AssistantJobStore

        AssistantJobStore(self.home / "data" / "assistant-jobs.sqlite3").recover_interrupted()
        self.assertEqual(first.state(world, job)[0], "failed")
        self.assertEqual([first.answer(world, request) for _ in range(7)], [410] * 7)


class StartTests(TwoProcessTestCase):
    def test_four_first_starts_at_once_all_answer(self):
        for round_number in range(3):
            self.home = self.root / f"home-{round_number}"
            servers = [self.start() for _ in range(4)]
            for server in servers:
                self.assertTrue(server.up(), server.text())
            # Nobody found the start lock held too long: each announced itself.
            self.assertEqual(len(self.presence_files()), 4)
            for server in servers:
                server.crash()

    def test_a_taken_port_is_refused_and_no_job_is_touched(self):
        port = free_port()
        server = self.started(port)
        world = server.world()
        job, _ = server.running_job(world)
        server.crash()
        with socket.socket() as taken:
            if os.name != "nt":
                # The crashed server's connections may linger in TIME_WAIT, which refuses a bind
                # without it. A listening socket still refuses the next server. On Windows the
                # option would let that server share the port.
                taken.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            taken.bind(("127.0.0.1", port))
            taken.listen()
            refused = self.start(port)
            self.assertEqual(refused.process.wait(timeout=60), 1, refused.text())
        self.assertIn(f"Port {port} is unavailable", refused.text())
        from quiltor.infrastructure.persistence.assistant_jobs import AssistantJobStore

        store = AssistantJobStore(self.home / "data" / "assistant-jobs.sqlite3")
        with store._connection() as database:
            row = database.execute("SELECT status FROM assistant_jobs WHERE id=?", (job,))
            self.assertEqual(row.fetchone()["status"], "running")
        # The port is free again at once, and the presence of the refused start is gone.
        server = self.started(port)
        self.assertEqual(server.state(world, job), ("failed", "client_unavailable"))

    def test_two_servers_never_share_a_port(self):
        first = self.started()
        self.home = self.root / "another"
        second = self.start(first.port)
        self.assertEqual(second.process.wait(timeout=60), 1, second.text())

    def test_a_start_lock_held_by_a_hanging_process_delays_the_start_only(self):
        server = self.started()
        world = server.world()
        job, _ = server.running_job(world)
        server.crash()
        holder = subprocess.Popen(
            [sys.executable, "-c", HOLD_START_LOCK, str(self.home / "data")],
            cwd=ROOT,
            env=self.environment(),
            stdout=subprocess.PIPE,
            text=True,
        )
        self.processes.append(holder)
        assert holder.stdout is not None
        self.assertEqual(holder.stdout.readline().strip(), "True")
        before = self.presence_files()
        server = self.started()
        self.assertEqual(server.text().count('"startup.lock_timeout"'), 2, server.text())
        # It made no file of its own, and somebody is there: nothing was recovered.
        self.assertEqual(self.presence_files(), before)
        self.assertEqual(server.state(world, job)[0], "running")


class DesktopTests(TwoProcessTestCase):
    def test_the_desktop_takes_the_next_port_when_the_first_is_taken_meanwhile(self):
        directories = AppDirectories(
            data=self.home / "data",
            config=self.home / "config",
            cache=self.home / "cache",
            models=self.home / "models",
            logs=self.home / "logs",
            temp=self.home / "tmp",
        )
        real = desktop_app._free_port
        with (
            socket.socket() as taken,
            patch.dict(os.environ, {"QUILTOR_HOST": "127.0.0.1"}),
            # The start would sweep the real system temp (F-473-2).
            patch("quiltor.bootstrap.web.start_restore_sweep"),
        ):
            taken.bind(("127.0.0.1", 0))
            taken.listen()
            occupied = taken.getsockname()[1]
            with patch.object(
                desktop_app,
                "_free_port",
                lambda preferred=None: occupied if preferred is None else real(preferred),
            ):
                application, port = desktop_app._start_server(
                    web_server,
                    lambda: web_server.build_web_application(
                        identity=build_identity(False), app_directories=directories
                    ),
                )
        self.addCleanup(application.close)
        self.assertNotEqual(port, occupied)
        with urllib.request.urlopen(
            f"http://127.0.0.1:{port}/api/version", timeout=REQUEST_TIMEOUT
        ) as answer:
            self.assertEqual(answer.status, 200)
        joined = present(application.presence)
        self.assertEqual(joined.state, presence.ALONE)


if __name__ == "__main__":
    unittest.main()
