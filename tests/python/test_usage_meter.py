"""The metered server engine (T-584, D-584-b).

On a hosted deployment every call of the server engine is held in the ledger before it starts
and settled after it ends. A call without a price, or with limits that cannot be read, is
refused. The single local owner and the client engines are never metered.
"""

from __future__ import annotations

import io
import json
import logging
import os
import secrets
import sqlite3
import tempfile
import unittest
from contextlib import closing, suppress
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.bootstrap import build_identity, build_web_application
from quiltor.bootstrap.application import AssistantServices
from quiltor.bootstrap.web import build_usage_meter
from quiltor.infrastructure.identity.runtime import StdlibIdentityGateway
from quiltor.infrastructure.inference.endpoint import resolve_endpoint
from quiltor.infrastructure.inference.shared import contract
from quiltor.infrastructure.inference.shared.contract import InferenceHTTPError
from quiltor.infrastructure.inference.usage_limits_file import UsageLimitsSource
from quiltor.infrastructure.persistence.assistant_jobs import AssistantJobStore
from quiltor.infrastructure.persistence.assistant_usage import (
    AssistantUsageLedger,
    UsageWindows,
    ledger_path,
)
from quiltor.modules.assistant.engines import WEBLLM
from quiltor.modules.assistant.jobs import (
    SERVER_JOB_SECONDS,
    AssistantJobRunner,
    assistant_error_status,
    classify_assistant_error,
)
from quiltor.modules.assistant.ports import (
    IncompleteInferenceResponse,
    InferenceContextTooLargeError,
    InferenceTimeoutError,
    InferenceUnavailableError,
    InferenceValidationError,
)
from quiltor.modules.assistant.usage_cost import UsageTokens, call_cost_micro, hold_micro
from quiltor.modules.assistant.usage_meter import (
    ACCOUNT_BLOCKED,
    BUDGET_EXHAUSTED,
    QUOTA_EXCEEDED,
    UNMETERED_PRICE_VERSION,
    USAGE_UNAVAILABLE,
    UsageMeter,
    UsageRefused,
    reported_usage,
)
from quiltor.modules.assistant.usage_policy import LimitsPolicy
from quiltor.modules.identity.auth import IdentityConfiguration
from quiltor.modules.identity.service import DEFAULT_PREMIUM_ROLE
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
from tests.python.test_audit268_identity_support import (
    CLIENT_ID,
    ISSUER,
    PUBLIC_URL,
    FakeClock,
    FakeProvider,
    HostedHarness,
    LogCapture,
    assistant_fakes,
    make_directories,
)

MODEL = "gpt-x"
PROMPT_ESTIMATE = 1000
MAX_TOKENS = 500
JOB_WAIT_SECONDS = 15
CANARY = "canary-question-7f3a"

PRICE = {
    "version": "gpt-x-2026-12",
    "inputMicroPerMTok": 3_000_000,
    "outputMicroPerMTok": 15_000_000,
    "cacheReadMicroPerMTok": 300_000,
    "cacheWriteMicroPerMTok": 3_750_000,
    "inputSafetyFactor": 2,
}


def limits_document(prices: dict[str, Any], **changes: Any) -> dict[str, Any]:
    document = {
        "version": 1,
        "host": "quiltor-test",
        "periodAnchorDay": 1,
        "userDefaults": {"dayMicro": 500000, "monthMicro": 5000000, "overrunAllowanceMicro": 0},
        "hostLimits": {"admissionMicro": 170000000, "hardMicro": 180000000},
        "prices": prices,
    }
    return {**document, **changes}


def write_limits(folder: Path, prices: dict[str, Any], **changes: Any) -> Path:
    path = folder / "assistant-limits.json"
    path.write_text(json.dumps(limits_document(prices, **changes)), encoding="utf-8")
    return path


def rows(data: Path) -> list[dict[str, Any]]:
    path = ledger_path(data)
    if not path.exists():
        return []
    with closing(sqlite3.connect(path)) as conn:
        conn.row_factory = sqlite3.Row
        return [dict(row) for row in conn.execute("SELECT * FROM usage_calls ORDER BY id")]


class MeterEngine:
    """A server engine without a model: answers with what `reply` gives, or raises it."""

    identity = "http://meter"
    endpoint: Any = None

    def __init__(self, reply=None) -> None:
        self.reply = reply or (lambda payload: with_usage(1200, 300))
        self.payloads: list[dict[str, Any]] = []
        self.counted: list[str] = []

    def reload(self) -> None:
        pass

    def count_tokens(self, text: str) -> int:
        self.counted.append(text)
        return PROMPT_ESTIMATE

    def invoke(self, payload: dict[str, Any]) -> dict[str, Any]:
        self.payloads.append(payload)
        return self.reply(payload)

    def close(self) -> None:
        pass


def with_usage(prompt: int, completion: int) -> dict[str, Any]:
    return {
        "message": "Fertig.",
        "citations": [],
        "proposals": [],
        "_runtime": {"promptTokens": prompt, "completionTokens": completion},
    }


def plain_reply(payload: dict[str, Any]) -> dict[str, Any]:
    return {"message": "Fertig.", "citations": [], "proposals": []}


def raising(exc: Exception):
    def reply(payload: dict[str, Any]) -> dict[str, Any]:
        raise exc

    return reply


def question_payload(question: str = "Wer ist Mara?") -> dict[str, Any]:
    return {"messages": [{"role": "user", "content": question}], "max_tokens": MAX_TOKENS}


class QuestionAssistant:
    """Asks its engine the job's question `calls` times, the way the runtime calls it."""

    def __init__(self, inference, calls: int = 1) -> None:
        self.inference = inference
        self.calls = calls

    def reload(self) -> None:
        pass

    def complete(self, question, *args, **scope):
        for _ in range(self.calls):
            self.inference.invoke(question_payload(question))
        return {"message": "Fertig.", "proposals": [], "sources": []}

    def close(self) -> None:
        pass


class _RefusingPolicy(LimitsPolicy):
    def __init__(self, refusal: UsageRefused) -> None:
        super().__init__(UsageLimitsSource(None, SilentLogger()), UsageWindows)
        self.refusal = refusal
        self.seen: list[tuple[str, Any, bool]] = []

    def admit(self, owner_sub, totals, limits, in_job):
        self.seen.append((owner_sub, totals, in_job))
        return self.refusal


class _Folder(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.data = Path(self.tmp.name)

    def meter(self, limits_path: Path | None, *, policy=None, model: str = MODEL) -> UsageMeter:
        limits = UsageLimitsSource(limits_path, SilentLogger())
        return UsageMeter(
            ledger=AssistantUsageLedger(ledger_path(self.data)),
            limits=limits,
            policy=policy or LimitsPolicy(limits, UsageWindows),
            model=model,
        )

    def priced(self, **options) -> UsageMeter:
        return self.meter(write_limits(self.data, {MODEL: PRICE}), **options)

    def price(self):
        state = UsageLimitsSource(write_limits(self.data, {MODEL: PRICE}), SilentLogger())
        return present(state.current().price_for(MODEL))


class SettleRuleTests(_Folder):
    """One fake-engine test per settle rule of T-584 p2."""

    def call(self, reply, *, job_id: str = "job-1") -> tuple[MeterEngine, dict[str, Any]]:
        engine = MeterEngine(reply)
        metered = self.priced().wrap(engine, owner_sub="alice", job_id=job_id, runner="run-a")
        # The rule under test decides the row, not whether the call raises.
        with suppress(Exception):
            metered.invoke(question_payload())
        [row] = [row for row in rows(self.data) if row["job_id"] == job_id]
        return engine, row

    def held(self) -> int:
        return hold_micro(self.price(), PROMPT_ESTIMATE, MAX_TOKENS)

    def test_a_reply_with_usage_settles_at_the_reported_tokens(self):
        engine, row = self.call(lambda payload: with_usage(1200, 300))
        self.assertEqual(engine.counted, ["Wer ist Mara?"])
        self.assertEqual(row["held_micro"], self.held())
        self.assertEqual(row["state"], "settled")
        self.assertEqual(row["outcome"], "ok")
        self.assertEqual((row["input_tokens"], row["output_tokens"]), (1200, 300))
        # The engines do not report cache classes separately: unknown is NULL (D-584-c).
        self.assertEqual((row["cache_read_tokens"], row["cache_write_tokens"]), (None, None))
        expected = call_cost_micro(self.price(), UsageTokens(input_tokens=1200, output_tokens=300))
        self.assertEqual(row["cost_micro"], expected)
        self.assertNotEqual(row["cost_micro"], row["held_micro"])
        self.assertEqual(
            (row["owner_sub"], row["host"], row["model"], row["runner"], row["call_no"]),
            ("alice", "quiltor-test", MODEL, "run-a", 1),
        )
        self.assertEqual(row["price_version"], PRICE["version"])

    def test_the_hold_counts_every_message_of_the_prompt(self):
        engine = MeterEngine()
        metered = self.priced().wrap(engine, owner_sub="alice", job_id="j", runner="run-a")
        messages = [
            {"role": "system", "content": "Du hilfst beim Schreiben."},
            {"role": "user", "content": "Wer ist Mara?"},
        ]
        metered.invoke({"messages": messages, "max_tokens": MAX_TOKENS})
        self.assertEqual(engine.counted, ["Du hilfst beim Schreiben.\nWer ist Mara?"])

    def test_a_reply_cut_off_at_its_limit_costs_the_hold(self):
        _, row = self.call(raising(IncompleteInferenceResponse("{", "length")))
        self.assertEqual((row["state"], row["outcome"]), ("settled", "incomplete"))
        self.assertEqual(row["cost_micro"], self.held())
        self.assertIsNone(row["input_tokens"])

    def test_a_timeout_costs_the_hold(self):
        _, row = self.call(raising(InferenceTimeoutError(5.0)))
        self.assertEqual((row["state"], row["outcome"]), ("settled", "timeout"))
        self.assertEqual(row["cost_micro"], self.held())

    def test_a_reply_without_usage_costs_the_hold_and_records_no_tokens(self):
        _, row = self.call(plain_reply)
        self.assertEqual((row["state"], row["outcome"]), ("settled", "ok"))
        self.assertEqual(row["cost_micro"], self.held())
        self.assertEqual(
            [row[name] for name in ("input_tokens", "output_tokens", "cache_read_tokens")],
            [None, None, None],
        )

    def test_an_error_that_proves_the_request_was_not_served_costs_nothing(self):
        failures = {
            "refused": InferenceUnavailableError("connection refused"),
            "http-500": InferenceHTTPError("server error", 500, ""),
            "http-429": InferenceHTTPError("rate limited", 429, ""),
            "context": InferenceContextTooLargeError("too large"),
        }
        for name, exc in failures.items():
            with self.subTest(name):
                _, row = self.call(raising(exc), job_id=name)
                self.assertEqual((row["state"], row["outcome"]), ("settled", "error"))
                self.assertEqual(row["cost_micro"], 0)

    def test_any_other_failure_costs_the_hold(self):
        _, row = self.call(raising(InferenceValidationError("not json")))
        self.assertEqual((row["state"], row["outcome"]), ("settled", "error"))
        self.assertEqual(row["cost_micro"], self.held())

    def test_an_error_inside_a_successful_answer_costs_the_hold(self):
        # Through the real reader of the answer: the server said 200 and then named an error,
        # so it had accepted the request and may have processed the prompt.
        answer = io.BytesIO(b'{"error": {"message": "failed", "type": "api_error"}}')

        def failed_after_200(payload: dict[str, Any]) -> dict[str, Any]:
            with patch.object(contract, "_authorized_open", return_value=answer):
                return contract.invoke_chat("http://model.test", payload)

        _, row = self.call(failed_after_200)
        self.assertEqual((row["state"], row["outcome"]), ("settled", "error"))
        self.assertEqual(row["cost_micro"], self.held())

    def test_the_failure_reaches_the_caller(self):
        engine = MeterEngine(raising(InferenceTimeoutError(5.0)))
        metered = self.priced().wrap(engine, owner_sub="alice", job_id="j", runner="run-a")
        with self.assertRaises(InferenceTimeoutError):
            metered.invoke(question_payload())

    def test_the_calls_of_one_job_are_numbered(self):
        engine = MeterEngine()
        metered = self.priced().wrap(engine, owner_sub="alice", job_id="j", runner="run-a")
        for _ in range(3):
            metered.invoke(question_payload())
        self.assertEqual([row["call_no"] for row in rows(self.data)], [1, 2, 3])

    def test_the_wrapper_passes_everything_else_to_the_engine(self):
        engine = MeterEngine()
        metered = self.priced().wrap(engine, owner_sub="alice", job_id="j", runner="run-a")
        self.assertEqual(metered.count_tokens("x"), PROMPT_ESTIMATE)
        self.assertEqual(rows(self.data), [])


class LimitsStateTests(_Folder):
    """What the three states of the limits file do to a call (p2 F-584-1, F-584-7)."""

    def test_unmetered_records_the_call_at_cost_zero(self):
        engine = MeterEngine()
        metered = self.meter(None).wrap(engine, owner_sub="alice", job_id="j", runner="run-a")
        metered.invoke(question_payload())
        [row] = rows(self.data)
        self.assertEqual((row["held_micro"], row["cost_micro"]), (0, 0))
        self.assertEqual(row["price_version"], UNMETERED_PRICE_VERSION)
        self.assertEqual((row["input_tokens"], row["output_tokens"]), (1200, 300))
        self.assertEqual(row["host"], "default")

    def test_an_unmetered_check_does_not_sum_the_ledger(self):
        meter = self.meter(None)
        with patch.object(meter.ledger, "totals", side_effect=AssertionError("summed")):
            self.assertIsNone(meter.check_admission("alice"))

    def test_unavailable_limits_refuse_the_call_before_the_engine(self):
        engine = MeterEngine()
        missing = self.data / "not-there.json"
        metered = self.meter(missing).wrap(engine, owner_sub="alice", job_id="j", runner="r")
        with self.assertRaises(UsageRefused) as refused:
            metered.invoke(question_payload())
        self.assertEqual(refused.exception.code, USAGE_UNAVAILABLE)
        self.assertEqual(refused.exception.http_status, 503)
        self.assertEqual(engine.payloads, [])
        self.assertEqual(rows(self.data), [])

    def test_a_model_without_a_price_is_refused(self):
        engine = MeterEngine()
        meter = self.meter(write_limits(self.data, {"other-model": PRICE}))
        metered = meter.wrap(engine, owner_sub="alice", job_id="j", runner="r")
        with self.assertRaises(UsageRefused) as refused:
            metered.invoke(question_payload())
        self.assertEqual(refused.exception.code, USAGE_UNAVAILABLE)
        self.assertEqual(engine.payloads, [])
        self.assertEqual(rows(self.data), [])

    def test_a_refusal_of_the_policy_ends_the_call_without_a_row(self):
        refusal = UsageRefused(QUOTA_EXCEEDED, {"scope": "day", "resetAt": "2026-12-22T00:00Z"})
        policy = _RefusingPolicy(refusal)
        engine = MeterEngine()
        metered = self.priced(policy=policy).wrap(engine, owner_sub="alice", job_id="j", runner="r")
        with self.assertRaises(UsageRefused) as refused:
            metered.invoke(question_payload())
        self.assertIs(refused.exception, refusal)
        self.assertEqual(engine.payloads, [])
        self.assertEqual(rows(self.data), [])
        [(owner, totals, in_job)] = policy.seen
        self.assertEqual((owner, totals.user_day_micro, in_job), ("alice", 0, True))


class RefusalTests(unittest.TestCase):
    def test_each_code_has_its_status(self):
        statuses = {
            QUOTA_EXCEEDED: 429,
            BUDGET_EXHAUSTED: 429,
            ACCOUNT_BLOCKED: 403,
            USAGE_UNAVAILABLE: 503,
        }
        for code, status in statuses.items():
            refused = UsageRefused(code)
            self.assertEqual(refused.http_status, status)
            self.assertEqual(classify_assistant_error(refused), code)
            self.assertEqual(assistant_error_status(refused), status)

    def test_an_unknown_code_is_a_programming_error(self):
        with self.assertRaises(ValueError):
            UsageRefused("assistant.something_else")

    def test_a_refusal_is_no_runtime_error(self):
        # The planner catches RuntimeError from the engine and goes on; a refusal must not.
        self.assertNotIsInstance(UsageRefused(USAGE_UNAVAILABLE), RuntimeError)

    def test_usage_is_read_only_when_the_engine_reported_both_counts(self):
        self.assertIsNone(reported_usage({"message": "x"}))
        self.assertIsNone(reported_usage({"_runtime": {"promptTokens": 3}}))
        self.assertIsNone(
            reported_usage({"_runtime": {"promptTokens": True, "completionTokens": 1}})
        )
        self.assertEqual(
            reported_usage(with_usage(3, 4)),
            UsageTokens(
                input_tokens=3, output_tokens=4, cache_read_tokens=None, cache_write_tokens=None
            ),
        )


class _RunnerFolder(_Folder):
    def setUp(self) -> None:
        super().setUp()
        create_world_file(self.data)
        self.runners: list[AssistantJobRunner] = []

    def tearDown(self) -> None:
        for runner in self.runners:
            runner.close(timeout=5.0)

    def runner(self, assistant, meter: UsageMeter | None, **options) -> AssistantJobRunner:
        runner = AssistantJobRunner(
            assistant,
            store_factory=lambda: AssistantJobStore(self.data / "assistant-jobs.sqlite3"),
            interaction_logger=FakeInteractionLogger(),
            world_access=FakeWorldAccess(self.data),
            structured_logger=SilentLogger(),
            metrics=TestMetrics(),
            usage_meter=meter,
            **options,
        )
        runner.runner = "run-a"
        self.runners.append(runner)
        return runner

    def run_job(
        self, runner: AssistantJobRunner, question: str = "Wer ist Mara?", **submit
    ) -> dict[str, Any]:
        job, _ = runner.submit(
            owner_sub="alice",
            world_id=WORLD_ID,
            idempotency_key=f"key-{question}",
            intent=intent(question),
            execution=execution(question),
            **submit,
        )
        return present(runner.wait(job["id"], "alice", WORLD_ID, timeout=JOB_WAIT_SECONDS))


class RunnerTests(_RunnerFolder):
    def test_a_server_engine_job_holds_and_settles_each_call(self):
        engine = MeterEngine()
        assistant = QuestionAssistant(engine, calls=2)
        terminal = self.run_job(self.runner(assistant, self.priced()))
        self.assertEqual(terminal["status"], "completed")
        found = rows(self.data)
        self.assertEqual([row["call_no"] for row in found], [1, 2])
        self.assertEqual({row["job_id"] for row in found}, {terminal["id"]})
        self.assertEqual({row["runner"] for row in found}, {"run-a"})
        self.assertEqual({row["state"] for row in found}, {"settled"})
        # The job's engine is given back afterwards.
        self.assertIs(assistant.inference, engine)

    def test_unavailable_limits_fail_the_job_with_the_usage_code(self):
        engine = MeterEngine()
        meter = self.meter(self.data / "not-there.json")
        terminal = self.run_job(self.runner(QuestionAssistant(engine), meter))
        self.assertEqual(terminal["status"], "failed")
        self.assertEqual(terminal["errorType"], USAGE_UNAVAILABLE)
        self.assertEqual(engine.payloads, [])
        self.assertEqual(rows(self.data), [])

    def test_a_job_without_a_meter_writes_no_row(self):
        engine = MeterEngine()
        terminal = self.run_job(self.runner(QuestionAssistant(engine), None))
        self.assertEqual(terminal["status"], "completed")
        self.assertEqual(len(engine.payloads), 1)
        self.assertFalse(ledger_path(self.data).exists())

    def test_a_client_engine_job_is_never_metered(self):
        engine = MeterEngine()
        client = QuestionAssistant(engine, calls=2)
        runner = self.runner(
            QuestionAssistant(MeterEngine()),
            self.priced(),
            client_runtime_factory=lambda job, request: client,
        )
        terminal = self.run_job(runner, engine_kind=WEBLLM)
        self.assertEqual(terminal["status"], "completed")
        self.assertEqual(len(engine.payloads), 2)
        self.assertEqual(rows(self.data), [])

    def test_a_client_engine_job_of_a_refused_account_runs(self):
        # The refusal says that the browser engine still works, so the claim must not ask.
        limits = write_limits(self.data, {MODEL: PRICE}, accounts={"alice": {"blocked": True}})
        meter = self.meter(limits)
        self.assertEqual(present(meter.check_admission("alice")).code, ACCOUNT_BLOCKED)
        engine = MeterEngine()
        runner = self.runner(
            QuestionAssistant(MeterEngine()),
            meter,
            client_runtime_factory=lambda job, request: QuestionAssistant(engine),
        )
        terminal = self.run_job(runner, engine_kind=WEBLLM)
        self.assertEqual((terminal["status"], terminal["errorType"]), ("completed", ""))
        self.assertEqual(len(engine.payloads), 1)

    def test_a_call_the_job_deadline_refuses_holds_nothing(self):
        engine = MeterEngine()
        runner = self.runner(QuestionAssistant(engine), self.priced())
        runner.start()  # looks at the clock for itself
        # From here the first look sets the deadline, every later one is past it.
        looks = iter([0.0])
        runner._clock = lambda: next(looks, SERVER_JOB_SECONDS)
        terminal = self.run_job(runner)
        self.assertEqual((terminal["status"], terminal["errorType"]), ("failed", "timeout"))
        self.assertEqual(engine.payloads, [])
        self.assertEqual(rows(self.data), [])

    def test_no_ledger_row_carries_the_question(self):
        engine = MeterEngine()
        question = f"Wer ist {CANARY}?"
        terminal = self.run_job(self.runner(QuestionAssistant(engine), self.priced()), question)
        self.assertEqual(terminal["status"], "completed")
        self.assertIn(CANARY, engine.counted[0])
        [row] = rows(self.data)
        self.assertNotIn(CANARY, json.dumps(row))
        self.assertNotIn(CANARY.encode(), ledger_path(self.data).read_bytes())


class AbandonTests(_RunnerFolder):
    """Open calls of an ended run become `abandoned`; their hold stays their cost."""

    def hold(self, ledger: Any, runner: str, held: int = 700) -> int:
        reservation = ledger.reserve(
            owner_sub="alice",
            host="quiltor-test",
            job_id=f"job-{runner}",
            call_no=1,
            model=MODEL,
            held_micro=held,
            price_version="v",
            runner=runner,
            windows=UsageWindows(*[datetime(2000, 1, 1, tzinfo=UTC)] * 3),
            admit=lambda totals: None,
        )
        return present(reservation.call_id)

    def states(self) -> dict[str, tuple[str, int]]:
        return {row["runner"]: (row["state"], row["cost_micro"]) for row in rows(self.data)}

    def test_release_ended_abandons_the_ended_run_and_not_the_neighbour(self):
        # Two writers on one data folder: the living neighbour's call is in flight.
        meter = self.priced()
        neighbour = AssistantUsageLedger(ledger_path(self.data))
        self.hold(meter.ledger, "ended-run", 700)
        alive = self.hold(neighbour, "alive-run", 900)
        jobs = self.runner(QuestionAssistant(MeterEngine()), meter)
        with patch.object(jobs.store, "release_runner") as released:
            jobs.release_runner("ended-run")
        released.assert_called_once_with("ended-run")
        self.assertEqual(
            self.states(), {"ended-run": ("abandoned", 700), "alive-run": ("open", 900)}
        )
        # The neighbour still settles its own call.
        self.assertTrue(neighbour.settle(alive, None, 900, "ok"))

    def test_a_failing_queue_does_not_keep_the_calls_of_an_ended_run_open(self):
        meter = self.priced()
        self.hold(meter.ledger, "ended-run", 700)
        jobs = self.runner(QuestionAssistant(MeterEngine()), meter)
        failing = patch.object(
            jobs.store, "release_runner", side_effect=sqlite3.OperationalError("locked")
        )
        # The failure reaches the caller, so the ended run's file stays for the next start.
        with failing, self.assertRaises(sqlite3.OperationalError):
            jobs.release_runner("ended-run")
        self.assertEqual(self.states(), {"ended-run": ("abandoned", 700)})

    def test_a_run_alone_on_the_folder_abandons_every_earlier_open_call(self):
        meter = self.priced()
        self.hold(meter.ledger, "old-run", 700)
        runner = self.runner(QuestionAssistant(MeterEngine()), meter)
        runner.start()
        self.assertEqual(self.states(), {"old-run": ("abandoned", 700)})

    def test_a_run_beside_a_neighbour_leaves_its_calls_open(self):
        meter = self.priced()
        self.hold(meter.ledger, "alive-run", 900)
        runner = self.runner(QuestionAssistant(MeterEngine()), meter)
        runner.recover_on_start = False
        runner.start()
        self.assertEqual(self.states(), {"alive-run": ("open", 900)})

    def test_closing_a_run_abandons_its_own_open_calls(self):
        meter = self.priced()
        runner = self.runner(QuestionAssistant(MeterEngine()), meter)
        runner.start()
        self.hold(meter.ledger, "run-a", 700)
        self.hold(meter.ledger, "alive-run", 900)
        runner.close(timeout=5.0)
        self.assertEqual(self.states(), {"run-a": ("abandoned", 700), "alive-run": ("open", 900)})


class CompositionTests(_RunnerFolder):
    """The composition root meters hosted deployments only (p2 F-584-1, p3 F-584-11)."""

    def build(self, identity) -> Any:
        with patch(
            "quiltor.bootstrap.web.build_assistant_services", return_value=assistant_fakes()
        ):
            app = build_web_application(
                identity=identity, app_directories=make_directories(self.data)
            )
        self.addCleanup(app.close)
        return app

    def test_a_local_owner_is_never_metered(self):
        with patch.dict(os.environ, {"QUILTOR_HOST": "127.0.0.1"}):
            os.environ.pop("QUILTOR_PUBLIC_URL", None)
            os.environ.pop("QUILTOR_ASSISTANT_LIMITS_FILE", None)
            app = self.build(build_identity(False, master_token=secrets.token_urlsafe(32)))
        self.assertNotIsInstance(app.assistant_jobs.usage_meter, UsageMeter)
        self.assertFalse(ledger_path(self.data).exists())

    def hosted(self) -> Any:
        env = {"QUILTOR_HOST": "0.0.0.0", "QUILTOR_PUBLIC_URL": PUBLIC_URL}
        with patch.dict(os.environ, env):
            os.environ.pop("QUILTOR_ASSISTANT_LIMITS_FILE", None)
            gateway = StdlibIdentityGateway(
                IdentityConfiguration(issuer=ISSUER, client_id=CLIENT_ID, client_secret="s"),
                transport=FakeProvider(),
                clock=FakeClock(),
                sleep=lambda _seconds: None,
            )
            return self.build(build_identity(True, gateway=gateway))

    def test_a_hosted_start_abandons_the_open_calls_of_an_ended_neighbour(self):
        app = self.hosted()
        meter = app.assistant_jobs.usage_meter
        jobs = self.runner(QuestionAssistant(MeterEngine()), meter)
        app.assistant_services = AssistantServices(MagicMock(), jobs)
        ended = "e" * 32

        def hold(runner: str) -> None:
            meter.ledger.reserve(
                owner_sub="alice",
                host="default",
                job_id=runner,
                call_no=1,
                model=MODEL,
                held_micro=700,
                price_version="v",
                runner=runner,
                windows=UsageWindows(*[datetime(2000, 1, 1, tzinfo=UTC)] * 3),
                admit=lambda totals: None,
            )

        hold(ended)
        hold("alive-run")
        # The sweep would run over the real system temp.
        with patch("quiltor.bootstrap.web.start_restore_sweep"), app.starting():
            pass
        # A neighbour that crashed leaves its file behind, unlocked.
        own = present(app.presence).name
        folder = next(self.data.rglob(f"{own}.lock")).parent
        (folder / f"{ended}.lock").touch()
        present(jobs.release_ended)()
        self.assertEqual(
            {row["runner"]: row["state"] for row in rows(self.data)},
            {ended: "abandoned", "alive-run": "open"},
        )
        self.assertFalse((folder / f"{ended}.lock").exists())
        # The look of a running server does the same (T-464).
        (folder / f"{'f' * 32}.lock").touch()
        present(jobs.look_for_ended)()
        self.assertFalse((folder / f"{'f' * 32}.lock").exists())

    def test_a_hosted_deployment_meters_with_the_ledger_in_its_data_folder(self):
        meter = self.hosted().assistant_jobs.usage_meter
        self.assertIsInstance(meter, UsageMeter)
        self.assertEqual(meter.ledger.path.resolve(), ledger_path(self.data).resolve())
        self.assertEqual(meter.model, "local")
        self.assertEqual(meter.limits.current().status, "unmetered")

    def unmetered_row(self, environ: dict[str, str]) -> dict[str, Any]:
        engine = MeterEngine()
        engine.endpoint = resolve_endpoint(environ)
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("QUILTOR_ASSISTANT_LIMITS_FILE", None)
            meter = build_usage_meter(
                self.data, engine, cast(Any, SimpleNamespace(logger=SilentLogger()))
            )
        meter.wrap(engine, owner_sub="alice", job_id="j", runner="r").invoke(question_payload())
        [row] = rows(self.data)
        return row

    def test_hosted_unmetered_records_the_bundled_model_at_cost_zero(self):
        row = self.unmetered_row({})
        self.assertEqual((row["model"], row["cost_micro"], row["state"]), ("local", 0, "settled"))

    def test_hosted_unmetered_records_an_external_endpoint_at_cost_zero(self):
        row = self.unmetered_row(
            {
                "QUILTOR_AI_URL": "https://models.example.test",
                "QUILTOR_AI_KEY": "test-key",
                "QUILTOR_AI_MODEL_NAME": MODEL,
            }
        )
        self.assertEqual((row["model"], row["cost_micro"], row["state"]), (MODEL, 0, "settled"))


class _LevelCapture(LogCapture):
    def emit(self, record: logging.LogRecord) -> None:
        super().emit(record)
        self.records[-1]["level"] = record.levelname


class _UnusableLedgerServer(HostedHarness):
    """A hosted server started on a data folder whose usage ledger cannot be used."""

    def setUp(self) -> None:
        self.start_log = _LevelCapture()
        logger = logging.getLogger("quiltor")
        logger.addHandler(self.start_log)
        self.addCleanup(logger.removeHandler, self.start_log)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        limits = write_limits(Path(folder.name), {"local": PRICE})

        def directories(root: Path) -> Any:
            self.spoil(ledger_path(root))
            return make_directories(root)

        # Around the base's own patch of the environment, not inside it: that one restores what
        # it found, in tearDown, and cleanups run after tearDown (F-584s6-1).
        environment = patch.dict(os.environ, {"QUILTOR_ASSISTANT_LIMITS_FILE": str(limits)})
        environment.start()
        self.addCleanup(environment.stop)
        with patch("tests.python.test_audit268_identity_support.make_directories", directories):
            super().setUp()

    def spoil(self, path: Path) -> None:
        raise NotImplementedError

    def assert_runs_without_the_server_engine(self, reason: str) -> None:
        [line] = [
            record
            for record in self.start_log.records
            if record["event"] == "assistant.usage_ledger_unavailable"
        ]
        self.assertEqual((line["level"], line["reason"]), ("ERROR", reason))
        self.assertEqual(Path(line["file"]).resolve(), ledger_path(self.root).resolve())
        # Signing in and writing go on.
        session = self.login("alice", roles=(DEFAULT_PREMIUM_ROLE,))
        self.create_world(session)
        status, body, _, _ = self.json_request(
            "GET", "/api/assistant/usage", cookies={"__Host-quiltor_session": session}
        )
        self.assertEqual((status, body["error"]["code"]), (503, USAGE_UNAVAILABLE))


class DamagedLedgerStartTests(_UnusableLedgerServer):
    def spoil(self, path: Path) -> None:
        path.write_bytes(b"this is not a database " * 100)

    def test_a_damaged_ledger_refuses_only_the_server_engine(self):
        self.assert_runs_without_the_server_engine("unreadable")


class NewerLedgerStartTests(_UnusableLedgerServer):
    def spoil(self, path: Path) -> None:
        AssistantUsageLedger(path)
        with closing(sqlite3.connect(path)) as conn:
            conn.execute("UPDATE meta SET value='99' WHERE key='schema_version'")
            conn.commit()

    def test_a_newer_ledger_refuses_only_the_server_engine(self):
        self.assert_runs_without_the_server_engine("newer_version")


if __name__ == "__main__":
    unittest.main()
