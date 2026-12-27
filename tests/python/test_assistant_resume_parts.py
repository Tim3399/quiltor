"""A world extraction goes on from its first part without an answer (T-346).

Every run here goes through the real job queue, the real runner and the real AssistantRuntime;
only the model is staged. It notes which chapter each call carried, so a part that was asked
twice shows.
"""

from __future__ import annotations

import itertools
import json
import sqlite3
import tempfile
import threading
import unittest
from contextlib import closing
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.infrastructure.persistence import assistant_jobs
from quiltor.infrastructure.persistence.assistant_jobs import AssistantJobStore
from quiltor.modules.assistant import kept_parts
from quiltor.modules.assistant.engines import SERVER, WEBLLM
from quiltor.modules.assistant.jobs import AssistantJobRunner
from quiltor.modules.assistant.kept_parts import KeptParts
from quiltor.modules.assistant.ports import InferenceContextTooLargeError
from tests.python.narrowing import present
from tests.python.test_assistant_budget import EXTRACTION, REPLY
from tests.python.test_assistant_jobs import (
    WORLD_ID,
    FakeInteractionLogger,
    FakeWorldAccess,
    SilentLogger,
    TestMetrics,
    create_world_file,
)
from tests.python.test_assistant_partial_extraction import (
    Engine,
    LongChapterTests,
    body,
    late,
    names,
    person,
    runtime_for,
)
from tests.python.test_assistant_relay_engine import PATIENCE

LETTERS = "ABCDE"


def request(letters: str = LETTERS, **changes: Any) -> dict[str, Any]:
    """What the route stores for a world update of these chapters, one group and part each."""
    chapters = [
        {"id": f"c-{letter}", "title": f"Kapitel {letter}", "body": body(letter), "note": ""}
        for letter in letters
    ]
    return {
        "question": EXTRACTION,
        "history": [],
        "chapterIds": [chapter["id"] for chapter in chapters],
        "runBatches": True,
        "mode": "world_extraction",
        "language": "de",
        "engine": {"kind": SERVER, "grammar": False},
        "worldId": WORLD_ID,
        "progressId": None,
        "manuscript": {"chapters": chapters},
        "figures": {"nodes": [], "edges": [], "timeline": []},
        "worldRevision": 0,
        **changes,
    }


class ResumeTestCase(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.data = Path(tmp.name)
        create_world_file(self.data)
        self.path = self.data / "assistant-jobs.sqlite3"
        self.count = 0

    def runner(self, engine: Any, release: str = "3.27.0") -> AssistantJobRunner:
        engine.heavy = {body(letter) for letter in LETTERS}
        runner = AssistantJobRunner(
            runtime_for(engine),
            store_factory=lambda: AssistantJobStore(self.path),
            interaction_logger=FakeInteractionLogger(),
            world_access=FakeWorldAccess(self.data),
            structured_logger=SilentLogger(),
            metrics=TestMetrics(),
            client_runtime_factory=lambda _job, _request: runtime_for(engine),
            release=release,
        )
        self.addCleanup(runner.close, PATIENCE)
        return runner

    def submit(self, runner: AssistantJobRunner, payload: dict[str, Any], owner: str) -> str:
        self.count += 1
        job, _ = runner.submit(
            owner_sub=owner,
            world_id=WORLD_ID,
            idempotency_key=f"key-{self.count}",
            intent={"n": self.count},
            execution=payload,
            engine_kind=payload["engine"]["kind"],
        )
        return job["id"]

    def run_job(
        self, engine: Any, payload: dict[str, Any], owner: str = "alice", release: str = "3.27.0"
    ) -> dict[str, Any]:
        runner = self.runner(engine, release)
        try:
            job_id = self.submit(runner, payload, owner)
            return runner.wait(job_id, owner, WORLD_ID, timeout=PATIENCE)
        finally:
            runner.close(PATIENCE)

    def stored_request(self, job_id: str) -> dict[str, Any]:
        with closing(sqlite3.connect(self.path)) as database:
            row = database.execute(
                "SELECT request_json FROM assistant_jobs WHERE id=?", (job_id,)
            ).fetchone()
        return json.loads(row[0])


class GoingOnTests(ResumeTestCase):
    def test_it_asks_from_part_k_on_and_ends_as_if_nothing_had_failed(self):
        whole = self.run_job(Engine(), request())
        for kind in (SERVER, WEBLLM):
            with self.subTest(engine=kind):
                payload = request(engine={"kind": kind, "grammar": False})
                first = self.run_job(Engine({"C": late}), payload)
                self.assertEqual(first["status"], "completed", first["error"])
                self.assertEqual(first["resumePart"], 3)

                engine = Engine()
                second = self.run_job(engine, {**payload, "resumeFrom": first["id"]})
                self.assertEqual(engine.calls, ["C", "D", "E"])
                self.assertNotIn("resumePart", second)
                for key in ("proposals", "proposalEnvelopes", "proposalGroups", "extraction"):
                    self.assertEqual(second["result"][key], whole["result"][key], key)
        self.assertEqual(
            names(whole["result"]), ["Alrun", "Bertolt", "Cosima", "Dankwart", "Eilika"]
        )

    def test_a_part_after_the_gap_is_taken_when_the_gap_brought_nothing_new(self):
        first = self.run_job(Engine({"C": late}), request())
        engine = Engine()
        engine.reply = lambda _letter: {**REPLY, "proposals": []}
        second = self.run_job(engine, request(resumeFrom=first["id"]))
        self.assertEqual(engine.calls, ["C"])
        self.assertEqual(names(second["result"]), ["Alrun", "Bertolt", "Dankwart", "Eilika"])

    def test_a_second_failure_goes_on_from_where_that_one_was(self):
        first = self.run_job(Engine({"B": late, "C": late}), request())
        self.assertEqual(first["resumePart"], 2)
        second = self.run_job(Engine({"D": late}), request(resumeFrom=first["id"]))
        self.assertEqual(second["resumePart"], 4)
        engine = Engine()
        third = self.run_job(engine, request(resumeFrom=second["id"]))
        self.assertEqual(engine.calls, ["D", "E"])
        self.assertEqual(len(names(third["result"])), 5)

    def test_a_first_part_that_failed_offers_nothing_to_go_on_from(self):
        self.assertNotIn("resumePart", self.run_job(Engine({"A": late}), request()))

    def test_the_count_goes_past_a_part_that_can_never_be_answered(self):
        def too_large() -> Exception:
            return InferenceContextTooLargeError("too large")

        job = self.run_job(Engine({"B": too_large}), request())
        self.assertFalse(job["result"]["extraction"]["complete"])
        self.assertNotIn("resumePart", job)
        self.assertEqual(
            self.run_job(Engine({"B": too_large, "D": late}), request())["resumePart"], 4
        )

    def test_parts_of_one_chapter_are_kept_too(self):
        states: list[dict[str, Any]] = []

        def save(state: dict[str, Any]) -> None:
            states.append(json.loads(json.dumps(state)))

        for batches in (True, False):
            with self.subTest(run_batches=batches):
                states.clear()
                chapter = LongChapterTests()
                whole, *_ = chapter.run_chapter(
                    chapter.engine(lambda _part: None), run_batches=batches
                )
                first = chapter.engine(lambda part: late() if part == 3 else None)
                chapter.run_chapter(first, run_batches=batches, kept=KeptParts("x", None, save))
                self.assertEqual(states[-1]["next"], 3)

                second = chapter.engine(lambda _part: None)
                reports: list[tuple[int, int]] = []
                options: dict[str, Any] = {}
                if not batches:
                    options["on_part"] = lambda *report, seen=reports: seen.append(report)
                result, *_ = chapter.run_chapter(
                    second,
                    run_batches=batches,
                    kept=KeptParts("x", states[-1], save),
                    **options,
                )
                # Only the failed part is asked: it brought no proposal, so the later ones hold.
                self.assertEqual({part for part, _ in second.payloads}, {1})
                failed = {content for part, content in first.payloads if part == 3}
                self.assertEqual({content for _, content in second.payloads}, failed)
                self.assertFalse((result.get("extraction") or {}).get("missing"))
                self.assertEqual(result["proposals"], whole["proposals"])
                if not batches:
                    self.assertEqual([part for part, _ in reports][:3], [1, 2, 3])
                    self.assertGreater(reports[0][1], 1)


class ChangedTests(ResumeTestCase):
    """What a changed input does: the run starts with the first part."""

    def test_any_change_of_what_is_read_starts_again(self):
        changed = request()
        changed["manuscript"]["chapters"][3]["note"] = "Neu."
        other_world = {"nodes": [{"id": "n1", "name": "Nora", "type": "person"}], "edges": []}
        first = self.run_job(Engine({"C": late}), request())
        for what, payload, release in (
            ("chapter", changed, "3.27.0"),
            ("world", request(figures=other_world), "3.27.0"),
            ("language", request(language="en"), "3.27.0"),
            ("engine", request(engine={"kind": WEBLLM, "grammar": True}), "3.27.0"),
            ("selection", request("ABCD"), "3.27.0"),
            ("version", request(), "3.28.0"),
        ):
            with self.subTest(what):
                engine = Engine()
                self.run_job(engine, {**payload, "resumeFrom": first["id"]}, release=release)
                self.assertEqual(engine.calls, list(LETTERS[: len(payload["chapterIds"])]))

    def test_another_model_starts_again(self):
        first = self.run_job(Engine({"C": late}), request())
        engine = Engine()
        vars(engine)["model_identity"] = "another"
        self.run_job(engine, request(resumeFrom=first["id"]))
        self.assertEqual(engine.calls, list(LETTERS))

    def test_another_model_in_the_browser_starts_again(self):
        browser = {"engine": {"kind": WEBLLM, "grammar": True}}
        for before, after, calls in (
            ({"engineModel": "one"}, {"engineModel": "two"}, "ABCDE"),
            ({"engineModel": "one"}, {}, "ABCDE"),
            ({}, {"engineModel": "one"}, "ABCDE"),
            ({"engineModel": "one"}, {"engineModel": "one"}, "CDE"),
        ):
            with self.subTest(before=before, after=after):
                first = self.run_job(Engine({"C": late}), request(**browser, **before))
                self.assertEqual(first["resumePart"], 3)
                engine = Engine()
                payload = request(**browser, **after, resumeFrom=first["id"])
                self.run_job(engine, payload)
                self.assertEqual(engine.calls, list(calls))

    def test_a_chapter_that_is_not_read_changes_nothing(self):
        payload = request()
        payload["manuscript"]["chapters"].append(
            {"id": "c-x", "title": "Später", "body": "Noch nicht.", "note": ""}
        )
        first = self.run_job(Engine({"C": late}), request())
        engine = Engine()
        self.run_job(engine, {**payload, "resumeFrom": first["id"]})
        self.assertEqual(engine.calls, ["C", "D", "E"])

    def test_the_parts_of_another_account_are_not_read(self):
        first = self.run_job(Engine({"C": late}), request())
        engine = Engine()
        self.run_job(engine, request(resumeFrom=first["id"]), owner="bob")
        self.assertEqual(engine.calls, list(LETTERS))

    def test_an_unknown_job_is_a_run_from_the_first_part(self):
        engine = Engine()
        job = self.run_job(engine, request(resumeFrom="gone"))
        self.assertEqual((job["status"], engine.calls), ("completed", list(LETTERS)))


class RestartTests(ResumeTestCase):
    def test_a_server_job_goes_on_by_itself_after_a_restart(self):
        reached, release = threading.Event(), threading.Event()
        ended = Engine()

        def hold(letter: str) -> None:
            if letter == "C":
                reached.set()
                release.wait(PATIENCE)

        ended.after = hold
        before = self.runner(ended)
        self.addCleanup(release.set)
        job_id = self.submit(before, request(), "alice")
        self.assertTrue(reached.wait(PATIENCE))

        # The next process starts alone on the folder and takes the job again.
        engine = Engine()
        after = self.runner(engine)
        done = after.wait(job_id, "alice", WORLD_ID, timeout=PATIENCE)
        self.assertEqual(engine.calls, ["C", "D", "E"])
        self.assertEqual(len(names(done["result"])), 5)

    def _client_job(self, kept: dict[str, Any]) -> tuple[AssistantJobStore, str]:
        store = AssistantJobStore(self.path)
        job, _ = store.submit(
            owner_sub="alice",
            world_id=WORLD_ID,
            idempotency_key="client",
            intent={},
            execution=request(),
            engine_kind=WEBLLM,
        )
        claimed = present(store.claim_next_client())
        store.keep_parts(job["id"], kept, claimed_at=claimed["startedAt"])
        return store, job["id"]

    def test_a_browsers_job_that_lost_its_process_can_be_gone_on_from(self):
        kept = {"of": "x", "next": 4, "parts": []}
        store, job_id = self._client_job(kept)
        store.recover_interrupted()
        job = present(store.get(job_id, "alice", WORLD_ID))
        self.assertEqual((job["status"], job["errorType"]), ("failed", "client_unavailable"))
        self.assertEqual(job["resumePart"], 4)
        self.assertEqual(store.kept_parts(job_id, "alice", WORLD_ID), kept)
        self.assertIsNone(store.kept_parts(job_id, "bob", WORLD_ID))

    def test_a_running_job_shows_no_part_and_a_cancelled_one_keeps_none(self):
        store, job_id = self._client_job({"of": "x", "next": 4, "parts": []})
        self.assertNotIn("resumePart", present(store.get(job_id, "alice", WORLD_ID)))
        store.cancel(job_id, "alice", WORLD_ID)
        job = present(store.finish_failure(job_id, "", "timeout", 504))
        self.assertEqual(job["status"], "cancelled")
        self.assertEqual(self.stored_request(job_id), {})

    def test_a_claim_that_is_over_keeps_nothing(self):
        store, job_id = self._client_job({"of": "x", "next": 2, "parts": []})
        store.keep_parts(job_id, {"of": "x", "next": 9, "parts": []}, claimed_at="earlier")
        self.assertEqual(self.stored_request(job_id)["kept"]["next"], 2)


class StoredTests(ResumeTestCase):
    def test_what_stays_is_the_answers_and_not_the_text_that_was_sent(self):
        job = self.run_job(Engine({"C": late}), request())
        stored = self.stored_request(job["id"])
        self.assertEqual(set(stored), {"kept"})
        for part in stored["kept"]["parts"]:
            self.assertEqual(set(part), {"key", "result", "sent", "world", "ahead"})
            self.assertTrue(all(isinstance(length, int) for _id, length in part["sent"]))

    def test_a_whole_extraction_keeps_nothing(self):
        self.assertEqual(self.stored_request(self.run_job(Engine(), request())["id"]), {})

    def test_the_metrics_of_a_taken_part_stay_with_its_job(self):
        states: list[dict[str, Any]] = []
        steps = [{"step": "metrics", "promptTokens": 7}, {"step": "budget"}]
        result = {"proposals": [person("Ada")], "agentTrace": steps}
        part = {"key": "k", "result": result, "sent": [], "world": None, "ahead": 1}
        state = {"of": "x", "next": 2, "parts": [part]}
        for earlier, kept_steps in (("job-1", steps[1:]), ("", steps)):
            with self.subTest(earlier=earlier):
                kept = KeptParts("x", state, states.append, earlier=earlier)
                kept.lost(again=True)
                self.assertEqual(states[-1]["parts"][0]["result"]["agentTrace"], kept_steps)
                self.assertEqual(states[-1].get("from", ""), earlier)

    def test_parts_beyond_the_bound_are_asked_again(self):
        states: list[dict[str, Any]] = []
        kept = KeptParts("x", None, states.append)
        answer = {"proposals": [], "message": "x" * 600}
        with patch.object(kept_parts, "MAX_KEPT_BYTES", 1000):
            for key in ("a", "b", "c"):
                kept.keep(key, answer, [], None, 0)
            kept.keep("d", {"proposals": []}, [], None, 0)
            kept.lost(again=True)
        self.assertTrue(kept.gap)
        self.assertEqual([part["key"] for part in states[-1]["parts"]], ["a"])
        # The first part that is not there, not the one that failed later.
        self.assertEqual(states[-1]["next"], 2)


class MovedTests(ResumeTestCase):
    """The parts are kept once: with the job that can be gone on from (D-838)."""

    def kept_by(self, job: dict[str, Any]) -> int:
        return len(self.stored_request(job["id"]).get("kept", {}).get("parts", []))

    def test_they_move_to_the_job_that_went_on_and_ended_with_parts(self):
        first = self.run_job(Engine({"C": late}), request())
        before = self.kept_by(first)
        self.assertGreater(before, 0)
        second = self.run_job(Engine({"D": late}), request(resumeFrom=first["id"]))
        self.assertEqual(self.stored_request(first["id"]), {})
        self.assertGreater(self.kept_by(second), 0)
        store = AssistantJobStore(self.path)
        self.assertNotIn("resumePart", present(store.get(first["id"], "alice", WORLD_ID)))
        third = self.run_job(Engine({"E": late}), request(resumeFrom=second["id"]))
        self.assertEqual(self.stored_request(second["id"]), {})
        self.assertEqual(third["resumePart"], 5)

    def test_a_whole_run_and_one_without_parts_leave_them(self):
        first = self.run_job(Engine({"C": late}), request())
        before = self.stored_request(first["id"])
        self.run_job(Engine(), request(resumeFrom=first["id"]))
        self.assertEqual(self.stored_request(first["id"]), before)
        # Another question: nothing of the first job fits, and the first part fails.
        other = request(resumeFrom=first["id"], language="en")
        self.assertNotIn("resumePart", self.run_job(Engine({"A": late}), other))
        self.assertEqual(self.stored_request(first["id"]), before)
        # The second part fails: this job has a part of its own, and took none (F-N20s8-3).
        self.assertEqual(self.run_job(Engine({"B": late}), other)["resumePart"], 2)
        self.assertEqual(self.stored_request(first["id"]), before)

    def _going_on(self, runner: str = "") -> tuple[AssistantJobStore, str, str]:
        """A browser's job that went on from an ended one and has stored their parts."""
        first = self.run_job(Engine({"C": late}), request())
        store = AssistantJobStore(self.path)
        store.runner = runner
        job, _ = store.submit(
            owner_sub="alice",
            world_id=WORLD_ID,
            idempotency_key="later",
            intent={},
            execution=request(resumeFrom=first["id"]),
            engine_kind=WEBLLM,
        )
        present(store.claim_next_client())
        store.keep_parts(job["id"], {"of": "x", "next": 4, "parts": [], "from": first["id"]})
        return store, first["id"], job["id"]

    def test_a_cancelled_run_leaves_them(self):
        store, first, later = self._going_on()
        before = self.stored_request(first)
        store.cancel(later, "alice", WORLD_ID)
        store.keep_parts(later, {"of": "x", "next": 9, "parts": [], "from": first})
        self.assertEqual(self.stored_request(later)["kept"]["next"], 4)
        store.finish_failure(later, "", "timeout", 504)
        self.assertEqual(self.stored_request(first), before)
        self.assertEqual(self.stored_request(later), {})

    def test_they_move_too_when_the_process_ended(self):
        store, first, later = self._going_on()
        store.recover_interrupted()
        self.assertEqual(self.stored_request(first), {})
        self.assertEqual(present(store.get(later, "alice", WORLD_ID))["resumePart"], 4)

    def test_they_move_too_when_a_neighbour_releases_the_job(self):
        store, first, later = self._going_on("ended-process")
        self.assertEqual(store.release_runner("ended-process"), 1)
        self.assertEqual(self.stored_request(first), {})
        self.assertEqual(present(store.get(later, "alice", WORLD_ID))["resumePart"], 4)

    def test_a_job_started_again_still_names_where_its_parts_came_from(self):
        states: list[dict[str, Any]] = []
        own = {"of": "x", "next": 3, "parts": [], "from": "job-1"}
        KeptParts("x", own, states.append).lost(again=True)
        self.assertEqual(states[-1]["from"], "job-1")
        # Another release reads anew: the parts of the first job stay there.
        KeptParts("y", own, states.append).lost(again=True)
        self.assertNotIn("from", states[-1])

    def test_the_later_job_is_read_once_whatever_else_has_ended(self):
        AssistantJobStore(self.path)
        with closing(sqlite3.connect(self.path)) as database:
            plan = database.execute(
                f"EXPLAIN QUERY PLAN {assistant_jobs.MOVE_PARTS}", {"now": ""}
            ).fetchall()
        steps = " | ".join(str(step[3]) for step in plan)
        self.assertIn("LIST SUBQUERY", steps)
        self.assertNotIn("CORRELATED", steps)

    def test_a_world_that_is_gone_gets_no_parts_again(self):
        store, first, later = self._going_on()
        self.assertEqual(store.forget_world("alice", WORLD_ID), [later])
        store.keep_parts(later, {"of": "x", "next": 9, "parts": []})
        self.assertEqual(self.stored_request(later), {})
        self.assertIsNone(store.get(first, "alice", WORLD_ID))


class BoundTests(ResumeTestCase):
    """What the ended jobs of one account take in the queue file (F-N20s8-2)."""

    LIMIT = 10_000

    def setUp(self) -> None:
        super().setUp()
        limit = patch.object(assistant_jobs, "MAX_ENDED_BYTES", self.LIMIT)
        limit.start()
        self.addCleanup(limit.stop)
        # One step on per call: Windows' clock can give two ends the same time (F-N20s10-4).
        start = datetime.now(UTC)
        steps = itertools.count()
        clock = patch.object(
            assistant_jobs,
            "_now",
            lambda: (start + timedelta(seconds=next(steps))).isoformat(),
        )
        clock.start()
        self.addCleanup(clock.stop)
        self.store = AssistantJobStore(self.path)

    def running(self, owner: str) -> str:
        self.count += 1
        job, _ = self.store.submit(
            owner_sub=owner,
            world_id=WORLD_ID,
            idempotency_key=f"key-{self.count}",
            intent={},
            execution={},
            engine_kind=WEBLLM,
        )
        present(self.store.claim_next_client())
        return job["id"]

    def ended(self, owner: str, earlier: str = "", *, whole: bool = False) -> str:
        """A job that ends with an answer of 2000 characters, and 2000 of parts unless whole."""
        job = self.running(owner)
        if not whole:
            kept = {"of": "x", "next": 2, "parts": ["ä" * 1000]}
            self.store.keep_parts(job, {**kept, "from": earlier} if earlier else kept)
        present(self.store.finish_success(job, {"message": "x" * 2000}, "", keep_parts=not whole))
        return job

    def held(self, owner: str) -> tuple[int, list[str]]:
        with closing(sqlite3.connect(self.path)) as database:
            rows = database.execute(
                "SELECT id, request_json, result_json FROM assistant_jobs "
                "WHERE owner_sub=? ORDER BY finished_at",
                (owner,),
            ).fetchall()
        size = sum(len(text.encode()) for row in rows for text in row[1:] if text)
        return size, [row[0] for row in rows]

    def test_the_oldest_go_and_another_accounts_jobs_stay(self):
        others = [self.ended("bob"), self.ended("bob")]
        ways: list[tuple[str, dict[str, Any]]] = [
            ("fresh partial jobs", {}),
            ("a chain that goes on", {"chain": True}),
            ("whole answers, as published", {"whole": True}),
        ]
        for way, options in ways:
            with self.subTest(way):
                jobs: list[str] = []
                for _ in range(12):
                    earlier = jobs[-1] if options.get("chain") and jobs else ""
                    jobs.append(self.ended("alice", earlier, whole=bool(options.get("whole"))))
                    self.assertLessEqual(self.held("alice")[0], self.LIMIT)
                left = self.held("alice")[1]
                self.assertGreater(len(left), 1)
                self.assertEqual(left, jobs[-len(left) :])
        self.assertEqual(self.held("bob")[1], others)

    def test_two_accounts_whose_jobs_end_at_once_are_counted_apart(self):
        jobs = {owner: [self.ended(owner), self.running(owner)] for owner in ("alice", "bob")}
        with patch.object(assistant_jobs, "MAX_ENDED_BYTES", 6000):
            self.store.recover_interrupted()
        for owner, both in jobs.items():
            self.assertEqual(self.held(owner)[1], both)

    def test_the_answer_that_just_came_stays_whatever_its_size(self):
        with patch.object(assistant_jobs, "MAX_ENDED_BYTES", 100):
            first = self.ended("alice")
            self.assertEqual(self.held("alice")[1], [first])
            second = self.ended("alice")
            self.assertEqual(self.held("alice")[1], [second])


if __name__ == "__main__":
    unittest.main()
