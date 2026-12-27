"""Removing a world for good removes the assistant's jobs of it (T-705).

The queue is one file for all accounts beside the worlds. A finished job keeps its answer there
for days, with the paragraphs it quotes, and an open one keeps the manuscript it was asked about.
"""

from __future__ import annotations

import os
import sqlite3
import tempfile
import threading
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.bootstrap.application import AssistantServices
from quiltor.infrastructure.persistence.adapters.worlds import SQLiteWorldRepository
from quiltor.infrastructure.persistence.assistant_jobs import AssistantJobStore
from quiltor.infrastructure.persistence.assistant_progress import SQLiteAssistantProgressStore
from quiltor.infrastructure.persistence.sqlite import config, damaged_worlds, world_catalog
from quiltor.modules.assistant.jobs import AssistantJobRunner
from tests.python.narrowing import present
from tests.python.test_assistant_jobs import (
    JOB_WAIT_SECONDS,
    FakeInteractionLogger,
    SilentLogger,
    TestMetrics,
    execution,
    intent,
)
from tests.python.test_example_world_preview import _Server

WORLD = "a" * 32
OTHER_WORLD = "b" * 32
OWNER = "alice"
QUOTE = "Der Nebel lag schwer auf dem Hafen."


def _submit(
    jobs: AssistantJobStore | AssistantJobRunner,
    key: str,
    owner: str = OWNER,
    world: str = WORLD,
    engine: str = "server",
) -> str:
    request = {**execution(QUOTE), "worldId": world}
    job, _ = jobs.submit(
        owner_sub=owner,
        world_id=world,
        idempotency_key=key,
        intent=intent(QUOTE),
        execution=request,
        engine_kind=engine,
    )
    return str(job["id"])


def _rows(path: Path, owner: str = OWNER, world: str = WORLD) -> list[tuple]:
    with closing(sqlite3.connect(path)) as queue:
        return queue.execute(
            "SELECT * FROM assistant_jobs WHERE owner_sub=? AND world_id=?", (owner, world)
        ).fetchall()


def _finished(store: AssistantJobStore, key: str, **where: str) -> str:
    job = _submit(store, key, **where)
    claimed = present(store.claim_next_server())
    assert claimed["id"] == job
    store.finish_success(job, {"message": QUOTE, "sources": [{"text": QUOTE}]}, "interaction")
    return job


class ForgetWorldTests(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "assistant-jobs.sqlite3"
        self.store = AssistantJobStore(self.path)

    def test_ended_and_queued_jobs_of_the_world_go_whole(self) -> None:
        _finished(self.store, "completed")
        failed = _submit(self.store, "failed")
        self.store.claim_next_server()
        self.store.finish_failure(failed, QUOTE, "assistant_error", 503)
        self.store.cancel(_submit(self.store, "cancelled"), OWNER, WORLD)
        _submit(self.store, "queued")
        self.assertEqual(len(_rows(self.path)), 4)

        self.assertEqual(self.store.forget_world(OWNER, WORLD), [])

        self.assertEqual(_rows(self.path), [])

    def test_a_running_job_loses_its_request_and_ends_cancelled(self) -> None:
        for end in ("success", "failure"):
            with self.subTest(end=end):
                job = _submit(self.store, end)
                self.store.claim_next_server()

                self.assertEqual(self.store.forget_world(OWNER, WORLD), [job])

                self.assertNotIn(QUOTE, repr(_rows(self.path)))
                self.assertTrue(self.store.cancel_requested(job))
                if end == "success":
                    ended = self.store.finish_success(job, {"message": QUOTE}, "interaction")
                else:
                    ended = self.store.finish_failure(job, QUOTE, "assistant_error", 503)
                self.assertEqual(present(ended)["status"], "cancelled")
                self.assertNotIn(QUOTE, repr(_rows(self.path)))

    def test_other_worlds_and_accounts_keep_their_jobs(self) -> None:
        _finished(self.store, "mine")
        _finished(self.store, "other-world", world=OTHER_WORLD)
        _finished(self.store, "other-account", owner="bob")
        running = _submit(self.store, "running", world=OTHER_WORLD)
        self.store.claim_next_server()
        bobs = _submit(self.store, "running", owner="bob", engine="webllm")
        self.assertEqual(present(self.store.claim_next_client())["id"], bobs)
        before = (_rows(self.path, world=OTHER_WORLD), _rows(self.path, owner="bob"))

        self.assertEqual(self.store.forget_world(OWNER, WORLD), [])

        self.assertEqual(_rows(self.path), [])
        self.assertEqual(
            (_rows(self.path, world=OTHER_WORLD), _rows(self.path, owner="bob")), before
        )
        for job in (running, bobs):
            self.assertFalse(self.store.cancel_requested(job))


class _Held:
    """A runtime that answers with the author's text once it is released or closed."""

    def __init__(self) -> None:
        self.started, self.release, self.closed = (threading.Event() for _ in range(3))

    def reload(self) -> None:
        pass

    def close(self) -> None:
        self.closed.set()
        self.release.set()

    def complete(self, question, *args, **kwargs):
        self.started.set()
        self.release.wait(timeout=JOB_WAIT_SECONDS)
        return {"message": QUOTE, "proposals": [], "sources": [{"text": QUOTE}]}


class PurgeRouteTests(unittest.TestCase):
    """The routes, with the real queue behind them."""

    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        environment = patch.dict(
            os.environ, {"QUILTOR_HOST": "127.0.0.1", "QUILTOR_PUBLIC_URL": ""}
        )
        environment.start()
        self.addCleanup(environment.stop)
        self.server = _Server(self.root)
        self.addCleanup(self.server.close)
        self.paths = config.SQLitePaths.from_data_directory(self.root)
        self.path = self.root / "assistant-jobs.sqlite3"
        self.store = AssistantJobStore(self.path)
        self.progress = SQLiteAssistantProgressStore(self.root / "assistant-progress.sqlite3")
        self.model, self.browser = _Held(), _Held()
        self.logger = MagicMock(wraps=SilentLogger())
        self.jobs = AssistantJobRunner(
            self.model,
            store_factory=lambda: AssistantJobStore(self.path),
            interaction_logger=FakeInteractionLogger(),
            # The job is past its last look at the world: only the queue can stop its answer.
            world_access=MagicMock(
                exists=MagicMock(return_value=True),
                revision=MagicMock(return_value=0),
            ),
            structured_logger=self.logger,
            metrics=TestMetrics(),
            progress=self.progress,
            client_runtime_factory=lambda job, request: self.browser,
        )
        self.addCleanup(self.jobs.close, JOB_WAIT_SECONDS)
        self.addCleanup(self.model.release.set)
        self.server.application.assistant_services = AssistantServices(MagicMock(), self.jobs)
        self.world = self._create("Der Hafen")
        self.owner = config.LOCAL_OWNER

    def _create(self, title: str) -> str:
        status, answer, _ = self.server.json(
            "POST", "/api/worlds/create", {"title": title, "backupUrl": ""}
        )
        self.assertEqual(status, 200, answer)
        return answer["world"]["id"]

    def _post(self, command: str, **fields: str) -> tuple[int, dict]:
        status, answer, _ = self.server.json(
            "POST", f"/api/worlds/{command}", {"id": self.world, **fields}
        )
        return status, answer

    def _mine(self) -> list[tuple]:
        return _rows(self.path, self.owner, self.world)

    def _finished(self) -> None:
        _finished(self.store, "finished", owner=self.owner, world=self.world)

    def _damage(self) -> None:
        database = world_catalog.world_db_path(self.world, paths=self.paths)
        for suffix in ("-wal", "-shm"):
            Path(f"{database}{suffix}").unlink(missing_ok=True)
        database.write_bytes(b"\x01" * 4096)

    def test_the_trash_keeps_the_jobs_and_the_removal_for_good_takes_them(self) -> None:
        self._finished()
        self.assertEqual(self._post("delete")[0], 200)
        self.assertIn(QUOTE, repr(self._mine()))
        self.assertEqual(self._post("purge"), (200, {"ok": True}))
        self.assertEqual(self._mine(), [])

    def test_a_job_that_ends_after_the_removal_leaves_no_text(self) -> None:
        job = _submit(self.jobs, "running", self.owner, self.world)
        self.assertTrue(self.model.started.wait(JOB_WAIT_SECONDS))
        self._post("delete")
        self.assertEqual(self._post("purge")[0], 200)
        self.assertNotIn(QUOTE, repr(self._mine()))
        self.model.release.set()
        ended = self.jobs.wait(job, self.owner, self.world, timeout=JOB_WAIT_SECONDS)
        self.assertEqual(ended["status"], "cancelled")
        self.assertNotIn(QUOTE, repr(self._mine()))

    def test_a_browser_that_computes_for_the_world_is_released(self) -> None:
        _submit(self.jobs, "browser", self.owner, self.world, engine="webllm")
        self.assertTrue(self.browser.started.wait(JOB_WAIT_SECONDS))
        self._post("delete")
        self.assertFalse(self.browser.closed.is_set())
        self.assertEqual(self._post("purge")[0], 200)
        # With the answer: a held runtime gives up by itself later, and would hide a missing release.
        self.assertTrue(self.browser.closed.is_set())

    def test_the_jobs_go_under_the_worlds_lock_and_outside_the_applications(self) -> None:
        """A locked queue must not stall the server, and the world must not come back meanwhile."""
        application = self.server.application
        forget, seen = AssistantJobStore.forget_world, []

        def observed(store: AssistantJobStore, owner: str, world: str) -> list[str]:
            free = []
            other = threading.Thread(target=lambda: free.append(self._lifecycle_is_free()))
            other.start()
            other.join(JOB_WAIT_SECONDS)
            seen.append((application.lock.locked(), free))
            return forget(store, owner, world)

        self._post("delete")
        with patch.object(AssistantJobStore, "forget_world", observed):
            self.assertEqual(self._post("purge")[0], 200)
        self.assertEqual(seen, [(False, [False])])

    def _lifecycle_is_free(self) -> bool:
        entry = self.server.application.world_lifecycle._entries.get(self.world)
        if entry is None:
            return True
        taken = entry.lock.acquire(blocking=False)
        if taken:
            entry.lock.release()
        return taken

    def test_without_the_worlds_folder_the_jobs_stay(self) -> None:
        """Its drive is away: nothing is known about the world."""
        self._finished()
        away = self.paths.worlds.with_name("worlds-away")
        self.paths.worlds.rename(away)
        self._post("purge")
        self.assertFalse(self.paths.worlds.exists())
        self.assertIn(QUOTE, repr(self._mine()))
        away.rename(self.paths.worlds)

    def test_a_folder_that_refuses_the_question_keeps_the_jobs_and_the_answer(self) -> None:
        self._finished()
        self._post("delete")
        log = self.server.application.observability.logger
        with (
            patch.object(SQLiteWorldRepository, "is_gone", side_effect=PermissionError(QUOTE)),
            patch.object(log, "event", wraps=log.event) as event,
        ):
            self.assertEqual(self._post("purge"), (200, {"ok": True}))
        self.assertIn(QUOTE, repr(self._mine()))
        event.assert_any_call(
            "warning",
            "assistant.world_jobs_kept",
            world_id=self.world,
            error_type="PermissionError",
        )

    def test_the_progress_of_the_world_goes_and_a_late_report_makes_none(self) -> None:
        mine = (self.owner, self.world, "mine")
        others = [(self.owner, OTHER_WORLD, "mine"), ("bob", self.world, "mine")]
        for scope in (mine, *others):
            self.progress.start(*scope, 2)
            self.progress.update(*scope, 1, "chapterGroupLabel", {"titles": QUOTE})
        self._post("delete")
        self.assertIsNotNone(self.progress.read(*mine))
        # Also when the queue fails: the two files do not depend on each other.
        with patch.object(AssistantJobStore, "forget_world", side_effect=sqlite3.OperationalError):
            self.assertEqual(self._post("purge")[0], 200)
        self.progress.update(*mine, 2, "chapterGroupLabel", {"titles": QUOTE})
        self.progress.finish(*mine)
        self.assertIsNone(self.progress.read(*mine))
        for scope in others:
            self.assertIsNotNone(self.progress.read(*scope))

    def test_a_removal_that_stops_halfway_keeps_them_and_the_repeat_takes_them(self) -> None:
        self._finished()
        self._post("delete")
        with patch.object(world_catalog, "_purge_migration_copies", side_effect=OSError("stop")):
            self.assertNotEqual(self._post("purge")[0], 200)
        self.assertIn(QUOTE, repr(self._mine()))
        self.assertEqual(self._post("purge")[0], 200)
        self.assertEqual(self._mine(), [])

    def test_a_repeat_takes_what_a_stop_after_the_world_left(self) -> None:
        self._finished()
        self._post("delete")
        with patch.object(AssistantJobStore, "forget_world", side_effect=sqlite3.OperationalError):
            self.assertEqual(self._post("purge")[0], 200)
        self.assertIn(QUOTE, repr(self._mine()))
        self.assertEqual(self._post("purge"), (200, {"ok": True, "already": True}))
        self.assertEqual(self._mine(), [])

    def test_a_late_removal_of_a_restored_world_keeps_its_jobs(self) -> None:
        self._finished()
        self._post("delete")
        _, listed, _ = self.server.json("GET", "/api/worlds/trash")
        entry = listed["worlds"][0]["deletedAt"]
        self._post("restore")
        answer = self._post("purge", deletedAt=entry)
        self.assertEqual(answer, (200, {"ok": True, "already": True}))
        self.assertIn(QUOTE, repr(self._mine()))

    def test_a_queue_that_cannot_be_opened_does_not_stop_the_removal(self) -> None:
        self._post("delete")
        with (
            patch.object(self.jobs, "_store", None),
            patch.object(self.jobs, "_store_factory", side_effect=OSError("no queue")),
        ):
            self.assertEqual(self._post("purge"), (200, {"ok": True}))
        self.assertFalse(world_catalog.world_db_path(self.world, paths=self.paths).exists())
        self.logger.event.assert_called_once_with(
            "error", "assistant.world_jobs_kept", world_id=self.world, error_type="OSError"
        )

    def test_a_damaged_world_takes_its_jobs_along_also_on_a_repeat(self) -> None:
        self._finished()
        self._damage()
        with patch.object(AssistantJobStore, "forget_world", side_effect=sqlite3.OperationalError):
            self.assertEqual(self._post("purge-damaged")[0], 200)
        self.assertIn(QUOTE, repr(self._mine()))
        self.assertEqual(self._post("purge-damaged")[0], 404)
        self.assertEqual(self._mine(), [])

    def test_a_world_put_aside_keeps_its_jobs(self) -> None:
        """It has no file at its place, but it can still be restored."""
        self._finished()
        self._damage()
        damaged_worlds.put_aside(self.world, self.paths)
        self._post("purge")
        self.assertIn(QUOTE, repr(self._mine()))


if __name__ == "__main__":
    unittest.main()
