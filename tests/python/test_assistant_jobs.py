from __future__ import annotations

import sqlite3
import tempfile
import threading
import time
import unittest
from contextlib import closing
from pathlib import Path

import _isolation  # noqa: F401

from quiltor.infrastructure.persistence.assistant_jobs import AssistantJobStore
from quiltor.modules.assistant.extraction_run import reason_of
from quiltor.modules.assistant.jobs import (
    SERVER_JOB_SECONDS,
    AssistantJobRunner,
    IdempotencyConflict,
)
from quiltor.modules.assistant.ports import (
    InferenceDeadlineError,
    InferenceValidationError,
    TooManyOpenJobs,
)
from tests.python.narrowing import present

WORLD_ID = "a" * 32

# A busy CI runner sometimes needs more than 3 s; wait returns as soon as the job is done.
JOB_WAIT_SECONDS = 15


def intent(question: str) -> dict:
    return {
        "question": question,
        "history": [],
        "chapterIds": [],
        "runBatches": False,
        "language": "de",
    }


def execution(question: str) -> dict:
    return {
        **intent(question),
        "worldId": WORLD_ID,
        "progressId": None,
        "manuscript": {"chapters": []},
        "figures": {"nodes": [], "edges": []},
        "worldRevision": 0,
    }


class FakeAssistant:
    def __init__(self) -> None:
        self.started_first = threading.Event()
        self.release_first = threading.Event()
        self.lock = threading.Lock()
        self.active = 0
        self.max_active = 0
        self.calls: list[str] = []

    def reload(self) -> None:
        pass

    def complete(
        self,
        question,
        manuscript,
        figures,
        history,
        chapter_ids,
        run_batches,
        progress_id,
        language,
        **scope,
    ):
        with self.lock:
            self.active += 1
            self.max_active = max(self.max_active, self.active)
            self.calls.append(question)
        try:
            if question == "first":
                self.started_first.set()
                self.release_first.wait(timeout=5)
            return {"message": question, "proposals": [], "sources": []}
        finally:
            with self.lock:
                self.active -= 1


class FakeInteractionLogger:
    def record(
        self,
        question,
        response=None,
        *,
        error="",
        owner_sub="",
        world_id="",
        engine="server",
        provider="",
    ):
        return f"interaction-{question}"


class FakeWorldAccess:
    def __init__(self, data: Path) -> None:
        self.data = data
        self.current_revision = 0
        self.current_revisions = {"manuscript": 0, "figures": 0, "storyboards": 0}

    def exists(self, owner_sub: str, world_id: str) -> bool:
        return (self.data / "worlds" / f"{world_id}.sqlite3").exists()

    def revision(self, owner_sub: str, world_id: str) -> int:
        return self.current_revision

    def revisions(self, owner_sub: str, world_id: str) -> dict[str, int]:
        return dict(self.current_revisions)


class SilentLogger:
    def event(self, level, name, **fields):
        pass


class TestMetrics:
    def increment(self, name, value=1, **labels):
        pass

    def observe(self, name, value, **labels):
        pass

    def snapshot(self):
        return {}


def create_runner(
    assistant, data: Path, *, world_access: FakeWorldAccess | None = None, **options
) -> AssistantJobRunner:
    return AssistantJobRunner(
        assistant,
        store_factory=lambda: AssistantJobStore(data / "assistant-jobs.sqlite3"),
        interaction_logger=FakeInteractionLogger(),
        world_access=world_access or FakeWorldAccess(data),
        structured_logger=SilentLogger(),
        metrics=TestMetrics(),
        **options,
    )


def create_world_file(data: Path) -> None:
    worlds = data / "worlds"
    worlds.mkdir(parents=True, exist_ok=True)
    (worlds / f"{WORLD_ID}.sqlite3").touch()


class AssistantJobStoreTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / "assistant-jobs.sqlite3"
        self.store = AssistantJobStore(self.path)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_same_idempotency_key_returns_the_same_job(self):
        first, created = self.store.submit(
            owner_sub="user",
            world_id=WORLD_ID,
            idempotency_key="request-1",
            intent=intent("hello"),
            execution=execution("hello"),
        )
        second, created_again = self.store.submit(
            owner_sub="user",
            world_id=WORLD_ID,
            idempotency_key="request-1",
            intent=intent("hello"),
            execution=execution("hello"),
        )

        self.assertTrue(created)
        self.assertFalse(created_again)
        self.assertEqual(first["id"], second["id"])

        with closing(sqlite3.connect(self.path)) as conn:
            count = conn.execute("SELECT COUNT(*) FROM assistant_jobs").fetchone()[0]
        self.assertEqual(count, 1)

    def test_same_key_with_different_intent_is_rejected(self):
        self.store.submit(
            owner_sub="user",
            world_id=WORLD_ID,
            idempotency_key="request-1",
            intent=intent("hello"),
            execution=execution("hello"),
        )
        with self.assertRaises(IdempotencyConflict):
            self.store.submit(
                owner_sub="user",
                world_id=WORLD_ID,
                idempotency_key="request-1",
                intent=intent("different"),
                execution=execution("different"),
            )

    def test_fresh_keys_are_distinct_user_actions_even_for_identical_prompts(self):
        first, created_first = self.store.submit(
            owner_sub="user",
            world_id=WORLD_ID,
            idempotency_key="request-a",
            intent=intent("same prompt"),
            execution=execution("same prompt"),
        )
        second, created_second = self.store.submit(
            owner_sub="user",
            world_id=WORLD_ID,
            idempotency_key="request-b",
            intent=intent("same prompt"),
            execution=execution("same prompt"),
        )

        self.assertTrue(created_first)
        self.assertTrue(created_second)
        self.assertNotEqual(first["id"], second["id"])

    def test_interrupted_running_job_is_requeued(self):
        job, _ = self.store.submit(
            owner_sub="user",
            world_id=WORLD_ID,
            idempotency_key="request-1",
            intent=intent("hello"),
            execution=execution("hello"),
        )
        claimed = present(self.store.claim_next_server())
        self.assertEqual(claimed["id"], job["id"])
        self.assertEqual(claimed["status"], "running")

        self.store.recover_interrupted()
        recovered = present(self.store.get(job["id"], "user", WORLD_ID))
        self.assertEqual(recovered["status"], "queued")
        self.assertIsNone(recovered["startedAt"])

    def test_queued_job_can_be_cancelled_without_running(self):
        job, _ = self.store.submit(
            owner_sub="user",
            world_id=WORLD_ID,
            idempotency_key="request-1",
            intent=intent("hello"),
            execution=execution("hello"),
        )
        cancelled = present(self.store.cancel(job["id"], "user", WORLD_ID))
        self.assertEqual(cancelled["status"], "cancelled")
        self.assertTrue(cancelled["cancelRequested"])

    def test_terminal_job_discards_the_world_snapshot_but_keeps_the_result(self):
        job, _ = self.store.submit(
            owner_sub="user",
            world_id=WORLD_ID,
            idempotency_key="request-1",
            intent=intent("hello"),
            execution=execution("hello"),
        )
        self.store.claim_next_server()
        result = {"ok": True, "message": "done", "proposals": [], "sources": []}
        terminal = present(self.store.finish_success(job["id"], result, "interaction-1"))

        self.assertEqual(terminal["status"], "completed")
        self.assertEqual(terminal["result"], result)
        with closing(sqlite3.connect(self.path)) as conn:
            request_json = conn.execute(
                "SELECT request_json FROM assistant_jobs WHERE id=?", (job["id"],)
            ).fetchone()[0]
        self.assertEqual(request_json, "{}")


class AssistantJobLimitTests(unittest.TestCase):
    """At most `max_open` queued or running jobs per owner (T-58 P6)."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.store = AssistantJobStore(Path(self.tmp.name) / "assistant-jobs.sqlite3")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _submit(self, key: str, *, owner: str = "user", max_open: int | None = 2):
        return self.store.submit(
            owner_sub=owner,
            world_id=WORLD_ID,
            idempotency_key=key,
            intent=intent("hello"),
            execution=execution("hello"),
            max_open=max_open,
        )

    def test_the_job_beyond_the_limit_is_refused(self):
        self._submit("a")
        self._submit("b")
        with self.assertRaises(TooManyOpenJobs) as refused:
            self._submit("c")
        self.assertEqual(refused.exception.limit, 2)
        with closing(sqlite3.connect(self.store.path)) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM assistant_jobs").fetchone()[0], 2)

    def test_a_running_job_counts_as_open(self):
        self._submit("a")
        self._submit("b")
        present(self.store.claim_next_server())
        with self.assertRaises(TooManyOpenJobs):
            self._submit("c")

    def test_finished_jobs_do_not_count(self):
        first, _ = self._submit("a")
        self._submit("b")
        self.store.cancel(first["id"], "user", WORLD_ID)
        job, created = self._submit("c")
        self.assertTrue(created)
        self.assertEqual(job["status"], "queued")

    def test_a_retry_with_the_old_key_is_no_refusal_at_the_limit(self):
        first, _ = self._submit("a")
        self._submit("b")
        again, created = self._submit("a")
        self.assertFalse(created)
        self.assertEqual(again["id"], first["id"])

    def test_the_limit_is_counted_per_owner(self):
        self._submit("a")
        self._submit("b")
        job, created = self._submit("a", owner="someone-else")
        self.assertTrue(created)
        self.assertEqual(job["status"], "queued")

    def test_without_a_limit_nothing_is_refused(self):
        for index in range(10):
            _, created = self._submit(f"key-{index}", max_open=None)
            self.assertTrue(created)


class AssistantJobRunnerTests(unittest.TestCase):
    def test_runner_is_lazy_until_started_or_used(self):
        with tempfile.TemporaryDirectory() as tmp_name:
            data = Path(tmp_name)
            runner = create_runner(FakeAssistant(), data)
            try:
                self.assertFalse((data / "assistant-jobs.sqlite3").exists())
            finally:
                runner.close()

    def test_missing_world_fails_without_recreating_the_world_database(self):
        with tempfile.TemporaryDirectory() as tmp_name:
            data = Path(tmp_name)
            runner = create_runner(FakeAssistant(), data)
            try:
                job, _ = runner.submit(
                    owner_sub="user",
                    world_id=WORLD_ID,
                    idempotency_key="missing-world",
                    intent=intent("hello"),
                    execution=execution("hello"),
                )
                terminal = runner.wait(job["id"], "user", WORLD_ID, timeout=JOB_WAIT_SECONDS)
                self.assertEqual(terminal["status"], "failed")
                self.assertFalse((data / "worlds" / f"{WORLD_ID}.sqlite3").exists())
            finally:
                runner.close()

    def test_runner_never_executes_two_inferences_at_once(self):
        with tempfile.TemporaryDirectory() as tmp_name:
            data = Path(tmp_name)
            create_world_file(data)
            assistant = FakeAssistant()
            runner = create_runner(assistant, data)
            try:
                first, _ = runner.submit(
                    owner_sub="user",
                    world_id=WORLD_ID,
                    idempotency_key="first-key",
                    intent=intent("first"),
                    execution=execution("first"),
                )
                self.assertTrue(assistant.started_first.wait(timeout=2))

                second, _ = runner.submit(
                    owner_sub="user",
                    world_id=WORLD_ID,
                    idempotency_key="second-key",
                    intent=intent("second"),
                    execution=execution("second"),
                )
                time.sleep(0.15)
                queued = present(runner.get(second["id"], "user", WORLD_ID))
                self.assertEqual(queued["status"], "queued")
                self.assertEqual(assistant.max_active, 1)

                assistant.release_first.set()
                first_done = runner.wait(first["id"], "user", WORLD_ID, timeout=JOB_WAIT_SECONDS)
                second_done = runner.wait(second["id"], "user", WORLD_ID, timeout=JOB_WAIT_SECONDS)
                self.assertEqual(first_done["status"], "completed")
                self.assertEqual(second_done["status"], "completed")
                self.assertEqual(assistant.calls, ["first", "second"])
                self.assertEqual(assistant.max_active, 1)
            finally:
                assistant.release_first.set()
                runner.close()

    def test_world_changed_during_inference_returns_no_actionable_proposals(self):
        class ProposalAssistant(FakeAssistant):
            def complete(self, *args, **kwargs):
                result = super().complete(*args, **kwargs)
                return {
                    **result,
                    "proposals": [
                        {
                            "kind": "create_element",
                            "tempId": "new:ari",
                            "element": {"name": "Ari", "type": "person"},
                        }
                    ],
                    "agentTrace": [
                        {
                            "step": "resolve_before_create",
                            "proof": {
                                "checked": True,
                                "worldRevision": 4,
                            },
                        }
                    ],
                }

        with tempfile.TemporaryDirectory() as tmp_name:
            data = Path(tmp_name)
            create_world_file(data)
            assistant = ProposalAssistant()
            access = FakeWorldAccess(data)
            access.current_revision = 5
            runner = create_runner(assistant, data, world_access=access)
            try:
                request = execution("create Ari")
                request["worldRevision"] = 4
                job, _ = runner.submit(
                    owner_sub="user",
                    world_id=WORLD_ID,
                    idempotency_key="stale-world",
                    intent=intent("create Ari"),
                    execution=request,
                )

                terminal = runner.wait(job["id"], "user", WORLD_ID, timeout=JOB_WAIT_SECONDS)

                self.assertEqual(terminal["status"], "completed")
                result = terminal["result"]
                self.assertEqual(result["proposals"], [])
                self.assertEqual(result["sources"], [])
                self.assertEqual(
                    result["staleWorld"],
                    {"expectedRevision": 4, "currentRevision": 5},
                )
                # [0] is the engine step (T-61 part 9), the runtime's own steps follow.
                self.assertEqual(result["agentTrace"][0], {"step": "engine", "engine": "server"})
                proof = result["agentTrace"][1]["proof"]
                self.assertTrue(proof["stale"])
                self.assertFalse(proof["applicable"])
                self.assertEqual(result["agentTrace"][-1]["step"], "stale_world")
            finally:
                runner.close()

    def test_storyboard_changed_during_inference_invalidates_planning_sources(self):
        class PlanningAssistant(FakeAssistant):
            def complete(self, *args, **kwargs):
                super().complete(*args, **kwargs)
                return {
                    "message": "Eine mögliche Szene.",
                    "proposals": [],
                    "citations": ["storyboard:idea"],
                    "sources": [
                        {
                            "id": "storyboard:idea",
                            "kind": "storyboard-note",
                            "contextClass": "planning",
                            "title": "Ideen",
                            "text": "Vielleicht.",
                            "target": {"workspace": "storyboard", "id": "idea"},
                        }
                    ],
                    "agentTrace": [],
                }

        with tempfile.TemporaryDirectory() as tmp_name:
            data = Path(tmp_name)
            create_world_file(data)
            access = FakeWorldAccess(data)
            access.current_revisions["storyboards"] = 5
            runner = create_runner(PlanningAssistant(), data, world_access=access)
            try:
                request = execution("Was ist für die Szene geplant?")
                request["documentRevisions"] = {
                    "manuscript": 0,
                    "figures": 0,
                    "storyboards": 4,
                }
                job, _ = runner.submit(
                    owner_sub="user",
                    world_id=WORLD_ID,
                    idempotency_key="stale-storyboard",
                    intent=intent("Was ist für die Szene geplant?"),
                    execution=request,
                )

                terminal = runner.wait(job["id"], "user", WORLD_ID, timeout=JOB_WAIT_SECONDS)

                result = terminal["result"]
                self.assertEqual(result["sources"], [])
                self.assertEqual(result["citations"], [])
                self.assertEqual(result["proposals"], [])
                self.assertEqual(result["staleContext"]["changedDocuments"], ["storyboards"])
                self.assertEqual(result["agentTrace"][-1]["step"], "stale_context")
            finally:
                runner.close()

    def test_cancelling_running_job_does_not_start_next_inference_early(self):
        with tempfile.TemporaryDirectory() as tmp_name:
            data = Path(tmp_name)
            create_world_file(data)
            assistant = FakeAssistant()
            runner = create_runner(assistant, data)
            try:
                first, _ = runner.submit(
                    owner_sub="user",
                    world_id=WORLD_ID,
                    idempotency_key="first-key",
                    intent=intent("first"),
                    execution=execution("first"),
                )
                self.assertTrue(assistant.started_first.wait(timeout=2))
                runner.cancel(first["id"], "user", WORLD_ID)

                second, _ = runner.submit(
                    owner_sub="user",
                    world_id=WORLD_ID,
                    idempotency_key="second-key",
                    intent=intent("second"),
                    execution=execution("second"),
                )
                time.sleep(0.15)
                first_state = present(runner.get(first["id"], "user", WORLD_ID))
                second_state = present(runner.get(second["id"], "user", WORLD_ID))
                self.assertEqual(first_state["status"], "running")
                self.assertEqual(second_state["status"], "queued")
                self.assertEqual(assistant.max_active, 1)

                assistant.release_first.set()
                first_done = runner.wait(first["id"], "user", WORLD_ID, timeout=JOB_WAIT_SECONDS)
                second_done = runner.wait(second["id"], "user", WORLD_ID, timeout=JOB_WAIT_SECONDS)
                self.assertEqual(first_done["status"], "cancelled")
                self.assertEqual(second_done["status"], "completed")
                self.assertEqual(assistant.max_active, 1)
            finally:
                assistant.release_first.set()
                runner.close()


#: The extraction's limit as the composition root passes it (the relay's JOB_TOTAL_SECONDS).
EXTRACTION_SECONDS = 2 * 60 * 60.0

#: What llama.cpp's peg-500 becomes in contract._http_error (D-T-399-1, D-T-399-3f).
PEG_500 = "The model produced output that does not match the expected peg-native format"


class StagedClock:
    """A clock that only moves when the staged engine says a call took its time."""

    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


class StagedEngine:
    """An inference engine without a model: each call takes ``seconds`` on the staged clock
    and then answers with what ``reply`` gives, or raises it."""

    identity = "http://staged"

    def __init__(self, clock: StagedClock, seconds: float, reply) -> None:
        self.clock = clock
        self.seconds = seconds
        self.reply = reply
        self.started: list[float] = []

    def reload(self) -> None:
        pass

    def status(self) -> dict:
        return {"available": True, "mode": "local", "reason": ""}

    def invoke(self, payload):
        self.started.append(self.clock.now)
        self.clock.now += self.seconds
        return self.reply(payload)

    def count_tokens(self, text: str) -> int:
        return 0

    def close(self) -> None:
        pass


def peg_500(payload):
    raise InferenceValidationError(PEG_500)


def plain_answer(payload):
    return {"message": "Fertig.", "citations": [], "proposals": []}


class PartsAssistant:
    """Calls its engine ``parts`` times, the way an extraction calls it once per part; an
    engine error ends the job, as a part that cannot go on does."""

    def __init__(self, inference, parts: int) -> None:
        self.inference = inference
        self.parts = parts

    def reload(self) -> None:
        pass

    def complete(self, question, *args, **scope):
        for _ in range(self.parts):
            self.inference.invoke({})
        return {"message": question, "proposals": [], "sources": []}


IN_PARTS_QUESTION = "Prüfe alle Kapitel auf Widersprüche."


class BatchEngine(StagedEngine):
    """A staged engine that answers every step of a batch group with a valid final answer."""

    def __init__(self, clock: StagedClock, seconds: float) -> None:
        super().__init__(clock, seconds, None)

    def invoke(self, payload):
        self.started.append(self.clock.now)
        self.clock.now += self.seconds
        name = payload.get("response_format", {}).get("json_schema", {}).get("name")
        final = {"message": "Geprüft.", "citations": [], "proposals": []}
        if name == "quiltor_read_tool_step":
            return {"step": {"action": "final", "final": final}}
        return final

    def count_tokens(self, text: str) -> int:
        return len(text) // 4


def in_parts_manuscript(chapters: int) -> dict:
    body = "Tarek ging zum Hafen und sah Mara. " * 160
    return {
        "chapters": [
            {"id": f"c{i}", "title": f"Kapitel {i}", "body": body} for i in range(chapters)
        ]
    }


def batch_groups(terminal: dict) -> list:
    trace = (terminal.get("result") or {}).get("agentTrace") or []
    return [step for step in trace if step.get("step") == "batch_group"]


def chat_runtime(engine):
    from test_assistant_runtime import _Progress, _ReadTools

    from quiltor.infrastructure.inference.token_cache import BoundedTokenCountCache
    from quiltor.modules.assistant import AssistantRuntime

    return AssistantRuntime(
        Path("."),
        Path("."),
        engine,
        progress=_Progress(),
        read_tools=_ReadTools(),
        token_cache=BoundedTokenCountCache(),
    )


class ServerJobDeadlineTests(unittest.TestCase):
    """A server-engine job ends at its total time (D-T-399-3f): 10 min for a chat, the relay's
    JOB_TOTAL_SECONDS for an extraction. Checked before each call; a running call finishes."""

    def _run(
        self,
        assistant,
        clock: StagedClock,
        mode: str = "chat",
        question: str = "Lege eine Zeitlinie für Tarek an.",
        extraction_seconds: float = EXTRACTION_SECONDS,
        **stored,
    ) -> dict:
        # The route stores runBatches true for every extraction (routes/assistant.py).
        in_parts = bool(stored.pop("runBatches", mode == "world_extraction"))
        with tempfile.TemporaryDirectory() as tmp_name:
            data = Path(tmp_name)
            create_world_file(data)
            runner = create_runner(
                assistant, data, extraction_job_seconds=extraction_seconds, clock=clock
            )
            try:
                job, _ = runner.submit(
                    owner_sub="user",
                    world_id=WORLD_ID,
                    idempotency_key=f"deadline-{mode}-{in_parts}",
                    intent={**intent(question), "runBatches": in_parts, "mode": mode},
                    execution={
                        **execution(question),
                        "mode": mode,
                        "runBatches": in_parts,
                        **stored,
                    },
                )
                return runner.wait(job["id"], "user", WORLD_ID, timeout=JOB_WAIT_SECONDS)
            finally:
                runner.close()

    def test_a_chat_that_keeps_failing_ends_as_timeout_and_calls_nothing_after_the_limit(self):
        clock = StagedClock()
        start = clock.now
        # Every call is a peg-500 that ran for 6 minutes, as the </think> loop does at
        # max_tokens; the repair path would otherwise keep asking.
        engine = StagedEngine(clock, 6 * 60.0, peg_500)
        runtime = chat_runtime(engine)
        terminal = self._run(runtime, clock)
        self.assertEqual(terminal["status"], "failed")
        self.assertEqual(terminal["errorType"], "timeout")
        self.assertTrue(engine.started)
        self.assertTrue(all(at < start + SERVER_JOB_SECONDS for at in engine.started))
        self.assertIs(runtime.inference, engine)  # the job's wrapper is given back

    def test_a_call_that_runs_past_the_limit_still_answers(self):
        clock = StagedClock()
        engine = StagedEngine(clock, SERVER_JOB_SECONDS + 60.0, plain_answer)
        terminal = self._run(PartsAssistant(engine, parts=1), clock)
        self.assertEqual(terminal["status"], "completed")
        self.assertEqual(len(engine.started), 1)

    def test_only_the_call_after_the_limit_is_refused(self):
        clock = StagedClock()
        engine = StagedEngine(clock, SERVER_JOB_SECONDS + 60.0, plain_answer)
        terminal = self._run(PartsAssistant(engine, parts=2), clock)
        self.assertEqual(terminal["status"], "failed")
        self.assertEqual(terminal["errorType"], "timeout")
        self.assertEqual(len(engine.started), 1)

    def _extract(self, seconds: float, limit: float) -> tuple[dict, BatchEngine, StagedClock]:
        """A world extraction of twelve chapters over the real AssistantRuntime."""
        clock = StagedClock()
        engine = BatchEngine(clock, seconds)
        terminal = self._run(
            chat_runtime(engine),
            clock,
            mode="world_extraction",
            question="Aktualisiere das Weltmodell aus den ausgewählten Manuskriptkapiteln.",
            extraction_seconds=limit,
            manuscript=in_parts_manuscript(12),
        )
        return terminal, engine, clock

    def test_an_extraction_runs_past_ten_minutes(self):
        terminal, engine, clock = self._extract(4 * 60.0, EXTRACTION_SECONDS)
        self.assertEqual(terminal["status"], "completed", terminal.get("error"))
        self.assertNotIn("missing", terminal["result"]["extraction"])
        self.assertGreater(clock.now - 1000.0, SERVER_JOB_SECONDS)
        self.assertGreater(engine.started[-1] - 1000.0, SERVER_JOB_SECONDS)

    def test_an_extraction_ends_at_the_limit_it_was_given(self):
        # T-568: the real runtime meets the limit, not a stand-in that only calls its engine.
        terminal, engine, _clock = self._extract(60.0, 150.0)
        self.assertEqual(engine.started, [1000.0, 1060.0, 1120.0])
        self.assertEqual(terminal["status"], "completed", terminal.get("error"))
        reasons = [item["reason"] for item in terminal["result"]["extraction"]["missing"]]
        self.assertIn("timeout", reasons)

    def test_a_chat_about_chosen_chapters_is_one_call_and_ends_at_ten_minutes(self):
        # N5: `runBatches` beside `chapterIds` reads nothing in parts, so it lengthens nothing.
        clock = StagedClock()
        start = clock.now
        engine = StagedEngine(clock, 6 * 60.0, peg_500)
        terminal = self._run(
            chat_runtime(engine),
            clock,
            runBatches=True,
            chapterIds=["c0"],
            manuscript=in_parts_manuscript(1),
        )
        self.assertEqual(terminal["status"], "failed")
        self.assertEqual(terminal["errorType"], "timeout")
        self.assertTrue(engine.started)
        self.assertTrue(all(at < start + SERVER_JOB_SECONDS for at in engine.started))

    def test_a_chat_read_in_parts_runs_past_ten_minutes(self):
        # "Read all chapters in parts" (AssistantDrawer, mode chat with runBatches) is
        # announced at 8 to 14 minutes; it takes the long limit (D-T-399-3f-B2, F-NB-1).
        # Driven through the real AssistantRuntime: several batch groups, valid answers.
        clock = StagedClock()
        engine = BatchEngine(clock, 0.0)
        runtime = chat_runtime(engine)
        manuscript = in_parts_manuscript(12)
        dry = self._run(
            runtime,
            clock,
            question=IN_PARTS_QUESTION,
            runBatches=True,
            progressId="p1",
            manuscript=manuscript,
        )
        self.assertEqual(dry["status"], "completed")
        calls = len(engine.started)
        self.assertGreater(len(batch_groups(dry)), 1)

        clock = StagedClock()
        # Each call takes long enough that the whole job runs 15 minutes on the clock.
        engine = BatchEngine(clock, 15 * 60.0 / calls)
        runtime = chat_runtime(engine)
        terminal = self._run(
            runtime,
            clock,
            question=IN_PARTS_QUESTION,
            runBatches=True,
            progressId="p1",
            manuscript=manuscript,
        )
        self.assertEqual(terminal["status"], "completed", terminal.get("error"))
        self.assertEqual(len(engine.started), calls)
        self.assertGreater(clock.now - 1000.0, SERVER_JOB_SECONDS)
        self.assertEqual(len(batch_groups(terminal)), len(batch_groups(dry)))

    def test_a_part_past_the_limit_is_lost_for_timeout(self):
        # extraction_run keeps its own reason per part; the server deadline lands on it.
        self.assertEqual(reason_of(InferenceDeadlineError(EXTRACTION_SECONDS)), "timeout")


if __name__ == "__main__":
    unittest.main()
