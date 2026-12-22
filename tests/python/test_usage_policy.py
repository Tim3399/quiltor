"""The usage limits of a hosted deployment (T-584, D-584-c).

Windows of the anchor day, the two thresholds per scope, blocked accounts, the race of two
calls, the check at claim, the stop of a running job and the fold of old detail rows.
"""

from __future__ import annotations

import json
import sqlite3
import tempfile
import threading
import unittest
from contextlib import closing
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.infrastructure.inference.usage_limits_file import UsageLimitsSource
from quiltor.infrastructure.persistence.assistant_jobs import AssistantJobStore
from quiltor.infrastructure.persistence.assistant_usage import (
    AssistantUsageLedger,
    UsageTotals,
    UsageWindows,
    connect_read_only,
    ledger_path,
)
from quiltor.modules.assistant import completion
from quiltor.modules.assistant.jobs import AssistantJobRunner
from quiltor.modules.assistant.planner import plan
from quiltor.modules.assistant.usage_meter import (
    ACCOUNT_BLOCKED,
    BUDGET_EXHAUSTED,
    QUOTA_EXCEEDED,
    USAGE_UNAVAILABLE,
    UsageMeter,
    UsageRefused,
)
from quiltor.modules.assistant.usage_period import day_bounds, period_bounds, reset_text
from quiltor.modules.assistant.usage_policy import LimitsPolicy
from tests.python.narrowing import present
from tests.python.test_assistant_jobs import (
    WORLD_ID,
    FakeInteractionLogger,
    FakeWorldAccess,
    SilentLogger,
    TestMetrics,
    chat_runtime,
    create_world_file,
    execution,
    intent,
)
from tests.python.test_assistant_partial_extraction import (
    NAMES,
    Engine,
    body,
    extract,
    missing,
    names,
)
from tests.python.test_usage_meter import (
    PRICE,
    MeterEngine,
    QuestionAssistant,
    question_payload,
    rows,
)

MODEL = "gpt-x"
DAY = 500_000
MONTH = 5_000_000
ALLOWANCE = 50_000
ADMISSION = 170_000_000
HARD = 180_000_000
JOB_WAIT_SECONDS = 15
NOW = datetime(2026, 12, 21, 15, 0, tzinfo=UTC)


def utc(*parts: int) -> datetime:
    return datetime(*parts, tzinfo=UTC)


def document(**changes: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "version": 1,
        "host": "quiltor-test",
        "periodAnchorDay": 4,
        "userDefaults": {"dayMicro": DAY, "monthMicro": MONTH, "overrunAllowanceMicro": ALLOWANCE},
        "hostLimits": {"admissionMicro": ADMISSION, "hardMicro": HARD},
        "accounts": {},
        "prices": {MODEL: PRICE},
    }
    return {**base, **changes}


class Clock:
    def __init__(self, now: datetime = NOW) -> None:
        self.now = now

    def __call__(self) -> datetime:
        return self.now


class _Folder(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.data = Path(self.tmp.name)
        self.clock = Clock()

    def limits(self, **changes: Any) -> UsageLimitsSource:
        path = self.data / "assistant-limits.json"
        path.write_text(json.dumps(document(**changes)), encoding="utf-8")
        return UsageLimitsSource(path, SilentLogger())

    def policy(self, limits: UsageLimitsSource) -> LimitsPolicy:
        return LimitsPolicy(limits, UsageWindows, clock=self.clock)

    def meter(self, limits: UsageLimitsSource | None = None, *, policy=None) -> UsageMeter:
        limits = limits or self.limits()
        return UsageMeter(
            ledger=AssistantUsageLedger(ledger_path(self.data), clock=self.clock),
            limits=limits,
            policy=policy or self.policy(limits),
            model=MODEL,
            clock=self.clock,
        )


class PeriodTests(unittest.TestCase):
    """One period function for the windows, `resetAt` and the fold (A-10 3.1)."""

    def test_the_day_changes_at_midnight_utc(self):
        before, after = utc(2026, 12, 21, 23, 59, 59), utc(2026, 12, 22, 0, 0, 0)
        self.assertEqual(day_bounds(before), (utc(2026, 12, 21), utc(2026, 12, 22)))
        self.assertEqual(day_bounds(after), (utc(2026, 12, 22), utc(2026, 12, 23)))
        # A moment in another zone counts by its UTC day.
        berlin = datetime(2026, 12, 22, 0, 30, tzinfo=timezone(timedelta(hours=1)))
        self.assertEqual(day_bounds(berlin)[0], utc(2026, 12, 21))

    def test_the_period_starts_on_the_anchor_day_itself(self):
        self.assertEqual(period_bounds(utc(2026, 12, 4), 4), (utc(2026, 12, 4), utc(2027, 1, 4)))
        self.assertEqual(
            period_bounds(utc(2026, 12, 3, 23, 59, 59), 4), (utc(2026, 11, 4), utc(2026, 12, 4))
        )

    def test_a_period_from_a_31_day_month_into_february(self):
        self.assertEqual(period_bounds(utc(2027, 1, 31, 12), 1), (utc(2027, 1, 1), utc(2027, 2, 1)))
        self.assertEqual(period_bounds(utc(2027, 2, 1), 1), (utc(2027, 2, 1), utc(2027, 3, 1)))
        self.assertEqual(
            period_bounds(utc(2027, 1, 31, 12), 28), (utc(2027, 1, 28), utc(2027, 2, 28))
        )

    def test_anchor_day_28(self):
        self.assertEqual(
            period_bounds(utc(2027, 2, 27, 23, 59), 28), (utc(2027, 1, 28), utc(2027, 2, 28))
        )
        self.assertEqual(period_bounds(utc(2027, 2, 28), 28), (utc(2027, 2, 28), utc(2027, 3, 28)))
        self.assertEqual(period_bounds(utc(2027, 1, 5), 28), (utc(2026, 12, 28), utc(2027, 1, 28)))

    def test_an_anchor_day_outside_1_to_28_is_refused(self):
        for anchor in (0, 29):
            with self.subTest(anchor), self.assertRaises(ValueError):
                period_bounds(NOW, anchor)

    def test_reset_at_is_an_utc_instant(self):
        self.assertEqual(reset_text(utc(2026, 12, 22)), "2026-12-22T00:00:00Z")


class WindowTests(_Folder):
    def test_the_windows_follow_the_anchor_day_of_the_file(self):
        windows = self.policy(self.limits()).windows(utc(2026, 12, 3, 10))
        self.assertEqual(windows.user_day_start, utc(2026, 12, 3))
        self.assertEqual(windows.user_period_start, utc(2026, 11, 4))
        self.assertEqual(windows.host_period_start, utc(2026, 11, 4))

    def test_without_a_limits_file_the_anchor_day_is_1(self):
        policy = self.policy(UsageLimitsSource(None, SilentLogger()))
        self.assertEqual(policy.windows(utc(2026, 12, 3, 10)).user_period_start, utc(2026, 12, 1))

    def test_a_call_just_before_midnight_counts_for_that_day_only(self):
        # The day limit is the cost of one call (8100: 1200 tokens in, 300 out).
        meter = self.meter(
            self.limits(userDefaults={**document()["userDefaults"], "dayMicro": 8100})
        )
        self.clock.now = utc(2026, 12, 21, 23, 59, 59)
        meter.wrap(MeterEngine(), owner_sub="alice", job_id="j", runner="r").invoke(
            question_payload()
        )
        refused = present(meter.check_admission("alice"))
        self.assertEqual(refused.code, QUOTA_EXCEEDED)
        self.assertEqual(refused.params, {"scope": "day", "resetAt": "2026-12-22T00:00:00Z"})
        self.clock.now = utc(2026, 12, 22, 0, 0, 0)
        self.assertIsNone(meter.check_admission("alice"))


class AdmissionTests(_Folder):
    """The two thresholds per scope (A-10 3.2), compared with the totals as they stand."""

    def admit(
        self, totals: tuple[int, int, int], *, in_job: bool, owner: str = "alice", **changes: Any
    ) -> UsageRefused | None:
        limits = self.limits(**changes)
        day, month, host = totals
        return self.policy(limits).admit(
            owner, UsageTotals(day, month, host), limits.current(), in_job
        )

    def assert_refused(self, refused: UsageRefused | None, code: str, params: dict[str, Any]):
        self.assertIsNotNone(refused)
        assert refused is not None
        self.assertEqual((refused.code, dict(refused.params)), (code, params))

    def test_the_user_day_limit(self):
        tomorrow = {"scope": "day", "resetAt": "2026-12-22T00:00:00Z"}
        self.assertIsNone(self.admit((DAY - 1, DAY - 1, 0), in_job=False))
        self.assert_refused(self.admit((DAY, DAY, 0), in_job=False), QUOTA_EXCEEDED, tomorrow)
        # A running job goes on up to the allowance.
        self.assertIsNone(self.admit((DAY + ALLOWANCE - 1, DAY, 0), in_job=True))
        self.assert_refused(
            self.admit((DAY + ALLOWANCE, DAY, 0), in_job=True), QUOTA_EXCEEDED, tomorrow
        )

    def test_the_user_month_limit(self):
        period_end = {"scope": "month", "resetAt": "2027-01-04T00:00:00Z"}
        self.assertIsNone(self.admit((0, MONTH - 1, 0), in_job=False))
        self.assert_refused(self.admit((0, MONTH, 0), in_job=False), QUOTA_EXCEEDED, period_end)
        self.assertIsNone(self.admit((0, MONTH + ALLOWANCE - 1, 0), in_job=True))
        self.assert_refused(
            self.admit((0, MONTH + ALLOWANCE, 0), in_job=True), QUOTA_EXCEEDED, period_end
        )

    def test_a_spent_month_names_its_reset_even_when_the_day_is_spent_too(self):
        # Tomorrow the month is still spent: the day's reset would promise too much.
        for in_job in (False, True):
            self.assert_refused(
                self.admit((2 * MONTH, 2 * MONTH, 0), in_job=in_job),
                QUOTA_EXCEEDED,
                {"scope": "month", "resetAt": "2027-01-04T00:00:00Z"},
            )

    def test_a_spent_host_budget_names_its_reset_even_when_the_day_is_spent_too(self):
        for in_job in (False, True):
            self.assert_refused(
                self.admit((2 * DAY, 2 * DAY, HARD), in_job=in_job),
                BUDGET_EXHAUSTED,
                {"resetAt": "2027-01-04T00:00:00Z"},
            )

    def test_the_host_admission_limit_refuses_a_new_job(self):
        self.assertIsNone(self.admit((0, 0, ADMISSION - 1), in_job=False))
        self.assert_refused(
            self.admit((0, 0, ADMISSION), in_job=False),
            BUDGET_EXHAUSTED,
            {"resetAt": "2027-01-04T00:00:00Z"},
        )

    def test_the_host_hard_limit_stops_a_running_job(self):
        self.assertIsNone(self.admit((0, 0, ADMISSION), in_job=True))
        self.assertIsNone(self.admit((0, 0, HARD - 1), in_job=True))
        self.assert_refused(
            self.admit((0, 0, HARD), in_job=True),
            BUDGET_EXHAUSTED,
            {"resetAt": "2027-01-04T00:00:00Z"},
        )

    def test_a_blocked_account_is_refused(self):
        accounts = {"bob": {"blocked": True}}
        for in_job in (False, True):
            refused = present(self.admit((0, 0, 0), in_job=in_job, owner="bob", accounts=accounts))
            self.assertEqual((refused.code, refused.http_status), (ACCOUNT_BLOCKED, 403))
        self.assertIsNone(self.admit((0, 0, 0), in_job=False, owner="alice", accounts=accounts))

    def test_a_limit_of_0_refuses_at_once(self):
        accounts = {"bob": {"dayMicro": 0}}
        refused = present(self.admit((0, 0, 0), in_job=False, owner="bob", accounts=accounts))
        self.assertEqual((refused.code, refused.params["scope"]), (QUOTA_EXCEEDED, "day"))

    def test_an_account_override_from_the_file(self):
        accounts = {"bob": {"dayMicro": 1000, "monthMicro": 2000}}
        self.assertIsNotNone(
            self.admit((1000, 1000, 0), in_job=False, owner="bob", accounts=accounts)
        )
        self.assertIsNone(
            self.admit((1000, 1000, 0), in_job=False, owner="alice", accounts=accounts)
        )
        month = present(self.admit((0, 2000, 0), in_job=False, owner="bob", accounts=accounts))
        self.assertEqual(month.params["scope"], "month")

    def test_without_a_limits_file_nothing_is_limited(self):
        meter = self.meter(UsageLimitsSource(None, SilentLogger()))
        metered = meter.wrap(MeterEngine(), owner_sub="alice", job_id="j", runner="r")
        with patch.object(meter.policy, "admit", side_effect=AssertionError("asked")):
            self.assertIsNone(meter.check_admission("alice"))
            metered.invoke(question_payload())
        self.assertEqual([row["outcome"] for row in rows(self.data)], ["ok"])


class _AnnouncingPolicy(LimitsPolicy):
    """Sets `entered` when the named thread asks for the windows, just before it reserves."""

    def __init__(self, limits, clock, thread_name: str) -> None:
        super().__init__(limits, UsageWindows, clock=clock)
        self.thread_name = thread_name
        self.entered = threading.Event()

    def windows(self, now):
        if threading.current_thread().name == self.thread_name:
            self.entered.set()
        return super().windows(now)


class RaceTests(_Folder):
    def test_two_calls_at_once_against_a_limit_for_one_admit_exactly_one(self):
        # One call (hold 13500, cost 8100) reaches the day limit, open or settled; a running job
        # has no allowance here.
        limits = self.limits(
            userDefaults={"dayMicro": 8100, "monthMicro": MONTH, "overrunAllowanceMicro": 0}
        )
        policy = _AnnouncingPolicy(limits, self.clock, "second-call")
        meter = self.meter(limits, policy=policy)
        outcomes: dict[str, str] = {}

        def call(name: str, job: str) -> None:
            metered = meter.wrap(MeterEngine(), owner_sub="alice", job_id=job, runner="r")
            try:
                metered.invoke(question_payload())
                outcomes[name] = "admitted"
            except UsageRefused as refused:
                outcomes[name] = refused.code

        second = threading.Thread(target=call, args=("second", "j2"), name="second-call")

        def between_sum_and_insert() -> None:
            # The first call has summed and admitted; the second one now asks too.
            ledger.before_insert = None
            second.start()
            self.assertTrue(policy.entered.wait(timeout=5))

        ledger = cast(AssistantUsageLedger, meter.ledger)
        ledger.before_insert = between_sum_and_insert
        call("first", "j1")
        second.join(timeout=15)
        self.assertFalse(second.is_alive())
        spent = sum(row["cost_micro"] for row in rows(self.data))
        self.assertLessEqual(spent, 8100, "the day limit was overdrawn")
        self.assertEqual(sorted(outcomes.values()), ["admitted", QUOTA_EXCEEDED])


class _Runner(_Folder):
    def setUp(self) -> None:
        super().setUp()
        create_world_file(self.data)
        self.runners: list[AssistantJobRunner] = []

    def tearDown(self) -> None:
        for runner in self.runners:
            runner.close(timeout=5.0)

    def runner(self, assistant: Any, meter: UsageMeter) -> AssistantJobRunner:
        runner = AssistantJobRunner(
            assistant,
            store_factory=lambda: AssistantJobStore(self.data / "assistant-jobs.sqlite3"),
            interaction_logger=FakeInteractionLogger(),
            world_access=FakeWorldAccess(self.data),
            structured_logger=SilentLogger(),
            metrics=TestMetrics(),
            usage_meter=meter,
        )
        runner.runner = "run-a"
        self.runners.append(runner)
        return runner

    def run_job(self, runner: AssistantJobRunner, owner: str = "alice") -> dict[str, Any]:
        question = "Wer ist Mara?"
        job, _ = runner.submit(
            owner_sub=owner,
            world_id=WORLD_ID,
            idempotency_key=f"key-{owner}",
            intent=intent(question),
            execution=execution(question),
        )
        return present(runner.wait(job["id"], owner, WORLD_ID, timeout=JOB_WAIT_SECONDS))


class ClaimTests(_Runner):
    """A job is checked again when it is claimed, next to the premium re-check (p2 F-584-2)."""

    def test_a_job_refused_at_claim_fails_with_the_code_and_reset_at_on_the_wire(self):
        engine = MeterEngine()
        limits = self.limits(accounts={"alice": {"dayMicro": 0}})
        terminal = self.run_job(self.runner(QuestionAssistant(engine), self.meter(limits)))
        self.assertEqual(terminal["status"], "failed")
        self.assertEqual(terminal["errorType"], QUOTA_EXCEEDED)
        self.assertEqual(terminal["httpStatus"], 429)
        self.assertEqual(terminal["resetAt"], "2026-12-22T00:00:00Z")
        self.assertEqual(engine.payloads, [])
        self.assertEqual(rows(self.data), [])

    def test_a_blocked_account_fails_at_claim(self):
        engine = MeterEngine()
        limits = self.limits(accounts={"alice": {"blocked": True}})
        terminal = self.run_job(self.runner(QuestionAssistant(engine), self.meter(limits)))
        self.assertEqual((terminal["errorType"], terminal["httpStatus"]), (ACCOUNT_BLOCKED, 403))
        self.assertNotIn("resetAt", terminal)
        self.assertEqual(engine.payloads, [])

    def test_unavailable_limits_fail_at_claim(self):
        missing_file = UsageLimitsSource(self.data / "not-there.json", SilentLogger())
        meter = self.meter(missing_file)
        self.assertEqual(present(meter.check_admission("alice")).code, USAGE_UNAVAILABLE)
        terminal = self.run_job(self.runner(QuestionAssistant(MeterEngine()), meter))
        self.assertEqual(terminal["errorType"], USAGE_UNAVAILABLE)

    def test_an_admitted_job_runs(self):
        terminal = self.run_job(self.runner(QuestionAssistant(MeterEngine()), self.meter()))
        self.assertEqual(terminal["status"], "completed")
        self.assertNotIn("resetAt", terminal)


class _StopAfter(LimitsPolicy):
    """Admits `calls` calls inside a job and then stops the job, as the threshold does."""

    def __init__(self, limits, clock, calls: int) -> None:
        super().__init__(limits, UsageWindows, clock=clock)
        self.left = calls
        self.refused = 0
        self.refusal = UsageRefused(
            QUOTA_EXCEEDED, {"scope": "day", "resetAt": "2026-12-22T00:00:00Z"}
        )

    def admit(self, owner_sub, totals, limits, in_job):
        if not in_job:
            return super().admit(owner_sub, totals, limits, in_job)
        if self.left <= 0:
            self.refused += 1
            return self.refusal
        self.left -= 1
        return None


class StopTests(_Runner):
    """A running job reaches its stop threshold (p2 F-584-2)."""

    def test_an_extraction_returns_its_partial_result_and_asks_nothing_more(self):
        limits = self.limits()
        policy = _StopAfter(limits, self.clock, calls=1)
        meter = self.meter(limits, policy=policy)
        engine = Engine()
        # One group and one part per chapter (extract sets this on the wrapper only).
        engine.heavy = {body(letter) for letter in "ABC"}
        metered = meter.wrap(engine, owner_sub="alice", job_id="j", runner="r")
        with self.assertNoLogs(completion.LOGGER, "ERROR"):
            result = extract(cast(Any, metered), "ABC")
        self.assertEqual(names(result), [NAMES["A"]])
        self.assertEqual(engine.calls, ["A"])
        self.assertEqual(
            missing(result), [("c-B", "chapter", "stopped"), ("c-C", "chapter", "stopped")]
        )
        self.assertIs(result["extraction"]["complete"], False)
        self.assertEqual([row["outcome"] for row in rows(self.data)], ["ok"])
        # The refused call is not asked again, and no later part asks either.
        self.assertEqual(policy.refused, 1)

    def test_an_extraction_stopped_before_its_first_part_fails_with_the_code(self):
        limits = self.limits()
        meter = self.meter(limits, policy=_StopAfter(limits, self.clock, calls=0))
        engine = Engine()
        with self.assertRaises(UsageRefused):
            extract(cast(Any, meter.wrap(engine, owner_sub="alice", job_id="j", runner="r")), "AB")
        self.assertEqual(engine.calls, [])

    def test_a_chat_job_fails_with_the_quota_code(self):
        limits = self.limits()
        meter = self.meter(limits, policy=_StopAfter(limits, self.clock, calls=0))
        engine = MeterEngine()
        terminal = self.run_job(self.runner(chat_runtime(engine), meter))
        self.assertEqual(terminal["status"], "failed")
        self.assertEqual(terminal["errorType"], QUOTA_EXCEEDED)
        self.assertEqual(terminal["resetAt"], "2026-12-22T00:00:00Z")
        self.assertEqual(engine.payloads, [])

    def test_the_planner_does_not_swallow_a_refusal(self):
        refusal = UsageRefused(QUOTA_EXCEEDED, {"scope": "day", "resetAt": "x"})

        def refused(payload: Any) -> dict[str, Any]:
            raise refusal

        with self.assertRaises(UsageRefused) as raised:
            plan("Analysiere die möglichen Widersprüche.", [], refused)
        self.assertIs(raised.exception, refusal)


class FoldTests(_Runner):
    """Detail rows of the running and the previous period stay; older ones are folded."""

    def call_at(self, meter: UsageMeter, moment: datetime, job: str) -> None:
        self.clock.now = moment
        meter.wrap(MeterEngine(), owner_sub="alice", job_id=job, runner="r").invoke(
            question_payload()
        )

    def periods(self) -> list[tuple[str, int]]:
        with closing(connect_read_only(ledger_path(self.data))) as conn:
            return [
                (row["period_start"], row["calls"])
                for row in conn.execute(
                    "SELECT period_start, calls FROM usage_periods ORDER BY period_start"
                )
            ]

    def test_after_a_period_change_older_rows_are_folded_and_the_running_period_is_unchanged(self):
        meter = self.meter()
        for moment, job in (
            (utc(2026, 9, 10), "september"),
            (utc(2026, 10, 10), "october"),
            (utc(2026, 11, 10), "november"),
            (utc(2026, 12, 10), "december"),
        ):
            self.call_at(meter, moment, job)
        self.clock.now = utc(2026, 12, 21)
        windows = meter.policy.windows(self.clock.now)
        before = meter.ledger.totals("alice", "quiltor-test", windows)

        self.assertTrue(meter.fold_due())

        self.assertEqual([row["job_id"] for row in rows(self.data)], ["november", "december"])
        self.assertEqual(
            self.periods(), [("2026-09-04T00:00:00.000000Z", 1), ("2026-10-04T00:00:00.000000Z", 1)]
        )
        self.assertEqual(meter.ledger.totals("alice", "quiltor-test", windows), before)
        self.assertIsNone(meter.check_admission("alice"))
        # Once per period: the next claim does nothing, a new period folds again.
        self.assertFalse(meter.fold_due())
        self.clock.now = utc(2027, 1, 4)
        self.assertTrue(meter.fold_due())
        self.assertEqual([row["job_id"] for row in rows(self.data)], ["december"])

    def test_the_runner_folds_at_its_start(self):
        meter = self.meter()
        self.call_at(meter, utc(2026, 9, 10), "september")
        self.clock.now = utc(2026, 12, 21)
        self.runner(QuestionAssistant(MeterEngine()), meter).start()
        self.assertEqual(rows(self.data), [])
        self.assertEqual(len(self.periods()), 1)

    def test_the_first_claim_of_a_new_period_folds(self):
        meter = self.meter()
        runner = self.runner(QuestionAssistant(MeterEngine()), meter)
        runner.start()  # folds December's nothing
        self.call_at(meter, utc(2026, 9, 10), "september")
        self.clock.now = utc(2027, 1, 5)
        self.assertEqual(self.run_job(runner)["status"], "completed")
        self.assertNotIn("september", [row["job_id"] for row in rows(self.data)])
        self.assertEqual(len(self.periods()), 1)

    def test_a_failed_fold_is_logged_and_the_next_claim_folds_again(self):
        meter = self.meter()
        runner = self.runner(QuestionAssistant(MeterEngine()), meter)
        events: list[tuple[str, str, dict[str, Any]]] = []
        runner.structured_logger = cast(
            Any,
            SimpleNamespace(
                event=lambda level, name, **fields: events.append((level, name, fields))
            ),
        )
        self.call_at(meter, utc(2026, 9, 10), "september")
        self.clock.now = utc(2027, 1, 5)
        failing = patch.object(
            meter.ledger, "fold", side_effect=sqlite3.OperationalError("database is locked")
        )
        with failing:
            runner.start()
            self.assertEqual(self.run_job(runner)["status"], "completed")
        failures = [event for event in events if event[1] == "assistant.usage_fold_failed"]
        self.assertEqual(
            failures,
            [("warning", "assistant.usage_fold_failed", {"error_type": "OperationalError"})] * 2,
        )
        self.assertIn("september", [row["job_id"] for row in rows(self.data)])
        self.assertEqual(self.run_job(runner, owner="bob")["status"], "completed")
        self.assertNotIn("september", [row["job_id"] for row in rows(self.data)])

    def test_no_fold_while_the_limits_are_unavailable(self):
        meter = self.meter(UsageLimitsSource(self.data / "not-there.json", SilentLogger()))
        self.assertFalse(meter.fold_due())


if __name__ == "__main__":
    unittest.main()
