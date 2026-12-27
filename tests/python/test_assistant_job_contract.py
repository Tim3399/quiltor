"""The assistant job on the wire, against its contract (T-305).

The fixtures in `contracts/` are what the real store makes of the same story; the client's tests
read the same files. `npm run check:contracts` holds them to the schema.
"""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from typing import Any, cast
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.infrastructure.persistence.assistant_jobs import AssistantJobStore
from quiltor.infrastructure.persistence.sqlite import manuscript
from quiltor.modules.assistant.engines import (
    CLIENT_FAILURE_CODES,
    CLOUD_PROVIDERS,
    ENGINE_KINDS,
    EXTRACTION_FAILURE_CODES,
    SERVER,
    WEBLLM,
)
from quiltor.modules.identity.service import LocalIdentity
from tests.python.narrowing import present
from tests.python.test_assistant_jobs import JOB_WAIT_SECONDS, WORLD_ID, execution, intent
from tests.python.test_server_assistant import _LiveServerTestCase

CONTRACTS = Path(__file__).resolve().parents[2] / "contracts"
FIXTURES = CONTRACTS / "fixtures" / "application-api"
#: What differs from run to run: the id and the times.
VOLATILE = ("id", "createdAt", "startedAt", "finishedAt")


def fixture(name: str) -> dict[str, Any]:
    return json.loads((FIXTURES / f"{name}.v1.json").read_text(encoding="utf-8"))


def schema(name: str) -> dict[str, Any]:
    path = CONTRACTS / "application-api" / name / "v1.schema.json"
    return json.loads(path.read_text(encoding="utf-8"))


class JobFixtureTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = AssistantJobStore(Path(tmp.name) / "assistant-jobs.sqlite3")

    def _submit(self, engine: str = SERVER, progress_id: str | None = None) -> dict[str, Any]:
        job, _ = self.store.submit(
            owner_sub="alice",
            world_id=WORLD_ID,
            idempotency_key="key",
            intent=intent("Wer ist Tarek?"),
            execution=execution("Wer ist Tarek?"),
            progress_id=progress_id,
            engine_kind=engine,
        )
        return job

    def _claimed(self, engine: str = SERVER, progress_id: str | None = None) -> str:
        self._submit(engine, progress_id)
        server = engine == SERVER
        claim = self.store.claim_next_server if server else self.store.claim_next_client
        return present(claim())["id"]

    def _same(self, job: dict[str, Any] | None, name: str) -> None:
        made, expected = dict(present(job)), dict(fixture(f"assistant-job/{name}")["job"])
        self.assertEqual(set(made), set(expected))
        for key in VOLATILE:
            self.assertEqual(made.pop(key) is None, expected.pop(key) is None, key)
        self.assertEqual(made, expected)

    def test_a_queued_job(self):
        self._same(self._submit(), "queued")

    def test_a_partial_extraction(self):
        result = fixture("assistant-job/partial")["job"]["result"]
        job_id = self._claimed(progress_id="progress-1")
        self.store.keep_parts(job_id, {"of": "x", "next": 3, "parts": []})
        job = self.store.finish_success(job_id, result, "interaction-7", keep_parts=True)
        self._same(job, "partial")

    def test_a_failure_of_the_authors_own_engine(self):
        job_id = self._claimed(WEBLLM)
        job = self.store.finish_failure(job_id, "model not loaded", "engine_unavailable", 503)
        self._same(job, "failed-engine")

    def test_a_failed_extraction(self):
        job_id = self._claimed(progress_id="progress-1")
        detail = "part 1: the job took longer than 7200 s."
        job = self.store.finish_failure(job_id, detail, "extraction_incomplete", 503)
        self._same(job, "failed-extraction")

    def test_a_job_a_usage_limit_stopped(self):
        job = self.store.finish_failure(
            self._claimed(),
            "The usage limit is reached.",
            "assistant.quota_exceeded",
            429,
            reset_at="2026-12-28T00:00:00Z",
        )
        self._same(job, "failed-quota")

    def test_a_cancelled_job(self):
        self._same(self.store.cancel(self._submit()["id"], "alice", WORLD_ID), "cancelled")


class ClosedListTests(unittest.TestCase):
    """A code or an engine the server gains is a change of the contract."""

    def test_the_codes_of_engine_error(self):
        codes = schema("assistant-job")["$defs"]["engineError"]["properties"]["code"]["enum"]
        self.assertEqual(set(codes), CLIENT_FAILURE_CODES | EXTRACTION_FAILURE_CODES)

    def test_the_engines(self):
        answer = schema("assistant-job")["$defs"]["job"]["properties"]["engine"]["enum"]
        request = schema("assistant-job-request")["properties"]["engine"]["properties"]
        self.assertEqual(set(answer), ENGINE_KINDS)
        self.assertEqual(set(request["kind"]["enum"]), ENGINE_KINDS)
        self.assertEqual(set(request["provider"]["enum"]), CLOUD_PROVIDERS)


class JobRequestTests(_LiveServerTestCase):
    """The bodies of the request fixtures, posted to the real route."""

    def _post(self, name: str) -> tuple[int, dict[str, Any], MagicMock]:
        _, created = self._request(
            "POST", "/api/worlds/create", {"title": "Testwelt", "backupUrl": ""}
        )
        world_id = created["world"]["id"]
        owner = cast(LocalIdentity, self.app.identity).master_sub
        database = self.app.application.worlds.open(world_id, owner).paths.documents.database
        chapter = {"id": "c2", "title": "Zwei", "body": "Der Hafen.", "note": ""}
        manuscript.save({"chapters": [chapter]}, db_path=database)
        reply = {"message": "ok", "proposals": [], "sources": [], "agentTrace": []}
        assistant = MagicMock(complete=MagicMock(return_value=reply))
        body = {**fixture(f"assistant-job-request/{name}"), "worldId": world_id}
        # This server offers no browser engine; what it reads of the body is the same.
        body.pop("engine", None)
        with patch.object(self.app.assistant_jobs, "assistant", assistant):
            status, answer = self._request(
                "POST", "/api/assistant/jobs", body, headers={"Idempotency-Key": name}
            )
            if status == 202:
                self.app.assistant_jobs.wait(
                    answer["job"]["id"], owner, world_id, timeout=JOB_WAIT_SECONDS
                )
        return status, answer, assistant

    def test_a_question_becomes_a_job(self):
        status, answer, assistant = self._post("chat")
        self.assertEqual(status, 202, answer)
        self.assertEqual(set(answer), set(fixture("assistant-job/queued")))
        self.assertEqual(set(answer["job"]), set(fixture("assistant-job/queued")["job"]))
        call = assistant.complete.call_args
        self.assertEqual(call.args[0], "Wer ist Tarek?")
        self.assertEqual(call.args[3], [{"role": "user", "content": "Wo spielt Kapitel 1?"}])
        self.assertEqual(call.kwargs["mode"], "chat")

    def test_an_extraction_keeps_its_scope_and_its_progress_id(self):
        with patch.object(AssistantJobStore, "kept_parts", return_value=None) as kept:
            status, answer, assistant = self._post("extraction")
        self.assertEqual(status, 202, answer)
        self.assertEqual(answer["job"]["progressId"], "progress-1")
        self.assertEqual(assistant.complete.call_args.args[4:7], (["c2"], True, "progress-1"))
        self.assertEqual(
            kept.call_args.args[0], fixture("assistant-job-request/extraction")["resumeFrom"]
        )


if __name__ == "__main__":
    unittest.main()
