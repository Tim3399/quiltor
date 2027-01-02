"""Jobs a process left running when it ended beside a living neighbour (T-453).

The store and the runner directly, and real processes on one data folder: a "claimer" stands in
for a neighbour that runs a server job (no server model exists in the tests), and is ended
through the handle it was started with.
"""

from __future__ import annotations

import json
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from contextlib import closing
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.infrastructure.persistence.assistant_jobs import AssistantJobStore
from quiltor.infrastructure.platform import process_presence as presence
from quiltor.infrastructure.platform.process_presence import ProcessPresence, start_lock
from quiltor.modules.assistant.jobs import LOOK_FOR_ENDED_SECONDS, AssistantJobRunner
from tests.python.narrowing import present
from tests.python.test_two_processes import HOLD_START_LOCK, ROOT, TwoProcessTestCase

WORLD = "w" * 32

# A neighbour that joins like a server and claims one server job, then waits to be killed.
CLAIMER = """
import sys, time
from pathlib import Path
from quiltor.infrastructure.platform.process_presence import ProcessPresence, start_lock
from quiltor.infrastructure.persistence.assistant_jobs import AssistantJobStore
data = Path(sys.argv[1])
with start_lock(data) as held:
    me = ProcessPresence(data)
    me.join(held)
store = AssistantJobStore(data / "assistant-jobs.sqlite3")
store.runner = me.name
store.submit(owner_sub="konto-a", world_id="WORLD_ID", idempotency_key="k-" + sys.argv[2],
             intent={"q": sys.argv[2]}, execution={})
job = store.claim_next_server()
print(job["id"], me.name, flush=True)
time.sleep(600)
""".replace("WORLD_ID", WORLD)

# A neighbour that joins like a server and holds a port, and does nothing else.
PORT_HOLDER = """
import socket, sys, time
from pathlib import Path
from quiltor.infrastructure.platform.process_presence import ProcessPresence, start_lock
data = Path(sys.argv[1])
with start_lock(data) as held:
    me = ProcessPresence(data)
    me.join(held)
server = socket.socket()
server.bind(("127.0.0.1", 0))
server.listen()
print(server.getsockname()[1], flush=True)
time.sleep(600)
"""


def row(store: AssistantJobStore, job_id: str) -> dict[str, Any]:
    with store._connection() as conn:
        found = conn.execute("SELECT * FROM assistant_jobs WHERE id=?", (job_id,)).fetchone()
    return dict(found)


class StoreTests(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "jobs.sqlite3"
        self.store = AssistantJobStore(self.path)

    def claimed(self, runner: str = "a" * 32, *, engine: str = "server", key: str = "k") -> str:
        self.store.submit(
            owner_sub="konto",
            world_id=WORLD,
            idempotency_key=key,
            intent={"q": key},
            execution={},
            engine_kind=engine,
        )
        self.store.runner = runner
        claim = self.store.claim_next_server if engine == "server" else self.store.claim_next_client
        return present(claim())["id"]

    def test_a_claim_names_its_process_and_moment(self):
        job = self.claimed()
        found = row(self.store, job)
        self.assertEqual(found["runner"], "a" * 32)
        self.assertEqual(found["runner_started_at"], found["started_at"])

    def test_a_process_without_a_file_names_none(self):
        job = self.claimed(runner="")
        self.assertEqual(row(self.store, job)["runner"], "")
        self.assertEqual(self.store.release_runner(""), 0)
        self.assertEqual(row(self.store, job)["status"], "running")

    def test_a_server_job_runs_once_more_then_fails(self):
        job = self.claimed()
        self.assertEqual(self.store.release_runner("a" * 32), 1)
        found = row(self.store, job)
        self.assertEqual((found["status"], found["replays"], found["runner"]), ("queued", 1, ""))
        self.store.runner = "b" * 32
        present(self.store.claim_next_server())
        self.assertEqual(self.store.release_runner("b" * 32), 1)
        found = row(self.store, job)
        self.assertEqual((found["status"], found["error_type"]), ("failed", "runtime_unavailable"))

    def test_a_client_job_of_an_ended_process_fails(self):
        job = self.claimed(engine="webllm")
        self.store.release_runner("a" * 32)
        found = row(self.store, job)
        self.assertEqual((found["status"], found["error_type"]), ("failed", "client_unavailable"))

    def test_a_cancelled_job_ends_cancelled(self):
        job = self.claimed()
        self.store.cancel(job, "konto", WORLD)
        self.store.release_runner("a" * 32)
        self.assertEqual(row(self.store, job)["status"], "cancelled")

    def test_a_job_of_another_process_stays(self):
        job = self.claimed()
        self.assertEqual(self.store.release_runner("b" * 32), 0)
        self.assertEqual(row(self.store, job)["status"], "running")

    def test_a_row_an_older_version_claimed_again_stays(self):
        # The older version recovered it and claimed it anew: started_at is new, runner is not.
        job = self.claimed()
        with self.store._connection() as conn:
            conn.execute(
                "UPDATE assistant_jobs SET started_at='2099-01-01T00:00:00+00:00' WHERE id=?",
                (job,),
            )
        self.assertEqual(self.store.release_runner("a" * 32), 0)
        self.assertEqual(row(self.store, job)["status"], "running")

    def test_two_neighbours_releasing_at_once_release_once(self):
        job = self.claimed()
        counts = [AssistantJobStore(self.path).release_runner("a" * 32) for _ in range(2)]
        self.assertEqual(counts, [1, 0])
        self.assertEqual(row(self.store, job)["replays"], 1)

    def test_alone_a_start_recovers_without_a_limit(self):
        job = self.claimed()
        with self.store._connection() as conn:
            conn.execute("UPDATE assistant_jobs SET replays=5 WHERE id=?", (job,))
        self.store.recover_interrupted()
        found = row(self.store, job)
        self.assertEqual((found["status"], found["replays"]), ("queued", 5))

    def test_a_result_for_a_claim_that_is_no_longer_the_jobs_is_not_written(self):
        job = self.claimed()
        claimed_at = row(self.store, job)["started_at"]
        self.store.release_runner("a" * 32)
        self.assertIsNone(self.store.finish_success(job, {"ok": True}, "i", claimed_at=claimed_at))
        self.assertIsNone(
            self.store.finish_failure(job, "x", "assistant_error", 503, claimed_at=claimed_at)
        )
        self.assertEqual(row(self.store, job)["status"], "queued")
        # The claim that is the job's now writes.
        present(self.store.claim_next_server())
        now = row(self.store, job)["started_at"]
        # Running again, but under another claim: the old one still does not write.
        self.assertNotEqual(now, claimed_at)
        self.assertIsNone(self.store.finish_success(job, {"ok": True}, "i", claimed_at=claimed_at))
        self.assertEqual(row(self.store, job)["status"], "running")
        self.assertIsNotNone(self.store.finish_success(job, {"ok": True}, "i", claimed_at=now))
        self.assertEqual(row(self.store, job)["status"], "completed")

    def test_a_queue_from_before_gets_the_columns(self):
        old = Path(self.path.parent) / "old.sqlite3"
        with closing(sqlite3.connect(old)) as conn, conn:
            conn.executescript(
                """CREATE TABLE assistant_jobs (id TEXT PRIMARY KEY, owner_sub TEXT NOT NULL,
                world_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, request_hash TEXT NOT NULL,
                request_json TEXT NOT NULL, progress_id TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL, result_json TEXT, error TEXT NOT NULL DEFAULT '',
                error_type TEXT NOT NULL DEFAULT '', http_status INTEGER NOT NULL DEFAULT 0,
                interaction_id TEXT NOT NULL DEFAULT '', cancel_requested INTEGER NOT NULL DEFAULT 0,
                engine_kind TEXT NOT NULL DEFAULT 'server', created_at TEXT NOT NULL,
                started_at TEXT, finished_at TEXT, UNIQUE(owner_sub, world_id, idempotency_key));"""
            )
        store = AssistantJobStore(old)
        store.runner = "a" * 32
        store.submit(owner_sub="o", world_id=WORLD, idempotency_key="k", intent={}, execution={})
        self.assertEqual(row(store, present(store.claim_next_server())["id"])["replays"], 0)


class Hanging:
    """A server model that answers only when told to."""

    def __init__(self) -> None:
        self.go = threading.Event()
        self.started = threading.Event()

    def reload(self) -> None: ...

    def complete(self, *_args: Any, **_kwargs: Any) -> dict[str, Any]:
        self.started.set()
        self.go.wait(20)
        return {"message": "spät", "citations": [], "sources": [], "proposals": []}


class Present:
    def exists(self, owner_sub: str, world_id: str) -> bool:
        return True

    def revisions(self, owner_sub: str, world_id: str) -> dict[str, int]:
        return {}

    def revision(self, owner_sub: str, world_id: str) -> int:
        return 0


class Quiet:
    def event(self, *_args: Any, **_kwargs: Any) -> None: ...

    def increment(self, *_args: Any, **_kwargs: Any) -> None: ...

    def observe(self, *_args: Any, **_kwargs: Any) -> None: ...

    def snapshot(self) -> dict[str, Any]:
        return {}

    def record(self, *_args: Any, **_kwargs: Any) -> str:
        return "interaction"


class FailsLate(Hanging):
    """A server model whose runtime goes away under the running call, as at an orderly end."""

    def complete(self, *_args: Any, **_kwargs: Any) -> dict[str, Any]:
        self.started.set()
        self.go.wait(20)
        raise RuntimeError("the inference runtime was closed")


class Events(Quiet):
    """Records the events; `seen(name)` waits until one was written."""

    def __init__(self) -> None:
        self.names: list[str] = []
        self.fields: list[dict[str, Any]] = []
        self._written = threading.Condition()

    def event(self, level: str, name: str, **fields: Any) -> None:
        with self._written:
            self.names.append(name)
            self.fields.append(fields)
            self._written.notify_all()

    def seen(self, name: str, seconds: float = 20) -> bool:
        with self._written:
            return self._written.wait_for(lambda: name in self.names, seconds)


class OrderlyEndTests(unittest.TestCase):
    """An orderly end puts the running job back; whatever the job then ends with is not written.

    `WebApplication.close()` ends the job runner before the model runtime, so the job usually
    ends through a failure, not a result (F-453-8).
    """

    def ended(self, model: Hanging, *, gate: Any = None) -> tuple[AssistantJobStore, str, Events]:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        path = Path(temp.name) / "jobs.sqlite3"
        events = Events()
        runner = AssistantJobRunner(
            model,
            store_factory=lambda: AssistantJobStore(path),
            interaction_logger=Quiet(),  # type: ignore[arg-type]
            world_access=Present(),  # type: ignore[arg-type]
            structured_logger=events,  # type: ignore[arg-type]
            metrics=Quiet(),  # type: ignore[arg-type]
            server_job_gate=gate,
        )
        runner.runner = "a" * 32
        runner.start()
        runner.store.submit(
            owner_sub="o", world_id=WORLD, idempotency_key="k", intent={}, execution={}
        )
        self.assertTrue(model.started.wait(10))
        runner.close(timeout=0.3)
        store = AssistantJobStore(path)
        with store._connection() as conn:
            job = dict(conn.execute("SELECT * FROM assistant_jobs").fetchone())
        self.assertEqual((job["status"], job["replays"]), ("queued", 1))
        model.go.set()
        return store, str(job["id"]), events

    def test_an_orderly_end_releases_the_running_job_and_drops_its_late_result(self):
        store, job, events = self.ended(Hanging())
        self.assertTrue(events.seen("assistant.result_discarded"))
        self.assertEqual(
            events.fields[events.names.index("assistant.result_discarded")], {"job_id": job}
        )
        self.assertEqual(row(store, job)["status"], "queued")

    def test_a_job_that_fails_after_an_orderly_end_stays_queued(self):
        store, job, events = self.ended(FailsLate())
        self.assertTrue(events.seen("assistant.result_discarded"))
        found = row(store, job)
        self.assertEqual(
            (found["status"], found["replays"], found["error_type"]), ("queued", 1, "")
        )

    def test_a_job_that_fails_outside_its_run_after_an_orderly_end_stays_queued(self):
        # The premium gate is asked after the claim; here it answers only after the end, and
        # "no" sends the job through `_fail`.
        model = Hanging()

        def gate(_owner: str) -> bool:
            model.started.set()
            model.go.wait(20)
            return False

        store, job, events = self.ended(model, gate=gate)
        self.assertTrue(events.seen("assistant.worker_failed"))
        found = row(store, job)
        self.assertEqual(
            (found["status"], found["replays"], found["error_type"]), ("queued", 1, "")
        )


class FileTests(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.data = Path(temp.name)
        self.folder = self.data / presence.DIRECTORY

    def joined(self) -> ProcessPresence:
        with start_lock(self.data) as held:
            me = ProcessPresence(self.data)
            me.join(held)
        self.addCleanup(me.leave)
        return me

    def dead(self) -> Path:
        self.folder.mkdir(parents=True, exist_ok=True)
        path = self.folder / f"{'d' * 32}.lock"
        path.touch()
        return path

    def test_a_file_of_an_ended_process_goes_after_its_jobs_were_released(self):
        dead = self.dead()
        me = self.joined()
        self.assertTrue(dead.exists())
        released: list[str] = []
        me.release_ended(lambda name: released.append(name) or self.assertTrue(dead.exists()))
        self.assertEqual(released, ["d" * 32])
        self.assertFalse(dead.exists())

    def test_a_file_whose_release_failed_stays(self):
        dead = self.dead()
        me = self.joined()

        def refuse(_name: str) -> None:
            raise sqlite3.OperationalError("database is locked")

        me.release_ended(refuse)
        self.assertTrue(dead.exists())

    def test_a_living_neighbours_file_is_neither_released_nor_removed(self):
        neighbour = self.joined()
        me = self.joined()
        released: list[str] = []
        me.release_ended(released.append)
        self.assertEqual(released, [])
        self.assertTrue((self.folder / f"{neighbour.name}.lock").exists())

    def test_living_neighbours_do_not_hold_the_start_lock_up(self):
        for _ in range(3):
            self.joined()
        me = self.joined()
        began = time.monotonic()
        me.release_ended(lambda _name: None)
        self.assertLess(time.monotonic() - began, presence.RELEASE_SECONDS)

    def test_a_file_that_goes_while_it_is_looked_at_is_skipped(self):
        # A neighbour ending orderly removes its file without the start lock (F-453-6).
        me = self.joined()
        self.folder.mkdir(parents=True, exist_ok=True)
        leaving = self.folder / f"{'0' * 32}.lock"
        leaving.touch()
        dead = self.dead()
        real = Path.lstat

        def lstat(path: Path, *args: Any, **kwargs: Any) -> Any:
            if path == leaving and leaving.exists():
                leaving.unlink()  # the neighbour's leave() lands here
            return real(path, *args, **kwargs)

        released: list[str] = []
        with patch.object(Path, "lstat", lstat):
            me.release_ended(released.append)
        self.assertEqual(released, ["d" * 32])
        self.assertFalse(dead.exists())

    def test_nothing_happens_without_the_start_lock(self):
        dead = self.dead()
        me = self.joined()
        holder = subprocess.Popen(
            [sys.executable, "-c", HOLD_START_LOCK, str(self.data)],
            cwd=ROOT,
            stdout=subprocess.PIPE,
            text=True,
            env={**__import__("os").environ, "PYTHONPATH": str(ROOT / "src")},
        )
        try:
            self.assertEqual(present(holder.stdout).readline().strip(), "True")
            released: list[str] = []
            with patch.object(presence, "START_LOCK_SECONDS", 0.2):
                me.release_ended(released.append)
            self.assertEqual(released, [])
            self.assertTrue(dead.exists())
        finally:
            holder.kill()
            holder.wait(timeout=20)
            if holder.stdout:
                holder.stdout.close()

    def test_a_look_beside_a_start_under_way_does_not_wait_for_it(self):
        # T-464: the running process looks again half a minute later instead.
        dead = self.dead()
        me = self.joined()
        released: list[str] = []
        waits: list[float] = []

        def held(_descriptor: int, seconds: float, *_: Any) -> bool:
            waits.append(seconds)
            return False

        with patch.object(presence, "_wait_for_lock", held):
            me.release_ended(released.append, seconds=0)
        self.assertEqual((waits, released), ([0], []))
        me.release_ended(released.append, seconds=0)
        self.assertEqual(released, ["d" * 32])
        self.assertFalse(dead.exists())

    def test_a_running_process_frees_the_job_of_a_neighbour_that_ends_later(self):
        me = self.joined()
        now = [1000.0]
        store = AssistantJobStore(self.data / "assistant-jobs.sqlite3")
        runner = AssistantJobRunner(
            MagicMock(),
            store_factory=lambda: store,
            interaction_logger=MagicMock(),
            world_access=MagicMock(),
            structured_logger=MagicMock(),
            metrics=MagicMock(),
            clock=lambda: now[0],
        )
        runner.runner = me.name
        runner.recover_on_start = False
        runner.look_for_ended = lambda: me.release_ended(runner.release_runner, seconds=0)
        self.addCleanup(runner.close)
        runner.start()
        # The neighbour claims a browser's job after this one's start, and is gone.
        neighbour = AssistantJobStore(self.data / "assistant-jobs.sqlite3")
        neighbour.runner = "d" * 32
        with patch.object(store, "claim_next_client", return_value=None):
            job, _ = neighbour.submit(
                owner_sub="konto-a",
                world_id=WORLD,
                idempotency_key="k",
                intent={},
                execution={},
                engine_kind="webllm",
            )
            present(neighbour.claim_next_client())
            dead = self.dead()
            now[0] += LOOK_FOR_ENDED_SECONDS
            deadline = time.monotonic() + 10
            while dead.exists() and time.monotonic() < deadline:
                time.sleep(0.02)
        self.assertEqual(row(store, job["id"])["error_type"], "client_unavailable")
        self.assertFalse(dead.exists())

    def test_its_own_file_is_never_released_even_where_its_lock_looks_free(self):
        # A POSIX lock belongs to the process, so its own file looks free to it there.
        me = self.joined()
        released: list[str] = []
        with patch.object(presence, "_wait_for_lock", return_value=True):
            me.release_ended(released.append)
        self.assertEqual(released, [])
        self.assertTrue((self.folder / f"{me.name}.lock").exists())

    def test_a_file_that_could_not_be_made_gives_no_name(self):
        for failing in ("open", "lock"):
            me = ProcessPresence(self.data)
            self.addCleanup(me.leave)
            if failing == "open":
                stub = patch.object(presence.os, "open", side_effect=OSError("refused"))
            else:
                stub = patch.object(presence, "_try_lock", return_value=False)
            with stub:
                me.join(True)
            self.assertEqual((me.state, me.name), (presence.UNKNOWN, ""), failing)

    def test_without_a_file_of_its_own_a_process_releases_nothing(self):
        dead = self.dead()
        me = ProcessPresence(self.data)  # never joined: no locks here
        released: list[str] = []
        me.release_ended(released.append)
        self.assertEqual(released, [])
        self.assertTrue(dead.exists())
        self.assertEqual(me.name, "")


class NeighbourProcessTests(TwoProcessTestCase):
    def claimer(self, tag: str) -> tuple[subprocess.Popen[str], str, str]:
        data = self.home / "data"
        data.mkdir(parents=True, exist_ok=True)
        process = subprocess.Popen(
            [sys.executable, "-c", CLAIMER, str(data), tag],
            cwd=ROOT,
            env=self.environment(),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            text=True,
        )
        self.processes.append(process)
        job, name = present(process.stdout).readline().split()
        return process, job, name

    def port_holder(self) -> tuple[subprocess.Popen[str], int]:
        process = subprocess.Popen(
            [sys.executable, "-c", PORT_HOLDER, str(self.home / "data")],
            cwd=ROOT,
            env=self.environment(),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            text=True,
        )
        self.processes.append(process)
        return process, int(present(process.stdout).readline())

    def end(self, process: subprocess.Popen[str]) -> None:
        process.kill()
        process.wait(timeout=20)
        if process.stdout:
            process.stdout.close()

    def store(self) -> AssistantJobStore:
        return AssistantJobStore(self.home / "data" / "assistant-jobs.sqlite3")

    def released(self, job: str, name: str, seconds: float = 30) -> dict[str, Any]:
        deadline = time.monotonic() + seconds
        while True:
            found = row(self.store(), job)
            if found["runner"] != name or found["status"] != "running":
                return found
            if time.monotonic() > deadline:
                return found
            time.sleep(0.2)

    def test_a_restart_beside_a_living_neighbour_frees_the_ended_ones_server_job(self):
        claimer, job, name = self.claimer("1")
        living = self.started()
        self.end(claimer)
        self.assertEqual(row(self.store(), job)["status"], "running")
        self.started()
        found = self.released(job, name)
        self.assertNotEqual((found["status"], found["runner"]), ("running", name))
        self.assertEqual(found["replays"], 1)
        self.assertFalse((self.home / "data" / presence.DIRECTORY / f"{name}.lock").exists())
        self.assertIsNone(living.process.poll())

    def test_a_start_refused_its_port_in_between_leaves_the_job_to_the_next_start(self):
        claimer, job, name = self.claimer("2")
        # No server: a living one would give the job back itself half a minute later (T-464).
        _, port = self.port_holder()
        self.end(claimer)
        refused = self.start(port)
        self.assertEqual(refused.process.wait(timeout=60), 1, refused.text())
        self.assertEqual(row(self.store(), job)["status"], "running")
        self.assertTrue((self.home / "data" / presence.DIRECTORY / f"{name}.lock").exists())
        self.started()
        self.assertEqual(self.released(job, name)["replays"], 1)

    def test_a_living_neighbours_job_stays_through_three_starts(self):
        claimer, job, name = self.claimer("3")
        for _ in range(3):
            self.started().crash()
        found = row(self.store(), job)
        self.assertEqual((found["status"], found["runner"], found["replays"]), ("running", name, 0))
        self.assertIsNone(claimer.poll())

    def test_the_job_a_crashed_neighbour_left_is_free_for_the_server_ai(self):
        # The probe of the review: the queue is no longer blocked for every account.
        claimer, job, name = self.claimer("4")
        self.started()
        self.end(claimer)
        self.started()
        self.released(job, name)
        store = self.store()
        store.submit(
            owner_sub="konto-b", world_id=WORLD, idempotency_key="b", intent={}, execution={}
        )
        deadline = time.monotonic() + 30
        waiting = -1
        while time.monotonic() < deadline:
            with store._connection() as conn:
                waiting = conn.execute(
                    "SELECT COUNT(*) FROM assistant_jobs WHERE status IN ('queued','running')"
                ).fetchone()[0]
            if waiting == 0:
                break
            time.sleep(0.2)
        self.assertEqual(waiting, 0, json.dumps([row(store, job)]))


if __name__ == "__main__":
    unittest.main()
