"""Usage limits at the HTTP boundary (T-584, D-584-e).

Refusals in the structured-error shape, the submit check after the idempotency lookup, the
usage route with shares and reset times but never an amount, and `resetAt` on a failed job.
"""

from __future__ import annotations

import json
import os
import sqlite3
import time
from contextlib import closing
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.bootstrap.application import AssistantServices
from quiltor.delivery.http.routes import assistant as assistant_routes
from quiltor.infrastructure.inference.usage_limits_file import UsageLimitsSource
from quiltor.infrastructure.persistence.assistant_jobs import AssistantJobStore
from quiltor.infrastructure.persistence.assistant_usage import (
    AssistantUsageLedger,
    UsageWindows,
    ledger_path,
)
from quiltor.modules.assistant.jobs import AssistantJobRunner
from quiltor.modules.assistant.usage_cost import UsageTokens
from quiltor.modules.assistant.usage_meter import QUOTA_EXCEEDED, UsageMeter, UsageRefused
from quiltor.modules.assistant.usage_policy import LimitsPolicy
from tests.python.narrowing import present
from tests.python.test_assistant_jobs import (
    JOB_WAIT_SECONDS,
    FakeAssistant,
    FakeInteractionLogger,
    SilentLogger,
    TestMetrics,
)
from tests.python.test_audit268_ai_premium import _EveryWorldExists
from tests.python.test_server_auth import _LiveAuthServerTestCase
from tests.python.test_usage_policy import Clock, document

NOW = datetime(2026, 12, 21, 15, 0, tzinfo=UTC)
TOMORROW = "2026-12-22T00:00:00Z"
PERIOD_END = "2027-01-04T00:00:00Z"
SHARE_KEYS = {"ok", "metered", "day", "month", "percent", "resetAt"}


def without_request_id(body: dict[str, Any]) -> dict[str, Any]:
    """The answer without the per-request id the server adds to every error."""
    error = {key: value for key, value in body["error"].items() if key != "requestId"}
    return {**body, "error": error}


def keys_of(value: Any) -> set[str]:
    if isinstance(value, dict):
        return set(value) | {key for item in value.values() for key in keys_of(item)}
    return set()


class _RefusingAssistant(FakeAssistant):
    """Stops the job as a call over the limit would, mid-job."""

    def complete(self, question, *args, **kwargs):
        raise UsageRefused(QUOTA_EXCEEDED, {"scope": "month", "resetAt": PERIOD_END})


class _UsageServer(_LiveAuthServerTestCase):
    assistant: Any = None

    def setUp(self) -> None:
        super().setUp()
        self.root = Path(self.temp.name)
        self.clock = Clock(NOW)
        self.limits_path = self.root / "assistant-limits.json"
        self.write_limits()
        self.meter = UsageMeter(
            ledger=AssistantUsageLedger(ledger_path(self.root), clock=self.clock),
            limits=(limits := UsageLimitsSource(self.limits_path, SilentLogger())),
            policy=LimitsPolicy(limits, UsageWindows, clock=self.clock),
            model="gpt-x",
            clock=self.clock,
        )
        self.runner = AssistantJobRunner(
            self.assistant or FakeAssistant(),
            store_factory=lambda: AssistantJobStore(self.root / "usage-jobs.sqlite3"),
            interaction_logger=FakeInteractionLogger(),
            world_access=_EveryWorldExists(),
            structured_logger=SilentLogger(),
            metrics=TestMetrics(),
            client_runtime_factory=lambda job, request: FakeAssistant(),
            usage_meter=self.meter,
        )
        self.close_before_teardown(self.runner.close)
        self.application.assistant_services = AssistantServices(MagicMock(), self.runner)
        self.session = self._login("alice")

    def write_limits(self, **changes: Any) -> None:
        self.limits_path.write_text(json.dumps(document(**changes)), encoding="utf-8")
        # A new mtime for every write, so the source reads the file again.
        stamp = getattr(self, "_stamp", 1_700_000_000) + 10
        self._stamp = stamp
        os.utime(self.limits_path, (stamp, stamp))

    def world(self) -> str:
        status, _, body, _ = self._request(
            "POST",
            "/api/worlds/create",
            body={"title": "Welt", "backupUrl": ""},
            cookies={"quiltor_session": self.session},
        )
        self.assertEqual(status, 200, body)
        return json.loads(body)["world"]["id"]

    def submit(self, world: str, key: str, engine: dict[str, Any] | None = None):
        body: dict[str, Any] = {"worldId": world, "question": "Wer ist Tarek?", "mode": "chat"}
        if engine is not None:
            body["engine"] = engine
        status, _, raw, _ = self._request(
            "POST",
            "/api/assistant/jobs",
            body=body,
            headers={"Idempotency-Key": key},
            cookies={"quiltor_session": self.session},
        )
        return status, json.loads(raw)

    def usage(self, session: str | None = None):
        status, _, raw, cookies = self._request(
            "GET", "/api/assistant/usage", cookies={"quiltor_session": session or self.session}
        )
        return status, json.loads(raw), cookies

    def stored_jobs(self) -> int:
        with closing(sqlite3.connect(self.root / "usage-jobs.sqlite3")) as conn:
            return conn.execute("SELECT COUNT(*) FROM assistant_jobs").fetchone()[0]

    def spend(self, cost: int, *, owner: str = "alice") -> None:
        reservation = self.meter.ledger.reserve(
            owner_sub=owner,
            host="quiltor-test",
            job_id="seed",
            call_no=1,
            model="gpt-x",
            held_micro=cost,
            price_version="v",
            runner="r",
            windows=self.meter.policy.windows(NOW),
            admit=lambda totals: None,
        )
        self.meter.ledger.settle(
            present(reservation.call_id), UsageTokens(input_tokens=1), cost, "ok"
        )


class SubmitRefusalTests(_UsageServer):
    """Each code in the structured-error shape, never retryable (A-10 3.2)."""

    def assert_refused(self, status: int, body: dict[str, Any], expected: dict[str, Any]):
        self.assertEqual(status, expected.pop("status"))
        self.assertEqual(
            without_request_id(body), {"ok": False, "error": {"retryable": False, **expected}}
        )
        self.assertEqual(self.stored_jobs(), 0)

    def test_a_spent_day_is_429_quota_exceeded_with_scope_and_reset(self):
        self.write_limits(accounts={"alice": {"dayMicro": 0}})
        status, body = self.submit(self.world(), "k")
        self.assert_refused(
            status,
            body,
            {
                "status": 429,
                "code": "assistant.quota_exceeded",
                "params": {"scope": "day", "resetAt": TOMORROW},
            },
        )

    def test_a_spent_host_budget_is_429_budget_exhausted(self):
        self.write_limits(hostLimits={"admissionMicro": 0, "hardMicro": 0})
        status, body = self.submit(self.world(), "k")
        self.assert_refused(
            status,
            body,
            {
                "status": 429,
                "code": "assistant.budget_exhausted",
                "params": {"resetAt": PERIOD_END},
            },
        )

    def test_a_blocked_account_is_403(self):
        self.write_limits(accounts={"alice": {"blocked": True}})
        status, body = self.submit(self.world(), "k")
        self.assert_refused(status, body, {"status": 403, "code": "assistant.account_blocked"})

    def test_unreadable_limits_are_503(self):
        world = self.world()
        self.limits_path.unlink()
        fresh = UsageLimitsSource(self.limits_path, SilentLogger())
        self.meter.limits = fresh
        status, body = self.submit(world, "k")
        self.assert_refused(status, body, {"status": 503, "code": "assistant.usage_unavailable"})

    def test_a_repeated_key_gets_its_job_and_not_a_refusal(self):
        world = self.world()
        status, first = self.submit(world, "same")
        self.assertEqual(status, 202, first)
        self.write_limits(accounts={"alice": {"blocked": True}})
        status, again = self.submit(world, "same")
        self.assertEqual(status, 200, again)
        self.assertEqual(again["job"]["id"], first["job"]["id"])
        self.assertFalse(again["created"])
        status, other = self.submit(world, "other")
        self.assertEqual((status, other["error"]["code"]), (403, "assistant.account_blocked"))

    def test_a_client_engine_submit_is_never_refused_for_usage(self):
        self.write_limits(accounts={"alice": {"blocked": True}})
        status, body = self.submit(self.world(), "client", engine={"kind": "webllm"})
        self.assertEqual(status, 202, body)
        self.assertEqual(body["job"]["engine"], "webllm")


class UsageRouteTests(_UsageServer):
    def test_the_share_of_day_and_month_and_no_amount(self):
        self.spend(210_000)  # of 500 000 a day and 5 000 000 a month
        status, body, _ = self.usage()
        self.assertEqual(status, 200)
        self.assertEqual(
            body,
            {
                "ok": True,
                "metered": True,
                "day": {"percent": 42, "resetAt": TOMORROW},
                "month": {"percent": 4, "resetAt": PERIOD_END},
            },
        )
        self.assertLessEqual(keys_of(body), SHARE_KEYS)
        self.assertNotIn("210000", json.dumps(body))

    def test_percent_is_rounded_down_and_capped(self):
        self.spend(499_999)
        self.assertEqual(self.usage()[1]["day"]["percent"], 99)
        self.spend(10_000_000)
        self.assertEqual(self.usage()[1]["day"]["percent"], 100)
        self.assertEqual(self.usage()[1]["month"]["percent"], 100)

    def test_a_limit_of_0_is_100_percent(self):
        self.write_limits(accounts={"alice": {"dayMicro": 0}})
        body = self.usage()[1]
        self.assertEqual((body["day"]["percent"], body["month"]["percent"]), (100, 0))

    def test_an_account_without_the_premium_role_is_not_metered(self):
        free = self._login("user-free", roles=())
        self.assertEqual(self.usage(free)[:2], (200, {"ok": True, "metered": False}))

    def test_a_blocked_account_gets_403(self):
        self.write_limits(accounts={"alice": {"blocked": True}})
        status, body, _ = self.usage()
        self.assertEqual(status, 403)
        self.assertEqual(
            without_request_id(body)["error"],
            {"code": "assistant.account_blocked", "retryable": False},
        )

    def test_unavailable_limits_get_503(self):
        self.limits_path.unlink()
        self.meter.limits = UsageLimitsSource(self.limits_path, SilentLogger())
        status, body, _ = self.usage()
        self.assertEqual(status, 503)
        self.assertEqual(
            without_request_id(body)["error"],
            {"code": "assistant.usage_unavailable", "retryable": False},
        )

    def test_without_a_limits_file_it_is_not_metered(self):
        self.meter.limits = UsageLimitsSource(None, SilentLogger())
        self.assertEqual(self.usage()[:2], (200, {"ok": True, "metered": False}))

    def test_the_poll_neither_refreshes_the_tokens_nor_extends_the_session(self):
        self.auth.store_session_tokens(
            self.session, {"access_token": "a", "refresh_token": "r", "expires_in": 1}
        )
        before = present(self.auth.get_session(self.session))
        with patch.object(
            self.auth, "refresh_tokens", return_value={"access_token": "b", "expires_in": 3600}
        ) as refresh:
            status, body, cookies = self.usage()
            self.assertEqual((status, body["metered"]), (200, True))
            self.assertEqual(refresh.call_count, 0)
            self.assertEqual(cookies, [])
            after = present(self.auth.get_session(self.session))
            self.assertEqual(after.expires_at, before.expires_at)
            self.assertEqual(after.access_expires_at, before.access_expires_at)
            # The same session on any other route is refreshed: the token was due.
            self._request("GET", "/api/worlds", cookies={"quiltor_session": self.session})
            self.assertEqual(refresh.call_count, 1)

    def test_the_poll_refuses_an_unknown_and_an_ended_session(self):
        self.assertEqual(self.usage("no-such-session")[0], 401)
        ended = self.auth.create_session("alice", "", "", ttl=0.01)
        time.sleep(0.05)
        self.assertEqual(self.usage(ended)[0], 401)

    def test_the_local_owner_is_not_metered(self):
        sent: list[Any] = []
        handler = SimpleNamespace(send_json=lambda payload, *args: sent.append(payload))
        local = SimpleNamespace(
            identity=SimpleNamespace(multi_user=False, is_premium=lambda session: True),
            # No meter is composed for a single local owner (test_usage_meter).
            assistant_jobs=SimpleNamespace(usage_meter=None),
        )
        assistant_routes.usage(handler, cast(Any, SimpleNamespace(session=None)), local)
        self.assertEqual(sent, [{"ok": True, "metered": False}])


class RefusedJobWireTests(_UsageServer):
    assistant = _RefusingAssistant()

    def test_a_stopped_job_carries_reset_at_through_the_job_route(self):
        world = self.world()
        status, created = self.submit(world, "stopped")
        self.assertEqual(status, 202, created)
        job_id = created["job"]["id"]
        present(self.runner.wait(job_id, "alice", world, timeout=JOB_WAIT_SECONDS))
        status, _, raw, _ = self._request(
            "GET",
            f"/api/assistant/job?id={job_id}&world={world}",
            cookies={"quiltor_session": self.session},
        )
        job = json.loads(raw)["job"]
        self.assertEqual(status, 200)
        self.assertEqual(
            (job["status"], job["errorType"], job["httpStatus"], job["resetAt"]),
            ("failed", "assistant.quota_exceeded", 429, PERIOD_END),
        )
