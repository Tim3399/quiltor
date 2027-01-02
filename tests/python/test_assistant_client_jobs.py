"""Jobs on a client engine next to the server engine (T-61 Teil 1).

The server engine runs one job at a time. A client engine is the user's own browser, so
two accounts run side by side, one account one job at a time, and nothing a client job
does holds up a server job. A client job cannot outlive the process that waited for it.
"""

from __future__ import annotations

import sqlite3
import tempfile
import threading
import time
import unittest
from contextlib import closing
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, cast
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.infrastructure.persistence.assistant_jobs import AssistantJobStore
from quiltor.modules.assistant.engines import CLOUD, SERVER, WEBLLM, ClientEngineFailure
from quiltor.modules.assistant.jobs import LOOK_FOR_ENDED_SECONDS, AssistantJobRunner
from quiltor.modules.assistant.ports import (
    ChapterTooLongError,
    ClientJobRunning,
    ExtractionIncompleteError,
    ExtractionPartFailedError,
    InferenceContextTooLargeError,
    TooManyOpenJobs,
)
from tests.python.narrowing import present
from tests.python.test_assistant_jobs import (
    WORLD_ID,
    FakeInteractionLogger,
    FakeWorldAccess,
    SilentLogger,
    TestMetrics,
    create_world_file,
    execution,
    intent,
)


def _submit(store_or_runner: Any, owner: str, key: str, engine: str = WEBLLM) -> dict[str, Any]:
    job, _ = store_or_runner.submit(
        owner_sub=owner,
        world_id=WORLD_ID,
        idempotency_key=key,
        intent=intent(key),
        execution=execution(key),
        engine_kind=engine,
    )
    return job


class ClientJobStoreTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / "assistant-jobs.sqlite3"
        self.store = AssistantJobStore(self.path)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_the_job_names_its_engine(self):
        self.assertEqual(_submit(self.store, "alice", "a", CLOUD)["engine"], CLOUD)
        self.assertEqual(_submit(self.store, "alice", "b", SERVER)["engine"], SERVER)

    def test_a_second_open_client_job_of_the_same_account_is_refused(self):
        first = _submit(self.store, "alice", "first")
        with self.assertRaises(ClientJobRunning) as refused:
            _submit(self.store, "alice", "second", CLOUD)
        self.assertEqual(refused.exception.job_id, first["id"])
        # Still refused while the first one runs; another account is not affected.
        present(self.store.claim_next_client())
        with self.assertRaises(ClientJobRunning):
            _submit(self.store, "alice", "third")
        _submit(self.store, "bob", "bob-first")

    def test_a_retry_with_the_same_key_is_no_refusal(self):
        first = _submit(self.store, "alice", "same")
        again = _submit(self.store, "alice", "same")
        self.assertEqual(again["id"], first["id"])

    def test_a_server_job_does_not_count_as_a_client_job(self):
        _submit(self.store, "alice", "server", SERVER)
        _submit(self.store, "alice", "client")

    def test_two_accounts_each_claim_a_client_job(self):
        _submit(self.store, "alice", "alice-job")
        _submit(self.store, "bob", "bob-job")
        first = present(self.store.claim_next_client())
        second = present(self.store.claim_next_client())
        self.assertEqual({first["_ownerSub"], second["_ownerSub"]}, {"alice", "bob"})
        self.assertIsNone(self.store.claim_next_client())

    def test_a_running_client_job_does_not_block_a_server_job_and_back(self):
        _submit(self.store, "alice", "client")
        _submit(self.store, "bob", "server", SERVER)
        present(self.store.claim_next_client())
        server = present(self.store.claim_next_server())
        self.assertEqual(server["engine"], SERVER)
        # The server slot is taken, the client side still claims.
        _submit(self.store, "carol", "client-2")
        present(self.store.claim_next_client())

    def test_an_account_never_runs_two_client_jobs_even_if_two_are_queued(self):
        """The second line behind the submit rule: two tabs racing past it (the count
        and the insert run in one transaction today, so this is a guard, not a path)."""
        _submit(self.store, "alice", "first")
        with closing(sqlite3.connect(self.path)) as database, database:
            database.execute(
                "INSERT INTO assistant_jobs(id, owner_sub, world_id, idempotency_key, "
                "request_hash, request_json, status, engine_kind, created_at) "
                "VALUES('second', 'alice', ?, 'second', 'h', '{}', 'queued', 'webllm', "
                "'2999-01-01T00:00:00+00:00')",
                (WORLD_ID,),
            )
        present(self.store.claim_next_client())
        self.assertIsNone(self.store.claim_next_client())

    def test_the_server_claim_never_takes_a_client_job(self):
        _submit(self.store, "alice", "client")
        self.assertIsNone(self.store.claim_next_server())

    def test_a_restart_fails_client_jobs_and_requeues_server_jobs(self):
        queued = _submit(self.store, "alice", "queued-client")
        _submit(self.store, "bob", "running-client")
        server = _submit(self.store, "carol", "server", SERVER)
        running = present(self.store.claim_next_client())
        present(self.store.claim_next_server())

        AssistantJobStore(self.path).recover_interrupted()

        for job_id, owner in ((queued["id"], "alice"), (running["id"], running["_ownerSub"])):
            job = present(self.store.get(job_id, owner, WORLD_ID))
            self.assertEqual(job["status"], "failed")
            self.assertEqual(job["errorType"], "client_unavailable")
        self.assertEqual(
            present(self.store.get(server["id"], "carol", WORLD_ID))["status"], "queued"
        )

    def test_a_queue_from_before_t61_gains_the_engine_column(self):
        old = Path(self.tmp.name) / "old.sqlite3"
        with closing(sqlite3.connect(old)) as database, database:
            database.execute(
                "CREATE TABLE assistant_jobs (id TEXT PRIMARY KEY, owner_sub TEXT NOT NULL, "
                "world_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, request_hash TEXT NOT NULL, "
                "request_json TEXT NOT NULL, progress_id TEXT NOT NULL DEFAULT '', "
                "status TEXT NOT NULL, result_json TEXT, error TEXT NOT NULL DEFAULT '', "
                "error_type TEXT NOT NULL DEFAULT '', http_status INTEGER NOT NULL DEFAULT 0, "
                "interaction_id TEXT NOT NULL DEFAULT '', cancel_requested INTEGER NOT NULL DEFAULT 0, "
                "created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT, "
                "UNIQUE(owner_sub, world_id, idempotency_key))"
            )
            database.execute(
                "INSERT INTO assistant_jobs(id, owner_sub, world_id, idempotency_key, request_hash, "
                "request_json, status, created_at) VALUES('old', 'alice', ?, 'k', 'h', '{}', 'queued', "
                "'2026-01-01T00:00:00+00:00')",
                (WORLD_ID,),
            )
        store = AssistantJobStore(old)
        self.assertEqual(present(store.get("old", "alice", WORLD_ID))["engine"], SERVER)
        self.assertEqual(present(store.claim_next_server())["id"], "old")


class AbandonedClientJobTests(unittest.TestCase):
    """F-437-9: a job whose process is gone does not block its account for ever."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "assistant-jobs.sqlite3"
        self.store = AssistantJobStore(self.path)

    def _started(self, job_id: str, *, hours: float) -> None:
        moment = (datetime.now(UTC) - timedelta(hours=hours)).isoformat()
        with closing(sqlite3.connect(self.path)) as database, database:
            database.execute("UPDATE assistant_jobs SET started_at=? WHERE id=?", (moment, job_id))

    def _open(self, *, hours: float) -> dict[str, Any]:
        job = _submit(self.store, "alice", f"old-{hours}")
        present(self.store.claim_next_client())
        self._started(job["id"], hours=hours)
        return job

    def test_past_every_deadline_it_is_passed_over_and_left_as_it_is(self):
        old = self._open(hours=3)
        new = _submit(self.store, "alice", "new")
        self.assertEqual(present(self.store.claim_next_client())["id"], new["id"])
        self.assertEqual(present(self.store.get(old["id"], "alice", WORLD_ID))["status"], "running")

    def test_at_the_end_of_its_time_it_still_blocks(self):
        old = self._open(hours=2.1)
        with self.assertRaises(ClientJobRunning) as refused:
            _submit(self.store, "alice", "new")
        self.assertEqual(refused.exception.job_id, old["id"])

    def test_a_queued_job_waits_behind_one_within_its_time(self):
        old = self._open(hours=3)
        _submit(self.store, "alice", "new")
        self._started(old["id"], hours=1)
        self.assertIsNone(self.store.claim_next_client())

    def test_it_does_not_count_as_open_but_a_server_job_always_does(self):
        self._open(hours=3)
        server = _submit(self.store, "alice", "server", SERVER)
        present(self.store.claim_next_server())
        self._started(server["id"], hours=30)

        def submit(limit: int) -> None:
            self.store.submit(
                owner_sub="alice",
                world_id=WORLD_ID,
                idempotency_key=f"limit-{limit}",
                intent=intent("x"),
                execution=execution("x"),
                max_open=limit,
                engine_kind=WEBLLM,
            )

        with self.assertRaises(TooManyOpenJobs):
            submit(1)
        submit(2)


class _BlockingRuntime:
    """A runtime that holds its job until released, and records that it started."""

    def __init__(self) -> None:
        self.started = threading.Event()
        self.release = threading.Event()

    def reload(self) -> None:
        pass

    def complete(self, question, *args, **kwargs):
        self.started.set()
        self.release.wait(timeout=5)
        return {"message": question, "proposals": [], "sources": []}


class ClientJobRunnerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.data = Path(self.tmp.name)
        create_world_file(self.data)
        self.server = _BlockingRuntime()
        self.clients: dict[str, _BlockingRuntime] = {}
        self.runners: list[AssistantJobRunner] = []

    def tearDown(self) -> None:
        self.server.release.set()
        for runtime in self.clients.values():
            runtime.release.set()
        # A job whose runtime was released after the test's own close() (2 s) still writes
        # its result to the queue file; Windows refuses to delete it under that write
        # (WinError 32, T-424). Wait for every worker thread, not for a guessed pause.
        for runner in self.runners:
            runner.close(timeout=10.0)
            alive = [
                t.name
                for t in (runner._thread, runner._client_thread, *runner._active_threads.values())
                if t is not None and t.is_alive()
            ]
            self.assertEqual(alive, [], "a job worker outlived the released runtimes")
        self.tmp.cleanup()

    def _runner(self, *, factory: bool = True) -> AssistantJobRunner:
        def client_runtime(job: dict[str, Any], request: dict[str, Any]) -> _BlockingRuntime:
            return self.clients.setdefault(job["_ownerSub"], _BlockingRuntime())

        runner = AssistantJobRunner(
            self.server,
            store_factory=lambda: AssistantJobStore(self.data / "assistant-jobs.sqlite3"),
            interaction_logger=FakeInteractionLogger(),
            world_access=FakeWorldAccess(self.data),
            structured_logger=SilentLogger(),
            metrics=TestMetrics(),
            client_runtime_factory=client_runtime if factory else None,
        )
        self.runners.append(runner)
        return runner

    def _wait_started(self, owner: str) -> None:
        deadline = time.monotonic() + 4
        while time.monotonic() < deadline:
            runtime = self.clients.get(owner)
            if runtime is not None and runtime.started.wait(timeout=0.02):
                return
            time.sleep(0.02)
        self.fail(f"the client job of {owner} never started")

    def test_an_end_frees_its_own_waiting_jobs_and_nothing_else(self):
        """F-437-10: after the threads; a job still computed and a neighbour's stay."""
        runner = self._runner()
        runner._client_slots = threading.BoundedSemaphore(1)
        running = _submit(runner, "alice", "running")
        self._wait_started("alice")
        waiting = _submit(runner, "bob", "waiting")
        other_process = AssistantJobStore(self.data / "assistant-jobs.sqlite3")
        foreign = _submit(other_process, "carol", "foreign")
        server = _submit(other_process, "dave", "server", SERVER)
        seen: list[bool] = []
        release = runner.store.release_unstarted_client_jobs

        def watched(job_ids):
            seen.append(any(t is not None and t.is_alive() for t in (runner._client_thread,)))
            return release(job_ids)

        with patch.object(runner.store, "release_unstarted_client_jobs", watched):
            runner.close(timeout=3.0)
        self.assertEqual(seen, [False])

        def state(job: dict[str, Any], owner: str) -> tuple[str, str]:
            now = present(other_process.get(job["id"], owner, WORLD_ID))
            return now["status"], now["errorType"]

        self.assertEqual(state(running, "alice")[0], "running")
        self.assertEqual(state(waiting, "bob"), ("failed", "client_unavailable"))
        self.assertEqual(state(foreign, "carol")[0], "queued")
        self.assertIn(state(server, "dave")[0], {"queued", "running"})

    def test_a_job_another_process_has_claimed_is_not_freed(self):
        runner = self._runner()
        runner.store.release_unstarted_client_jobs([])
        job = _submit(runner.store, "alice", "claimed")
        present(runner.store.claim_next_client())
        runner.store.release_unstarted_client_jobs([job["id"]])
        self.assertEqual(
            present(runner.store.get(job["id"], "alice", WORLD_ID))["status"], "running"
        )

    def test_an_end_never_fails_on_the_queue(self):
        runner = self._runner()
        runner._unstarted.add("job")
        with patch.object(
            runner.store,
            "release_unstarted_client_jobs",
            side_effect=sqlite3.OperationalError("database is locked"),
        ):
            runner.close()

    def test_only_a_start_that_may_recover_does(self):
        store = AssistantJobStore(self.data / "assistant-jobs.sqlite3")
        job = _submit(store, "alice", "left")
        present(store.claim_next_client())
        for recover, status in ((False, "running"), (True, "failed")):
            runner = self._runner()
            runner.recover_on_start = recover
            runner.start()
            runner.close()
            self.assertEqual(present(store.get(job["id"], "alice", WORLD_ID))["status"], status)

    def test_a_cancel_between_the_claim_and_the_runtime_frees_the_slot_at_once(self):
        """F-416-16: the runtime is not registered yet when the cancel arrives, so nobody
        closed it and its browser wait held the account's one slot for the whole deadline."""
        entered = threading.Event()
        proceed = threading.Event()
        closed = threading.Event()

        class _Waiting:
            def reload(self) -> None:
                pass

            def complete(self, question, *args, **kwargs):
                # Like the relay: waits for its browser until closed.
                closed.wait(timeout=5)
                raise ClientEngineFailure("client_unavailable")

            def close(self) -> None:
                closed.set()

        def slow_factory(job: dict[str, Any], request: dict[str, Any]) -> _Waiting:
            entered.set()
            proceed.wait(timeout=5)
            return _Waiting()

        runner = AssistantJobRunner(
            self.server,
            store_factory=lambda: AssistantJobStore(self.data / "assistant-jobs.sqlite3"),
            interaction_logger=FakeInteractionLogger(),
            world_access=FakeWorldAccess(self.data),
            structured_logger=SilentLogger(),
            metrics=TestMetrics(),
            client_runtime_factory=slow_factory,
        )
        self.runners.append(runner)
        job = _submit(runner, "alice", "first")
        self.assertTrue(entered.wait(timeout=4), "the job never reached its factory")
        runner.cancel(job["id"], "alice", WORLD_ID)  # no runtime to close yet
        proceed.set()
        self.assertTrue(closed.wait(timeout=2), "the cancelled job's runtime was never closed")
        deadline = time.monotonic() + 2
        while True:
            try:
                _submit(runner, "alice", "second")
                break
            except ClientJobRunning:
                if time.monotonic() > deadline:
                    self.fail("the account's client slot stayed taken after the cancel")
                time.sleep(0.02)

    def test_a_job_whose_thread_does_not_start_frees_its_account_and_its_slot(self):
        """F-414-7: the error ended the claiming thread, and the job stayed `running`."""
        runner = self._runner()
        runner._client_slots = threading.BoundedSemaphore(1)
        real = threading.Thread.start
        refused: list[str] = []

        def start(thread: threading.Thread) -> None:
            if "client-job-" in thread.name and not refused:
                refused.append(thread.name)
                raise RuntimeError("can't start new thread")
            real(thread)

        with (
            patch.object(threading.Thread, "start", start),
            patch("quiltor.modules.assistant.jobs.CLAIM_RETRY_SECONDS", 0.0),
        ):
            first = _submit(runner, "alice", "first")
            done = runner.wait(first["id"], "alice", WORLD_ID, timeout=5)
            self.assertEqual((done["status"], done["errorType"]), ("failed", "client_unavailable"))
            self.assertEqual(len(refused), 1)
            _submit(runner, "alice", "second")
            self._wait_started("alice")
        self.assertEqual(len(runner._active_threads), 1)

    def test_it_looks_for_ended_neighbours_every_thirty_seconds(self):
        """T-464, with a set clock: not once, not at every turn, and a failed look ends nothing."""
        now = 1000.0
        looks: list[float] = []

        def look() -> None:
            looks.append(now)
            if len(looks) == 1:
                raise OSError("the folder is not there")

        runner = self._runner()
        runner._clock = lambda: now
        runner.look_for_ended = look
        runner._next_look = now + LOOK_FOR_ENDED_SECONDS
        for second in range(0, 91):
            now = 1000.0 + second
            runner._look_for_ended_when_due()
        self.assertEqual(looks, [1030.0, 1060.0, 1090.0])

    def test_the_first_look_comes_thirty_seconds_after_the_start(self):
        now = [1000.0]
        looked = threading.Event()
        runner = self._runner()
        runner._clock = lambda: now[0]
        runner.look_for_ended = looked.set
        runner.start()
        self.assertFalse(looked.wait(timeout=1.2))
        now[0] += LOOK_FOR_ENDED_SECONDS
        self.assertTrue(looked.wait(timeout=5))

    def test_two_accounts_compute_at_the_same_time(self):
        runner = self._runner()
        try:
            _submit(runner, "alice", "alice-job")
            _submit(runner, "bob", "bob-job")
            self._wait_started("alice")
            self._wait_started("bob")
        finally:
            runner.close()

    def test_close_waits_for_a_job_the_claiming_thread_starts_after_the_snapshot(self):
        # The claiming thread is held inside its claim. close() reads the job threads, and
        # only then is the claim let through, so the thread it starts was unknown to close.
        class _Closable(_BlockingRuntime):
            def close(self) -> None:
                self.release.set()  # like the real client runtime: closing ends the wait

        class _SnapshotLock:
            """The runner's active-jobs lock; leaving it for the first time ends the snapshot."""

            def __init__(self, inner: Any, taken: threading.Event) -> None:
                self._inner, self._taken = inner, taken

            def __enter__(self) -> Any:
                return self._inner.__enter__()

            def __exit__(self, *exc: Any) -> Any:
                try:
                    return self._inner.__exit__(*exc)
                finally:
                    self._taken.set()

        runtime = _Closable()
        runner = AssistantJobRunner(
            self.server,
            store_factory=lambda: AssistantJobStore(self.data / "assistant-jobs.sqlite3"),
            interaction_logger=FakeInteractionLogger(),
            world_access=FakeWorldAccess(self.data),
            structured_logger=SilentLogger(),
            metrics=TestMetrics(),
            client_runtime_factory=lambda job, request: runtime,
        )
        self.runners.append(runner)
        entered, snapshot_taken = threading.Event(), threading.Event()
        runner._active_lock = cast(
            "threading.Lock", _SnapshotLock(runner._active_lock, snapshot_taken)
        )
        claim = runner.store.claim_next_client

        def held_claim() -> Any:
            entered.set()
            snapshot_taken.wait(timeout=5)
            return claim()

        runner.store.claim_next_client = held_claim  # type: ignore[method-assign]
        _submit(runner, "alice", "held")
        self.assertTrue(entered.wait(timeout=5), "the claiming thread never reached its claim")
        runner.close(timeout=5.0)
        started = [
            t.name
            for t in threading.enumerate()
            if t.name.startswith("quiltor-assistant-client-job")
        ]
        self.assertEqual(started, [], "close() returned while a job it did not know was running")

    def test_a_client_job_does_not_hold_up_a_server_job(self):
        runner = self._runner()
        try:
            _submit(runner, "alice", "client")
            self._wait_started("alice")
            server_job = _submit(runner, "bob", "server", SERVER)
            self.assertTrue(self.server.started.wait(timeout=2))
            self.server.release.set()
            done = runner.wait(server_job["id"], "bob", WORLD_ID, timeout=3)
            self.assertEqual(done["status"], "completed")
        finally:
            runner.close()

    def test_without_a_client_engine_the_job_fails_as_unavailable(self):
        runner = self._runner(factory=False)
        try:
            job = _submit(runner, "alice", "client")
            done = runner.wait(job["id"], "alice", WORLD_ID, timeout=3)
            self.assertEqual(done["status"], "failed")
            # No browser engine took it: a code the client words, not an English sentence.
            self.assertEqual(done["errorType"], "client_unavailable")
            self.assertEqual(done["engineError"], {"code": "client_unavailable"})
        finally:
            runner.close()

    def test_an_engine_failure_reaches_the_job_as_code_and_detail(self):
        class _Unloaded(_BlockingRuntime):
            def complete(self, question, *args, **kwargs):
                raise ClientEngineFailure("engine_unavailable", "model not loaded")

        runner = self._runner()
        self.clients["alice"] = _Unloaded()
        try:
            job = _submit(runner, "alice", "client")
            done = runner.wait(job["id"], "alice", WORLD_ID, timeout=3)
            self.assertEqual(done["status"], "failed", done)
            self.assertEqual(
                done.get("engineError"),
                {"code": "engine_unavailable", "detail": "model not loaded"},
            )
            self.assertEqual(done["errorType"], "engine_unavailable")
            self.assertNotIn("engine_unavailable", done["error"])
        finally:
            runner.close()

    def test_a_server_job_carries_no_engine_error(self):
        class _Failing(_BlockingRuntime):
            def complete(self, question, *args, **kwargs):
                raise RuntimeError("boom")

        self.server = _Failing()
        runner = self._runner()
        try:
            job = _submit(runner, "bob", "server", SERVER)
            done = runner.wait(job["id"], "bob", WORLD_ID, timeout=3)
            self.assertEqual(done["status"], "failed")
            self.assertNotIn("engineError", done)
        finally:
            runner.close()

    def test_a_server_context_overflow_carries_no_engine_error(self):
        class _TooLarge(_BlockingRuntime):
            def complete(self, question, *args, **kwargs):
                raise InferenceContextTooLargeError("exceeds the local model's context window")

        self.server = _TooLarge()
        runner = self._runner()
        try:
            job = _submit(runner, "bob", "server-large", SERVER)
            done = runner.wait(job["id"], "bob", WORLD_ID, timeout=3)
            self.assertEqual(done["status"], "failed")
            self.assertEqual(done["errorType"], "context_too_large")
            self.assertNotIn("engineError", done)
        finally:
            runner.close()

    def test_a_client_context_overflow_carries_an_engine_error(self):
        class _TooLarge(_BlockingRuntime):
            def complete(self, question, *args, **kwargs):
                raise ClientEngineFailure("context_too_large", "prompt too long")

        runner = self._runner()
        self.clients["alice"] = _TooLarge()
        try:
            job = _submit(runner, "alice", "client-large")
            done = runner.wait(job["id"], "alice", WORLD_ID, timeout=3)
            self.assertEqual(done["status"], "failed", done)
            self.assertEqual(done["errorType"], "context_too_large")
            self.assertEqual(
                done.get("engineError"), {"code": "context_too_large", "detail": "prompt too long"}
            )
        finally:
            runner.close()

    def test_an_extraction_failure_carries_its_own_code_on_every_engine(self):
        # T-330: each has its own words in the client, whatever engine ran the job; none of
        # them is "fewer chapters".
        failures = {
            "chapter_too_long": ChapterTooLongError("about 30 parts"),
            "extraction_incomplete": ExtractionIncompleteError("part 3: nothing reached"),
            "extraction_part_failed": ExtractionPartFailedError("part 2: timeout"),
        }
        for code, error in failures.items():
            for engine in (SERVER, WEBLLM):
                with self.subTest(code=code, engine=engine):

                    class _Failing(_BlockingRuntime):
                        def complete(self, question, *args, error=error, **kwargs):
                            raise error

                    owner = "bob" if engine == SERVER else "alice"
                    if engine == SERVER:
                        self.server = _Failing()
                    else:
                        self.clients["alice"] = _Failing()
                    runner = self._runner()
                    try:
                        job = _submit(runner, owner, f"{code}-{engine}", engine)
                        done = runner.wait(job["id"], owner, WORLD_ID, timeout=3)
                        self.assertEqual(done["status"], "failed", done)
                        self.assertEqual(done["errorType"], code)
                        self.assertEqual(done.get("engineError", {}).get("code"), code)
                    finally:
                        runner.close()


if __name__ == "__main__":
    unittest.main()
