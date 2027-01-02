"""The server engine on Claude (T-712), against a fake Messages API on loopback.

No call leaves this machine and no real key exists: the key is the made-up `KEY`, and the
fake answers what each test gives it. The fake refuses what the real API refuses: sampling
and thinking fields, the schema keywords structured outputs do not take, a conversation that
starts with an answer, and for Haiku a schema with too many optional fields.
"""

from __future__ import annotations

import io
import json
import logging
import os
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.util import find_spec
from pathlib import Path
from typing import Any, cast
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.application.story_world import StoryWorldReadTools
from quiltor.bootstrap import build_web_application
from quiltor.bootstrap.application import AssistantServices
from quiltor.hosts.cli import usage_probe
from quiltor.infrastructure.inference import anthropic_engine
from quiltor.infrastructure.inference.anthropic_engine import AnthropicInferenceEngine
from quiltor.infrastructure.inference.shared.contract import InferenceHTTPError
from quiltor.infrastructure.inference.token_cache import BoundedTokenCountCache
from quiltor.modules.assistant.jobs import (
    _DeadlineInference,
    assistant_error_status,
    classify_assistant_error,
    reset_at_of,
)
from quiltor.modules.assistant.ports import (
    InferenceConnectionLostError,
    InferenceUnavailableError,
    InferenceValidationError,
    ProviderBusyError,
)
from quiltor.modules.assistant.runtime import AssistantRuntime
from quiltor.modules.assistant.schemas import json_schema_format
from quiltor.modules.assistant.usage_cost import UsageTokens, call_cost_micro, hold_micro
from quiltor.modules.assistant.usage_meter import BUDGET_EXHAUSTED
from tests.python.narrowing import present
from tests.python.test_assistant_jobs import JOB_WAIT_SECONDS
from tests.python.test_assistant_partial_extraction import _Progress
from tests.python.test_audit268_identity_support import LogCapture, make_directories
from tests.python.test_usage_meter import _Folder, limits_document, rows
from tests.python.test_usage_routes import _UsageServer

HAS_SDK = find_spec("anthropic") is not None
NEEDS_SDK = "the anthropic SDK is not installed (distribution/web/self-hosted/requirements.lock)"

MODEL = "claude-sonnet-5-6"
KEY = "sk-test-canary-0000-not-a-key"
PRICE = {
    "version": "anthropic-test",
    "inputMicroPerMTok": 2_000_000,
    "outputMicroPerMTok": 10_000_000,
    "cacheReadMicroPerMTok": 100_000,
    "cacheWriteMicroPerMTok": 2_500_000,
    "inputSafetyFactor": 1.5,
}
USAGE = {
    "input_tokens": 100,
    "output_tokens": 40,
    "cache_read_input_tokens": 600,
    "cache_creation_input_tokens": 50,
}
USED = UsageTokens(input_tokens=100, output_tokens=40, cache_read_tokens=600, cache_write_tokens=50)
REFUSED_KEYWORDS = ("maxItems", "uniqueItems", "minLength", "maxLength", "minimum", "maximum")
REPLY = {"message": "Fertig.", "citations": [], "proposals": []}
SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["message", "names"],
    "properties": {
        "message": {"type": "string", "maxLength": 50},
        "names": {"type": "array", "maxItems": 0},
        # A property that only shares its name with a keyword stays.
        "maximum": {"type": "array", "minItems": 2, "uniqueItems": True, "items": {"enum": [1]}},
    },
}


def payload(max_tokens: int = 900) -> dict[str, Any]:
    return {
        "model": "local",
        "stream": False,
        "temperature": 0.2,
        "max_tokens": max_tokens,
        "messages": [
            {"role": "system", "content": "Du hilfst beim Schreiben."},
            {"role": "user", "content": "Wer ist Mara?"},
        ],
        "response_format": json_schema_format(SCHEMA),
    }


def answer(
    content: Any = REPLY, stop_reason: str = "end_turn", usage: dict[str, int] = USAGE
) -> tuple[int, dict[str, Any], dict[str, str]]:
    text = content if isinstance(content, str) else json.dumps(content)
    blocks = [
        {"type": "thinking", "thinking": "", "signature": "x"},
        {"type": "text", "text": text},
    ]
    body = {
        "id": "msg_test",
        "type": "message",
        "role": "assistant",
        "model": MODEL,
        "content": blocks,
        "stop_reason": stop_reason,
        "stop_sequence": None,
        "usage": usage,
    }
    return 200, body, {}


def failure(
    status: int, kind: str, message: str = "", **extra: Any
) -> tuple[int, dict[str, Any], dict[str, str]]:
    headers = extra.pop("headers", {})
    error = {"type": kind, "message": message, **extra}
    return status, {"type": "error", "error": error}, headers


def schema_faults(schema: Any, path: str = "$") -> list[str]:
    """What structured outputs refuse in ``schema``."""
    if isinstance(schema, list):
        return [fault for item in schema for fault in schema_faults(item, path)]
    if not isinstance(schema, dict):
        return []
    faults = [f"{path}: {key}" for key in (*REFUSED_KEYWORDS, "oneOf", "not") if key in schema]
    if schema.get("minItems", 0) > 1:
        faults.append(f"{path}: minItems")
    if schema.get("type") == "object" and schema.get("additionalProperties") is not False:
        faults.append(f"{path}: additionalProperties")
    for key, value in schema.items():
        if key in ("properties", "$defs"):
            faults += [f for name, item in value.items() for f in schema_faults(item, name)]
        elif key not in ("enum", "const", "required"):
            faults += schema_faults(value, f"{path}.{key}")
    return faults


def optional_fields(schema: Any) -> int:
    if isinstance(schema, list):
        return sum(optional_fields(item) for item in schema)
    if not isinstance(schema, dict):
        return 0
    own = len(set(schema.get("properties", {})) - set(schema.get("required", [])))
    return own + sum(optional_fields(item) for item in schema.values())


class FakeApi:
    """POST /v1/messages on loopback: records each request and answers from its queue."""

    def __init__(self) -> None:
        self.requests: list[tuple[str, dict[str, str], dict[str, Any]]] = []
        self.queue: list[tuple[int, dict[str, Any], dict[str, str]]] = []
        self.default = answer()
        self.delay = 0.0
        #: Read the request, then close the connection without an answer.
        self.drop = False
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:
                pass

            def do_POST(self) -> None:
                body = json.loads(self.rfile.read(int(self.headers["content-length"])))
                headers = {key.lower(): value for key, value in self.headers.items()}
                fake.requests.append((self.path, headers, body))
                time.sleep(fake.delay)
                if fake.drop:
                    self.close_connection = True
                    return
                status, reply, extra = fake.queue.pop(0) if fake.queue else fake.default
                wrong = [key for key in ("temperature", "top_p", "thinking") if key in body]
                output = body.get("output_config", {}).get("format", {})
                wrong += schema_faults(output.get("schema", {}))
                if body["messages"][0]["role"] != "user":
                    wrong.append("first message must be user")
                if "haiku" in body["model"] and optional_fields(output.get("schema", {})) > 24:
                    wrong.append("too many optional parameters")
                if wrong:
                    status, reply, extra = failure(400, "invalid_request_error", str(wrong))
                data = json.dumps(reply).encode("utf-8")
                try:
                    self.send_response(status)
                    self.send_header("content-type", "application/json")
                    self.send_header("content-length", str(len(data)))
                    for name, value in extra.items():
                        self.send_header(name, value)
                    self.end_headers()
                    self.wfile.write(data)
                except OSError:  # the caller gave up (the timeout test)
                    pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


class RecordingLogger:
    def __init__(self) -> None:
        self.events: list[tuple[str, str, dict[str, Any]]] = []

    def event(self, level: str, name: str, **fields: Any) -> None:
        self.events.append((level, name, fields))

    def named(self, name: str) -> list[dict[str, Any]]:
        return [fields for _, event, fields in self.events if event == name]


def settings(
    folder: Path, prices: dict[str, Any] | None = None, /, **changes: str
) -> dict[str, str]:
    """A complete environment of the Claude engine, its files in ``folder``."""
    (folder / "key").write_text(KEY + "\n", encoding="utf-8")
    limits = limits_document({MODEL: PRICE} if prices is None else prices)
    (folder / "limits.json").write_text(json.dumps(limits), encoding="utf-8")
    return {
        "QUILTOR_AI_PROVIDER": "anthropic",
        "QUILTOR_AI_MODEL_NAME": MODEL,
        "QUILTOR_AI_KEY_FILE": str(folder / "key"),
        "QUILTOR_ASSISTANT_LIMITS_FILE": str(folder / "limits.json"),
        **changes,
    }


class _Claude(_Folder):
    def setUp(self) -> None:
        super().setUp()
        self.api = FakeApi()
        self.addCleanup(self.api.close)
        self.log = RecordingLogger()

    def engine(self, **changes: str) -> AnthropicInferenceEngine:
        engine = AnthropicInferenceEngine(
            None, self.log, environ=settings(self.data, **changes), base_url=self.api.url
        )
        self.addCleanup(engine.close)
        return engine

    def metered(self, engine: AnthropicInferenceEngine, job: str = "job-1") -> Any:
        meter = self.meter(self.data / "limits.json", model=MODEL)
        return meter.wrap(engine, owner_sub="alice", job_id=job, runner="run-a")

    def price(self) -> Any:
        state = self.engine().limits_source.current()
        return present(state.price_for(MODEL))


@unittest.skipUnless(HAS_SDK, NEEDS_SDK)
class RequestTests(_Claude):
    def test_the_request_has_effort_format_and_a_cached_front_and_no_temperature(self):
        result = self.engine(QUILTOR_AI_EFFORT="high").invoke(payload())
        self.assertEqual(result["message"], "Fertig.")
        [(path, headers, body)] = self.api.requests
        self.assertEqual((path, headers["x-api-key"]), ("/v1/messages", KEY))
        self.assertEqual(set(body), {"model", "max_tokens", "messages", "system", "output_config"})
        self.assertEqual(body["model"], MODEL)
        self.assertEqual(body["output_config"]["effort"], "high")
        self.assertEqual(body["output_config"]["format"]["type"], "json_schema")
        wire = body["output_config"]["format"]["schema"]
        self.assertEqual(schema_faults(wire), [])
        self.assertEqual(set(wire["properties"]), {"message", "names", "maximum"})
        self.assertEqual(
            wire["properties"]["names"],
            {"type": "array", "items": {"type": "string"}, "description": "Always an empty array."},
        )
        # The stable front is marked for the cache; what changes per call stands behind it.
        self.assertEqual(
            body["system"],
            [
                {
                    "type": "text",
                    "text": "Du hilfst beim Schreiben.",
                    "cache_control": {"type": "ephemeral"},
                }
            ],
        )
        self.assertEqual(body["messages"], [{"role": "user", "content": "Wer ist Mara?"}])

    def test_the_effort_is_medium_and_the_address_fixed(self):
        engine = self.engine()
        engine.invoke(payload())
        self.assertEqual(self.api.requests[0][2]["output_config"]["effort"], "medium")
        product = AnthropicInferenceEngine(None, self.log, environ=settings(self.data))
        self.addCleanup(product.close)
        self.assertEqual(str(product._client.base_url).rstrip("/"), "https://api.anthropic.com")

    def test_the_hold_is_computed_from_the_max_tokens_that_are_sent(self):
        metered = self.metered(self.engine())
        metered.invoke(payload(max_tokens=900))
        sent = self.api.requests[0][2]["max_tokens"]
        self.assertEqual(sent, 900 + anthropic_engine.THINKING_ROOM["medium"])
        [row] = rows(self.data)
        estimate = metered.count_tokens("Du hilfst beim Schreiben.\nWer ist Mara?")
        self.assertEqual(row["held_micro"], hold_micro(self.price(), estimate, sent))


@unittest.skipUnless(HAS_SDK, NEEDS_SDK)
class OutcomeTests(_Claude):
    """Each outcome: a named error that is no 500, and the right usage in the ledger."""

    def test_every_outcome(self):
        engine = self.engine()
        price = self.price()
        billed = call_cost_micro(price, USED)
        cut = '{"message": "Fer'
        # name: (answers, job errorType, ledger outcome, billed with USAGE)
        cases: dict[str, tuple[Any, str | None, str, int | None]] = {
            "answer": (answer(), None, "ok", billed),
            "refusal": (answer("", "refusal"), "response_refused", "error", billed),
            "max_tokens": (answer(cut, "max_tokens"), "response_truncated", "incomplete", billed),
            "schema": (
                answer(cut, "schema_enforcement_failed"),
                "validation_error",
                "error",
                billed,
            ),
            "401": (failure(401, "authentication_error"), "runtime_unavailable", "error", 0),
            "403": (failure(403, "permission_error"), "runtime_unavailable", "error", 0),
            "429": (
                failure(429, "rate_limit_error", headers={"retry-after": "30"}),
                "engine_busy",
                "error",
                0,
            ),
            "529": (failure(529, "overloaded_error"), "engine_busy", "error", 0),
            "no credit": (
                failure(400, "invalid_request_error", "Your credit balance is too low to access"),
                BUDGET_EXHAUSTED,
                "error",
                0,
            ),
            "billing": (failure(402, "billing_error"), BUDGET_EXHAUSTED, "error", 0),
            "spend limit": (
                failure(
                    429,
                    "rate_limit_error",
                    details={"error_code": "enforced_spend_limit_reached"},
                ),
                BUDGET_EXHAUSTED,
                "error",
                0,
            ),
            "500": (failure(500, "api_error"), "assistant_error", "error", 0),
        }
        for name, (reply, code, outcome, cost) in cases.items():
            with self.subTest(name):
                self.api.queue = [reply]
                calls = len(self.api.requests)
                metered = self.metered(engine, job=name)
                if code is None:
                    metered.invoke(payload())
                else:
                    with self.assertRaises(Exception) as raised:
                        metered.invoke(payload())
                    self.assertEqual(classify_assistant_error(raised.exception), code)
                    self.assertNotEqual(assistant_error_status(raised.exception), 500)
                    self.assertEqual(bool(reset_at_of(raised.exception)), code == "engine_busy")
                # The SDK does not retry: one call, one row.
                self.assertEqual(len(self.api.requests), calls + 1)
                [row] = [row for row in rows(self.data) if row["job_id"] == name]
                self.assertEqual((row["state"], row["outcome"]), ("settled", outcome))
                self.assertEqual(row["cost_micro"], cost)
                counts = [
                    row[column]
                    for column in (
                        "input_tokens",
                        "output_tokens",
                        "cache_read_tokens",
                        "cache_write_tokens",
                    )
                ]
                self.assertEqual(counts, [100, 40, 600, 50] if cost else [None] * 4)
        # One line for the operator, however often the key is refused in a row.
        self.assertEqual(
            [fields["status"] for fields in self.log.named("assistant.provider_access_refused")],
            [401],
        )

    def test_a_timeout_is_named_and_costs_the_hold(self):
        self.api.delay = 1.0
        with patch.object(anthropic_engine, "chat_timeout_seconds", return_value=0.2):
            engine = self.engine()
        with self.assertRaises(Exception) as raised:
            self.metered(engine).invoke(payload())
        self.assertEqual(classify_assistant_error(raised.exception), "timeout")
        self.assertNotEqual(assistant_error_status(raised.exception), 500)
        [row] = rows(self.data)
        self.assertEqual((row["outcome"], row["cost_micro"]), ("timeout", row["held_micro"]))
        self.assertGreater(row["held_micro"], 0)


class StartTests(unittest.TestCase):
    """A fault in the settings refuses the engine, naming the variable; nothing raises."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.folder = Path(self.tmp.name)

    def test_a_message_of_white_space_only_is_not_sent(self):
        sent = anthropic_engine.messages_request(
            {
                "max_tokens": 10,
                "messages": [
                    {"role": "user", "content": "Wer ist Mara?"},
                    {"role": "assistant", "content": " \n"},
                    {"role": "user", "content": "Und Jonas?"},
                ],
            },
            model=MODEL,
            effort="low",
        )
        self.assertEqual(
            [message["content"] for message in sent["messages"]], ["Wer ist Mara?", "Und Jonas?"]
        )

    def test_every_refusal_names_its_variable(self):
        empty = self.folder / "empty"
        empty.write_text("\n", encoding="utf-8")
        broken = self.folder / "broken.json"
        broken.write_text("{", encoding="utf-8")
        cases: list[tuple[str, dict[str, str], dict[str, Any] | None]] = [
            ("QUILTOR_AI_PROVIDER", {"QUILTOR_AI_PROVIDER": "claude"}, None),
            ("QUILTOR_AI_URL", {"QUILTOR_AI_URL": "https://elsewhere.test"}, None),
            ("QUILTOR_AI_KEY", {"QUILTOR_AI_KEY": KEY}, None),
            ("QUILTOR_AI_MODEL_NAME", {"QUILTOR_AI_MODEL_NAME": ""}, None),
            ("QUILTOR_AI_EFFORT", {"QUILTOR_AI_EFFORT": "none"}, None),
            (
                "QUILTOR_AI_MODEL_NAME",
                {"QUILTOR_AI_MODEL_NAME": "claude-haiku-5-5"},
                {"claude-haiku-5-5": PRICE},
            ),
            ("QUILTOR_AI_KEY_FILE", {"QUILTOR_AI_KEY_FILE": ""}, None),
            ("QUILTOR_AI_KEY_FILE", {"QUILTOR_AI_KEY_FILE": str(self.folder / "no")}, None),
            ("QUILTOR_AI_KEY_FILE", {"QUILTOR_AI_KEY_FILE": str(empty)}, None),
            ("QUILTOR_ASSISTANT_LIMITS_FILE", {"QUILTOR_ASSISTANT_LIMITS_FILE": ""}, None),
            ("QUILTOR_ASSISTANT_LIMITS_FILE", {"QUILTOR_ASSISTANT_LIMITS_FILE": str(broken)}, None),
            ("QUILTOR_ASSISTANT_LIMITS_FILE", {}, {"another-model": PRICE}),
        ]
        for variable, changes, prices in cases:
            with self.subTest(variable=variable, changes=changes, prices=prices):
                if variable == "QUILTOR_ASSISTANT_LIMITS_FILE" and not HAS_SDK:
                    self.skipTest(NEEDS_SDK)  # the limits are read once the SDK is there
                log = RecordingLogger()
                engine = AnthropicInferenceEngine(
                    None, log, environ=settings(self.folder, prices, **changes)
                )
                status = engine.status()
                self.assertFalse(status["available"])
                self.assertIn(variable, status["reason"])
                [refused] = log.named("assistant.engine_refused")
                self.assertEqual(refused["variable"], variable)
                self.assertNotIn(KEY, json.dumps([status, log.events]))
                with self.assertRaises(Exception) as raised:
                    engine.invoke(payload())
                self.assertEqual(classify_assistant_error(raised.exception), "runtime_unavailable")

    def test_a_model_whose_schema_limit_the_schemas_pass_is_refused(self):
        environ = settings(
            self.folder,
            {"claude-haiku-5-5": PRICE},
            QUILTOR_AI_MODEL_NAME="claude-haiku-5-5",
        )
        engine = AnthropicInferenceEngine(None, RecordingLogger(), environ=environ)
        self.addCleanup(engine.close)
        self.assertEqual(
            engine.status()["reason"],
            "QUILTOR_AI_MODEL_NAME=claude-haiku-5-5: Claude takes at most 24 optional parameters "
            "in a schema for this model, and the world update of the assistant has 30.",
        )
        self.assertIsNone(anthropic_engine.documented_limits(MODEL))
        sizes = [
            anthropic_engine.schema_size(schema) for _, schema in anthropic_engine.reply_schemas()
        ]
        self.assertEqual(sizes, [(30, 1), (44, 3)])

    def test_the_rest_of_quiltor_starts_and_the_status_says_why(self):
        environ = {"QUILTOR_AI_PROVIDER": "anthropic", "QUILTOR_AI_MODEL_NAME": MODEL}
        with patch.dict(os.environ, environ):
            application = build_web_application(app_directories=make_directories(self.folder))
        self.addCleanup(application.close)
        status = application.assistant.status()
        self.assertFalse(status["available"])
        self.assertIn("QUILTOR_AI_KEY_FILE", status["reason"])

    @unittest.skipUnless(HAS_SDK, NEEDS_SDK)
    def test_the_status_of_a_working_engine_names_provider_and_model(self):
        engine = AnthropicInferenceEngine(None, RecordingLogger(), environ=settings(self.folder))
        self.addCleanup(engine.close)
        self.assertEqual(
            engine.status(),
            {
                "available": True,
                "mode": "external",
                "reason": "",
                "backend": "anthropic",
                "model": MODEL,
            },
        )


@unittest.skipUnless(HAS_SDK, NEEDS_SDK)
class AssistantThroughTheAdapterTests(_Claude):
    def runtime(self, inference: Any = None) -> AssistantRuntime:
        return AssistantRuntime(
            Path("."),
            Path("."),
            inference or self.engine(),
            progress=cast(Any, _Progress()),
            read_tools=StoryWorldReadTools(),
            token_cache=BoundedTokenCountCache(),
        )

    def test_the_world_extraction_runs_through_the_adapter(self):
        nova = {
            "kind": "create_element",
            "tempId": "new:nova",
            "element": {"type": "person", "name": "Nova"},
        }
        found = {"message": "Nova.", "citations": ["chapter:c1:0"], "proposals": [nova]}
        self.api.default = answer(found)
        result = self.runtime().complete(
            "Erfasse die Welt.",
            {"chapters": [{"id": "c1", "title": "Eins", "body": "Nova kommt."}]},
            {"nodes": [], "edges": [], "timeline": []},
            chapter_ids=["c1"],
            mode="world_extraction",
            run_batches=True,
            world_revision=1,
        )
        self.assertEqual([item["element"]["name"] for item in result["proposals"]], ["Nova"])
        self.assertTrue(self.api.requests)

    def test_the_read_tool_loop_runs_through_the_adapter(self):
        call = {"name": "search_manuscript", "arguments": {"query": "Glocke"}}
        self.api.queue = [
            answer({"step": {"action": "tool_calls", "toolCalls": [call]}}),
            answer({"step": {"action": "final", "final": REPLY}}),
        ]
        result = self.runtime().complete(
            "Suche die Manuskriptstellen.",
            {"chapters": [{"id": "c1", "title": "Eins", "body": "Die Glocke klingt."}]},
            {"nodes": [], "edges": [], "timeline": []},
            history=None,
            world_revision=7,
        )
        # The runtime adds its own note about missing evidence to the answer.
        self.assertTrue(result["message"].startswith("Fertig."), result["message"])
        first, second = (body for _, _, body in self.api.requests)
        self.assertIn("Die Glocke klingt", second["messages"][-1]["content"])
        # The tool instructions are part of the cached front, which the rounds share.
        self.assertIn("search_manuscript", first["system"][-1]["text"])
        self.assertEqual(first["system"], second["system"])

    def ask(self, runtime: AssistantRuntime, **options: Any) -> dict[str, Any]:
        return runtime.complete(
            "Suche die Manuskriptstellen.",
            {"chapters": [{"id": "c1", "title": "Eins", "body": "Die Glocke klingt."}]},
            {"nodes": [], "edges": [], "timeline": []},
            world_revision=1,
            **options,
        )

    def update(self, runtime: AssistantRuntime, **options: Any) -> dict[str, Any]:
        """A world update of one chapter, in parts."""
        return self.ask(runtime, chapter_ids=["c1"], mode="world_extraction", **options)

    def test_a_history_cut_between_question_and_answer_starts_with_the_user(self):
        self.api.default = answer({"step": {"action": "final", "final": REPLY}})
        history = [
            {"role": "user", "content": "Lange Frage. " * 600},
            {"role": "assistant", "content": "Kurze Antwort."},
        ]
        self.ask(self.runtime(), history=history)
        sent = self.api.requests[0][2]["messages"]
        self.assertEqual(sent[0]["role"], "user")
        self.assertNotIn("Lange Frage.", json.dumps(sent))
        self.assertNotIn("Kurze Antwort.", json.dumps(sent))

    def test_a_world_update_waits_twice_for_a_busy_api_and_a_question_does_not(self):
        busy = failure(529, "overloaded_error", headers={"retry-after": "1"})
        self.api.queue = [busy, busy]
        self.api.default = answer(REPLY)
        started = time.monotonic()
        self.update(self.runtime())
        self.assertGreaterEqual(time.monotonic() - started, 1.8)
        self.assertEqual(len(self.api.requests), 3)
        # A third busy answer ends the part.
        self.api.requests.clear()
        self.api.queue = [busy, busy, busy]
        with self.assertRaises(ProviderBusyError):
            self.update(self.runtime())
        self.assertEqual(len(self.api.requests), 3)
        # A chat question does not wait: it says when to try again.
        self.api.requests.clear()
        self.api.queue = []
        self.api.default = failure(529, "overloaded_error", headers={"retry-after": "30"})
        started = time.monotonic()
        with self.assertRaises(ProviderBusyError):
            self.ask(self.runtime())
        self.assertLess(time.monotonic() - started, 10)

    def test_the_wait_for_a_busy_api_can_be_cancelled_and_keeps_the_jobs_time(self):
        self.api.default = failure(529, "overloaded_error", headers={"retry-after": "30"})
        started = time.monotonic()
        with self.assertRaises(InferenceUnavailableError) as raised:
            self.update(self.runtime(), should_stop=lambda: time.monotonic() - started > 1)
        self.assertEqual(str(raised.exception), "cancelled")
        self.assertLess(time.monotonic() - started, 10)
        # Ten seconds of the job are left: a wait of thirty is not begun.
        self.api.requests.clear()
        job = _DeadlineInference(self.engine(), 10.0, 10.0, lambda: 0.0)
        started = time.monotonic()
        with self.assertRaises(ProviderBusyError):
            self.update(self.runtime(job))
        self.assertLess(time.monotonic() - started, 5)
        self.assertEqual(len(self.api.requests), 1)

    def test_a_cut_answer_gets_more_thinking_room_and_twice_cut_is_not_repaired(self):
        self.api.default = answer('{"proposals": [', "max_tokens")
        engine = self.engine()
        metered = self.metered(engine)
        with self.assertRaises(InferenceValidationError):
            self.update(self.runtime(metered))
        room = anthropic_engine.THINKING_ROOM["medium"]
        first, second, *rest = (body["max_tokens"] for _, _, body in self.api.requests)
        self.assertEqual(second, 2 * first)
        self.assertGreater(first, room)
        # The part is asked once more with its growth, and nothing repairs either: four calls.
        self.assertEqual(rest, [first, second])
        held = [row["held_micro"] for row in rows(self.data)]
        self.assertGreater(held[1] - held[0], room * PRICE["outputMicroPerMTok"] // 1_000_000)

    def test_a_connection_that_breaks_costs_the_hold_and_is_not_asked_again(self):
        self.api.drop = True
        with self.assertRaises(InferenceConnectionLostError) as raised:
            self.update(self.runtime(self.metered(self.engine())))
        self.assertEqual(classify_assistant_error(raised.exception), "runtime_unavailable")
        self.assertEqual(len(self.api.requests), 1)
        [row] = rows(self.data)
        self.assertEqual(row["cost_micro"], row["held_micro"])
        self.assertGreater(row["held_micro"], 0)
        # A connection that was never made costs nothing.
        closed = FakeApi()
        closed.close()
        engine = AnthropicInferenceEngine(
            None, self.log, environ=settings(self.data), base_url=closed.url
        )
        self.addCleanup(engine.close)
        with self.assertRaises(InferenceUnavailableError):
            self.metered(engine, job="refused").invoke(payload())
        [row] = [row for row in rows(self.data) if row["job_id"] == "refused"]
        self.assertEqual((row["state"], row["cost_micro"]), ("settled", 0))

    def test_a_redirect_is_not_followed(self):
        elsewhere = FakeApi()
        self.addCleanup(elsewhere.close)
        self.api.default = (307, {}, {"location": f"{elsewhere.url}/v1/messages"})
        with self.assertRaises(InferenceHTTPError):
            self.engine().invoke(payload())
        self.assertEqual(len(self.api.requests), 1)
        self.assertEqual(elsewhere.requests, [])


@unittest.skipUnless(HAS_SDK, NEEDS_SDK)
class KeyStaysSecretTests(_UsageServer):
    """The key is in no status, log line, error, job or relay answer, also when echoed."""

    def setUp(self) -> None:
        self.api = FakeApi()
        self.addCleanup(self.api.close)
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.events = RecordingLogger()
        engine = AnthropicInferenceEngine(
            None,
            self.events,
            environ=settings(Path(self.folder.name)),
            base_url=self.api.url,
        )
        self.addCleanup(engine.close)
        self.assistant = AssistantRuntime(
            Path("."),
            Path("."),
            engine,
            progress=cast(Any, _Progress()),
            read_tools=StoryWorldReadTools(),
            token_cache=BoundedTokenCountCache(),
        )
        super().setUp()
        # The status route asks the same runtime, not the base class's stand-in.
        self.application.assistant_services = AssistantServices(self.assistant, self.runner)

    def write_limits(self, **changes: Any) -> None:
        document = limits_document({"gpt-x": PRICE}, **changes)
        self.limits_path.write_text(json.dumps(document), encoding="utf-8")

    def get(self, path: str) -> str:
        _, _, body, _ = self._request("GET", path, cookies={"__Host-quiltor_session": self.session})
        return body.decode("utf-8") if isinstance(body, bytes) else body

    def test_an_echoed_key_goes_nowhere(self):
        capture = LogCapture()
        stream = io.StringIO()
        plain = logging.StreamHandler(stream)
        root = logging.getLogger()
        level = root.level
        root.setLevel(logging.DEBUG)
        for handler in (capture, plain):
            root.addHandler(handler)
            logging.getLogger("quiltor").addHandler(handler)
        try:
            world = self.world()
            seen = [self.get(f"/api/assistant/status?world={world}")]
            self.assertIn(MODEL, seen[0])
            echo = f"invalid x-api-key {KEY}"
            for number, status in enumerate((401, 400, 429, 500)):
                self.api.default = failure(status, KEY, echo, headers={"request-id": KEY})
                _, submitted = self.submit(world, f"key-{number}")
                job = submitted["job"]["id"]
                present(self.runner.wait(job, "alice", world, timeout=JOB_WAIT_SECONDS))
                answered = self.get(f"/api/assistant/job?world={world}&id={job}")
                self.assertIn('"failed"', answered)
                seen.append(answered)
                seen.append(self.get(f"/api/assistant/relay/next?world={world}&job={job}"))
        finally:
            for handler in (capture, plain):
                root.removeHandler(handler)
                logging.getLogger("quiltor").removeHandler(handler)
            root.setLevel(level)
        seen += [capture.text(), stream.getvalue(), repr(self.events.events)]
        self.assertTrue(self.api.requests)
        for text in seen:
            self.assertNotIn(KEY, text)


class ProbeTests(_Claude):
    def probe(self, **changes: str) -> tuple[int, str]:
        out = io.StringIO()
        code = usage_probe.run(
            [],
            environ=settings(self.data, **changes),
            base_url=self.api.url,
            out=out,
            err=out,
        )
        return code, out.getvalue()

    @unittest.skipUnless(HAS_SDK, NEEDS_SDK)
    def test_the_probe_sends_both_real_schemas_and_prints_one_line_each_and_no_key(self):
        code, text = self.probe()
        self.assertEqual(code, 0, text)
        sent = [body["output_config"]["format"]["schema"] for _, _, body in self.api.requests]
        self.assertEqual(
            sent,
            [
                anthropic_engine.claude_schema(json_schema_format(schema)["json_schema"]["schema"])
                for _, schema in anthropic_engine.reply_schemas()
            ],
        )
        self.assertEqual([optional_fields(schema) for schema in sent], [30, 44])
        cost = call_cost_micro(self.price(), USED) / 1_000_000
        self.assertIn(f"model: {MODEL} (effort medium)", text)
        for title in ("world update", "chat step"):
            self.assertIn(
                f"{title} schema: accepted; input 100, output 40, cache read 600, "
                f"cache write 50 tokens; ${cost:.6f} (price anthropic-test)\n",
                text,
            )
        self.assertNotIn(KEY, text)
        # A refused schema is named, and the other one is still tried.
        self.api.requests.clear()
        self.api.queue = [failure(400, "invalid_request_error", "Schema is too complex")]
        code, text = self.probe()
        self.assertEqual(code, 1, text)
        self.assertIn("world update schema: failed: The Claude API answered HTTP 400", text)
        self.assertIn("chat step schema: accepted", text)

    def test_the_probe_says_why_it_cannot_call(self):
        code, text = self.probe(QUILTOR_AI_KEY_FILE="")
        self.assertEqual(code, 1)
        self.assertIn("QUILTOR_AI_KEY_FILE", text)
        self.assertEqual(self.api.requests, [])


if __name__ == "__main__":
    unittest.main()
