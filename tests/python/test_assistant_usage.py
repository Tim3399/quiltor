from __future__ import annotations

import json
import sqlite3
import tempfile
import threading
import time
import unittest
from contextlib import closing
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.infrastructure.persistence import assistant_usage
from quiltor.infrastructure.persistence.assistant_usage import (
    AssistantUsageLedger,
    Reservation,
    UsageTotals,
    UsageWindows,
    connect_read_only,
    ledger_path,
)
from quiltor.modules.assistant.usage_cost import UsageTokens
from quiltor.modules.assistant.usage_meter import USAGE_UNAVAILABLE, UsageRefused
from tests.python.narrowing import present

ROOT = Path(__file__).resolve().parents[2]
CHAIN = ROOT / "contracts/fixtures/persistence/assistant-usage-migration-chain.v1.json"

HOST = "host-a"
ALICE = "sub-alice"
BOB = "sub-bob"


def at(text: str) -> datetime:
    return datetime.fromisoformat(text).replace(tzinfo=UTC)


def month_start(moment: datetime) -> datetime:
    return moment.replace(day=1, hour=0, minute=0, second=0, microsecond=0)


class Clock:
    def __init__(self, moment: datetime):
        self.moment = moment

    def __call__(self) -> datetime:
        return self.moment


def windows_at(moment: datetime) -> UsageWindows:
    day = moment.replace(hour=0, minute=0, second=0, microsecond=0)
    return UsageWindows(
        user_day_start=day,
        user_period_start=month_start(moment),
        host_period_start=month_start(moment),
    )


def admit_all(_totals: UsageTotals) -> str | None:
    return None


class LedgerTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = ledger_path(Path(self.tmp.name))
        self.clock = Clock(at("2026-12-21T10:00:00"))
        self.ledger = AssistantUsageLedger(self.path, clock=self.clock)

    def reserve(
        self,
        *,
        owner: str = ALICE,
        host: str = HOST,
        held: int = 100,
        runner: str = "runner-a",
        ledger: AssistantUsageLedger | None = None,
        admit=admit_all,
        call_no: int = 1,
    ):
        return (ledger or self.ledger).reserve(
            owner_sub=owner,
            host=host,
            job_id="job-1",
            call_no=call_no,
            model="model-x",
            held_micro=held,
            price_version="v1",
            runner=runner,
            windows=windows_at(self.clock.moment),
            admit=admit,
        )

    def held(self, **options: Any) -> int:
        """The id of an admitted reservation."""
        return present(self.reserve(**options).call_id)

    def row(self, call_id: int) -> sqlite3.Row:
        with closing(connect_read_only(self.path)) as conn:
            return conn.execute("SELECT * FROM usage_calls WHERE id=?", (call_id,)).fetchone()


class SchemaTests(LedgerTestCase):
    def test_the_ledger_lives_in_the_data_folder_under_its_own_name(self) -> None:
        self.assertEqual(self.path.name, "assistant-usage.sqlite3")
        self.assertTrue(self.path.exists())
        self.assertEqual(self.ledger.schema_version(), assistant_usage.SCHEMA_VERSION)

    def test_a_database_with_only_meta_gets_both_tables(self) -> None:
        path = Path(self.tmp.name) / "meta-only" / "assistant-usage.sqlite3"
        path.parent.mkdir()
        with closing(sqlite3.connect(path)) as conn:
            conn.execute("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
            conn.execute("INSERT INTO meta VALUES ('schema_version', '1')")
            conn.commit()

        ledger = AssistantUsageLedger(path)

        with closing(sqlite3.connect(path)) as conn:
            tables = {
                row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
            }
        self.assertLessEqual({"meta", "usage_calls", "usage_periods"}, tables)
        self.assertEqual(ledger.schema_version(), 2)

    def test_opening_again_keeps_rows_and_version(self) -> None:
        call_id = self.held()
        again = AssistantUsageLedger(self.path, clock=self.clock)
        self.assertEqual(again.schema_version(), assistant_usage.SCHEMA_VERSION)
        self.assertEqual(self.row(call_id)["state"], "open")

    def test_a_newer_database_is_refused(self) -> None:
        with closing(sqlite3.connect(self.path)) as conn:
            conn.execute("UPDATE meta SET value='99' WHERE key='schema_version'")
            conn.commit()
        with self.assertRaises(RuntimeError):
            AssistantUsageLedger(self.path)

    def test_the_tables_have_the_columns_of_the_design_and_no_content(self) -> None:
        with closing(connect_read_only(self.path)) as conn:
            calls = [row["name"] for row in conn.execute("PRAGMA table_info(usage_calls)")]
            periods = [row["name"] for row in conn.execute("PRAGMA table_info(usage_periods)")]
            indexes = {
                row["name"]: [
                    column["name"] for column in conn.execute(f"PRAGMA index_info({row['name']})")
                ]
                for row in conn.execute("PRAGMA index_list(usage_calls)")
            }
            period_key = [
                row["name"]
                for row in sorted(
                    conn.execute("PRAGMA table_info(usage_periods)"), key=lambda r: r["pk"]
                )
                if row["pk"]
            ]
        self.assertEqual(
            calls,
            [
                "id",
                "owner_sub",
                "host",
                "job_id",
                "call_no",
                "model",
                "started_at",
                "settled_at",
                "state",
                "held_micro",
                "input_tokens",
                "output_tokens",
                "cache_read_tokens",
                "cache_write_tokens",
                "cost_micro",
                "price_version",
                "outcome",
                "runner",
            ],
        )
        self.assertEqual(
            periods,
            [
                "period_start",
                "owner_sub",
                "host",
                "model",
                "cost_micro",
                "input_tokens",
                "output_tokens",
                "cache_read_tokens",
                "cache_write_tokens",
                "calls",
            ],
        )
        self.assertEqual(period_key, ["period_start", "owner_sub", "host", "model"])
        self.assertIn(["owner_sub", "started_at"], indexes.values())
        self.assertIn(["started_at"], indexes.values())
        for column in calls + periods:
            for word in ("prompt", "answer", "text", "world", "chapter", "title"):
                self.assertNotIn(word, column)

    def test_the_contract_chain_ends_at_the_ledger_schema_version(self) -> None:
        fixture = json.loads(CHAIN.read_text(encoding="utf-8"))
        self.assertEqual(fixture["database"], assistant_usage.FILE_NAME)
        self.assertEqual(fixture["baselineSchemaVersion"], assistant_usage.BASELINE_SCHEMA_VERSION)
        self.assertEqual(fixture["currentSchemaVersion"], assistant_usage.SCHEMA_VERSION)
        self.assertEqual(
            [step["to"] for step in fixture["steps"]],
            [target for target, _step in assistant_usage.MIGRATIONS],
        )
        self.assertEqual(
            [(step["from"], step["to"]) for step in fixture["steps"]],
            list(
                zip(
                    range(assistant_usage.BASELINE_SCHEMA_VERSION, assistant_usage.SCHEMA_VERSION),
                    range(
                        assistant_usage.BASELINE_SCHEMA_VERSION + 1,
                        assistant_usage.SCHEMA_VERSION + 1,
                    ),
                    strict=True,
                )
            ),
        )


class ReserveAndSettleTests(LedgerTestCase):
    def test_an_admitted_call_is_an_open_row_whose_cost_is_its_hold(self) -> None:
        reservation = self.reserve(held=250)
        self.assertIsNone(reservation.refusal)
        row = self.row(present(reservation.call_id))
        self.assertEqual(row["state"], "open")
        self.assertEqual(row["held_micro"], 250)
        self.assertEqual(row["cost_micro"], 250)
        self.assertIsNone(row["outcome"])
        self.assertEqual(row["runner"], "runner-a")
        self.assertEqual(row["started_at"], "2026-12-21T10:00:00.000000Z")

    def test_a_refusal_inserts_no_row_and_is_returned(self) -> None:
        self.reserve(held=400)
        seen: list[UsageTotals] = []

        def refuse(totals: UsageTotals) -> str | None:
            seen.append(totals)
            return "quota_exceeded"

        reservation = self.reserve(held=100, admit=refuse)
        self.assertIsNone(reservation.call_id)
        self.assertEqual(reservation.refusal, "quota_exceeded")
        self.assertEqual(seen, [UsageTotals(400, 400, 400)])
        with closing(connect_read_only(self.path)) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM usage_calls").fetchone()[0], 1)

    def test_totals_split_by_scope_and_window(self) -> None:
        self.clock.moment = at("2026-12-01T08:00:00")
        earlier_day = self.held(held=1_000)
        self.ledger.settle(earlier_day, UsageTokens(input_tokens=10), 700, "ok")
        self.clock.moment = at("2026-11-30T23:59:59")
        self.reserve(held=5_000)  # previous period: counts nowhere
        self.clock.moment = at("2026-12-21T09:00:00")
        self.reserve(held=30)  # Alice, today, open: counts with its hold
        self.reserve(owner=BOB, held=200)  # Bob: only the host's period
        self.reserve(owner=ALICE, host="host-b", held=9)  # another host label
        self.clock.moment = at("2026-12-21T10:00:00")

        totals = self.ledger.totals(ALICE, HOST, windows_at(self.clock.moment))

        self.assertEqual(totals.user_day_micro, 30 + 9)
        self.assertEqual(totals.user_period_micro, 700 + 30 + 9)
        self.assertEqual(totals.host_period_micro, 700 + 30 + 200)

    def test_a_call_without_windows_is_recorded_and_nothing_is_summed(self) -> None:
        with patch.object(self.ledger, "_totals", side_effect=AssertionError("summed")):
            reservation = self.ledger.reserve(
                owner_sub=ALICE,
                host=HOST,
                job_id="job-1",
                call_no=1,
                model="model-x",
                held_micro=0,
                price_version="unmetered",
                runner="runner-a",
                windows=None,
                admit=lambda totals: "refused",
            )
        self.assertIsNone(reservation.refusal)
        self.assertIsNone(reservation.totals)
        self.assertEqual(self.row(present(reservation.call_id))["state"], "open")

    def test_the_totals_of_one_account_read_only_its_own_rows(self) -> None:
        self.clock.moment = at("2026-11-30T23:00:00")
        self.ledger.settle(self.held(held=1), None, 1, "ok")
        self.clock.moment = at("2026-12-20T10:00:00")
        self.ledger.settle(self.held(held=50), None, 20, "ok")
        self.clock.moment = at("2026-12-21T10:00:00")
        self.held(held=300)
        self.held(held=5_000, owner="bob")
        windows = windows_at(self.clock.moment)
        starts = (windows.user_day_start, windows.user_period_start)
        self.assertEqual(self.ledger.user_totals(ALICE, *starts), (300, 320))
        totals = self.ledger.totals(ALICE, HOST, windows)
        self.assertEqual((totals.user_day_micro, totals.user_period_micro), (300, 320))

    def test_settle_records_tokens_cost_and_outcome(self) -> None:
        call_id = self.held(held=900)
        self.clock.moment = at("2026-12-21T10:00:05")
        tokens = UsageTokens(
            input_tokens=11, output_tokens=22, cache_read_tokens=33, cache_write_tokens=44
        )
        self.assertTrue(self.ledger.settle(call_id, tokens, 321, "ok"))
        row = self.row(call_id)
        self.assertEqual(row["state"], "settled")
        self.assertEqual(row["settled_at"], "2026-12-21T10:00:05.000000Z")
        self.assertEqual(
            (
                row["input_tokens"],
                row["output_tokens"],
                row["cache_read_tokens"],
                row["cache_write_tokens"],
            ),
            (11, 22, 33, 44),
        )
        self.assertEqual((row["cost_micro"], row["outcome"]), (321, "ok"))
        self.assertFalse(self.ledger.settle(call_id, tokens, 1, "ok"))
        self.assertEqual(self.row(call_id)["cost_micro"], 321)

    def test_settle_without_usage_keeps_the_token_columns_empty(self) -> None:
        call_id = self.held(held=900)
        self.assertTrue(self.ledger.settle(call_id, None, 900, "timeout"))
        row = self.row(call_id)
        self.assertIsNone(row["input_tokens"])
        self.assertIsNone(row["cache_write_tokens"])
        self.assertEqual((row["cost_micro"], row["outcome"]), (900, "timeout"))

    def test_an_unknown_outcome_is_refused(self) -> None:
        call_id = self.held()
        with self.assertRaises(ValueError):
            self.ledger.settle(call_id, None, 0, "cancelled")

    def test_a_refusal_is_not_an_outcome_of_a_call(self) -> None:
        call_id = self.held()
        with self.assertRaises(ValueError):
            self.ledger.settle(call_id, None, 0, "refused_limit")
        with closing(sqlite3.connect(self.path)) as conn, self.assertRaises(sqlite3.IntegrityError):
            conn.execute("UPDATE usage_calls SET outcome='refused_limit'")

    def test_the_hook_runs_inside_the_transaction_so_a_second_call_sees_the_hold(self) -> None:
        limit = 100
        second: dict[str, Reservation[str]] = {}
        other = AssistantUsageLedger(self.path, clock=self.clock)

        def within_limit(totals: UsageTotals) -> str | None:
            return "quota_exceeded" if totals.user_day_micro + 60 > limit else None

        def run_second() -> None:
            second["result"] = self.reserve(ledger=other, held=60, admit=within_limit, call_no=2)

        thread = threading.Thread(target=run_second)

        def start_second_then_wait() -> None:
            thread.start()
            time.sleep(0.3)  # the second reservation waits on BEGIN IMMEDIATE meanwhile

        self.ledger.before_insert = start_second_then_wait
        first = self.reserve(held=60, admit=within_limit)
        self.ledger.before_insert = None
        thread.join(timeout=15)

        self.assertIsNotNone(first.call_id)
        result = second["result"]
        self.assertIsNone(result.call_id)
        self.assertEqual(result.refusal, "quota_exceeded")


class UnusableLedgerTests(LedgerTestCase):
    def open_reporting(self, path: Path | None = None) -> tuple[AssistantUsageLedger, list[str]]:
        reasons: list[str] = []
        ledger = AssistantUsageLedger(
            path or self.path, clock=self.clock, on_unavailable=reasons.append
        )
        return ledger, reasons

    def assert_refused(self, call: Callable[[], object]) -> None:
        with self.assertRaises(UsageRefused) as caught:
            call()
        self.assertEqual(caught.exception.code, USAGE_UNAVAILABLE)

    def assert_refuses_the_engine(self, ledger: AssistantUsageLedger) -> None:
        windows = windows_at(self.clock.moment)
        starts = (windows.user_day_start, windows.user_period_start)
        self.assert_refused(lambda: self.reserve(ledger=ledger))
        self.assert_refused(lambda: ledger.totals(ALICE, HOST, windows))
        self.assert_refused(lambda: ledger.user_totals(ALICE, *starts))

    def assert_does_nothing(self, ledger: AssistantUsageLedger) -> None:
        self.assertFalse(ledger.settle(1, None, 0, "ok"))
        self.assertEqual(ledger.abandon_runner("runner-a"), 0)
        self.assertEqual(ledger.abandon_open("runner-b"), 0)
        result = ledger.fold(self.clock.moment, 13, self.clock.moment, month_start)
        self.assertEqual((result.folded_calls, result.deleted_totals), (0, 0))

    def test_a_newer_ledger_opens_and_only_refuses(self) -> None:
        self.held()
        with closing(sqlite3.connect(self.path)) as conn:
            conn.execute("UPDATE meta SET value='99' WHERE key='schema_version'")
            conn.commit()

        ledger, reasons = self.open_reporting()

        self.assert_refuses_the_engine(ledger)
        self.assert_does_nothing(ledger)
        self.assertEqual(reasons, ["newer_version"])
        self.assertEqual(ledger.problem, "newer_version")
        with closing(connect_read_only(self.path)) as conn:
            self.assertEqual(conn.execute("SELECT state FROM usage_calls").fetchone()[0], "open")

    def test_a_damaged_file_opens_and_only_refuses(self) -> None:
        path = Path(self.tmp.name) / "damaged.sqlite3"
        path.write_bytes(b"this is not a database " * 100)
        before = path.read_bytes()

        ledger, reasons = self.open_reporting(path)

        self.assert_refuses_the_engine(ledger)
        self.assert_does_nothing(ledger)
        self.assertEqual(reasons, ["unreadable"])
        self.assertEqual(path.read_bytes(), before)

    def test_a_ledger_that_cannot_be_opened_only_refuses(self) -> None:
        path = Path(self.tmp.name) / "a-folder.sqlite3"
        path.mkdir()

        ledger, reasons = self.open_reporting(path)

        self.assert_refuses_the_engine(ledger)
        self.assertEqual(reasons, ["unreadable"])

    def test_damage_after_the_open_is_refused_and_reported_once(self) -> None:
        ledger, reasons = self.open_reporting()
        with closing(sqlite3.connect(self.path)) as conn:
            conn.execute("DROP TABLE usage_calls")
            conn.commit()

        self.assert_refuses_the_engine(ledger)

        self.assertEqual(reasons, ["unreadable"])

    def test_without_a_reporter_a_damaged_file_raises(self) -> None:
        path = Path(self.tmp.name) / "damaged.sqlite3"
        path.write_bytes(b"this is not a database " * 100)
        with self.assertRaises(sqlite3.DatabaseError):
            AssistantUsageLedger(path)


class AbandonTests(LedgerTestCase):
    def test_an_ended_runner_loses_only_its_own_open_calls(self) -> None:
        neighbour = AssistantUsageLedger(self.path, clock=self.clock)
        mine = self.held(runner="runner-a", held=10)
        theirs = self.held(ledger=neighbour, runner="runner-b", held=20)
        ended = self.held(runner="runner-c", held=30)
        settled = self.held(runner="runner-c", held=40)
        self.ledger.settle(settled, None, 0, "error")

        self.assertEqual(self.ledger.abandon_runner("runner-c"), 1)

        self.assertEqual(self.row(mine)["state"], "open")
        self.assertEqual(self.row(theirs)["state"], "open")
        row = self.row(ended)
        self.assertEqual((row["state"], row["cost_micro"]), ("abandoned", 30))
        self.assertIsNotNone(row["settled_at"])
        self.assertEqual(self.row(settled)["state"], "settled")
        self.assertFalse(self.ledger.settle(ended, None, 0, "ok"))
        self.assertEqual(self.ledger.abandon_runner(""), 0)

    def test_a_process_alone_abandons_every_open_call_but_its_own(self) -> None:
        mine = self.held(runner="runner-a", held=10)
        earlier = self.held(runner="runner-old", held=20)
        without = self.held(runner="", held=30)

        self.assertEqual(self.ledger.abandon_open("runner-a"), 2)

        self.assertEqual(self.row(mine)["state"], "open")
        self.assertEqual(self.row(earlier)["state"], "abandoned")
        self.assertEqual(self.row(without)["cost_micro"], 30)


class FoldTests(LedgerTestCase):
    def seed(self, moment: str, cost: int, *, owner: str = ALICE, settle: bool = True) -> int:
        self.clock.moment = at(moment)
        call_id = self.held(owner=owner, held=cost * 2)
        if settle:
            self.ledger.settle(call_id, UsageTokens(input_tokens=cost, output_tokens=1), cost, "ok")
        return call_id

    def periods(self) -> list[tuple]:
        with closing(connect_read_only(self.path)) as conn:
            return [
                tuple(row)
                for row in conn.execute(
                    "SELECT period_start, owner_sub, model, cost_micro, input_tokens, "
                    "output_tokens, calls FROM usage_periods ORDER BY period_start, owner_sub"
                )
            ]

    def test_a_period_change_folds_the_older_period_and_keeps_the_rest(self) -> None:
        self.seed("2026-10-05T10:00:00", 100)
        self.seed("2026-10-20T10:00:00", 50)
        self.seed("2026-10-21T10:00:00", 7, owner=BOB)
        open_old = self.seed("2026-10-22T10:00:00", 9, settle=False)
        previous = self.seed("2026-11-10T10:00:00", 300)
        running = self.seed("2026-12-03T10:00:00", 4_000)
        now = at("2026-12-21T10:00:00")
        self.clock.moment = now
        before = self.ledger.totals(ALICE, HOST, windows_at(now))
        previous_window = UsageWindows(
            user_day_start=at("2026-11-10T00:00:00"),
            user_period_start=at("2026-11-01T00:00:00"),
            host_period_start=at("2026-11-01T00:00:00"),
        )

        result = self.ledger.fold(at("2026-11-01T00:00:00"), 13, now, month_start)

        self.assertEqual(result.folded_calls, 3)
        self.assertEqual(
            self.periods(),
            [
                ("2026-10-01T00:00:00.000000Z", ALICE, "model-x", 150, 150, 2, 2),
                ("2026-10-01T00:00:00.000000Z", BOB, "model-x", 7, 7, 1, 1),
            ],
        )
        self.assertEqual(self.ledger.totals(ALICE, HOST, windows_at(now)), before)
        self.assertEqual(
            self.ledger.totals(ALICE, HOST, previous_window).user_period_micro, 300 + 4_000
        )
        self.assertEqual(self.row(previous)["state"], "settled")
        self.assertEqual(self.row(running)["state"], "settled")
        self.assertEqual(self.row(open_old)["state"], "open")

        # Folding again changes nothing; a late row of a folded period adds to its total.
        self.assertEqual(
            self.ledger.fold(at("2026-11-01T00:00:00"), 13, now, month_start).folded_calls, 0
        )
        self.ledger.settle(open_old, None, 18, "timeout")
        self.ledger.fold(at("2026-11-01T00:00:00"), 13, now, month_start)
        self.assertEqual(
            self.periods()[0], ("2026-10-01T00:00:00.000000Z", ALICE, "model-x", 168, 150, 2, 3)
        )

    def test_each_batch_of_a_fold_is_committed_on_its_own(self) -> None:
        for day in range(1, 6):
            self.seed(f"2026-10-0{day}T10:00:00", day)
        now = at("2026-12-21T10:00:00")
        seen: list[datetime] = []

        def fails_in_the_second_batch(moment: datetime) -> datetime:
            seen.append(moment)
            if len(seen) == 3:
                raise OSError("interrupted")
            return month_start(moment)

        def detail_rows() -> int:
            with closing(connect_read_only(self.path)) as conn:
                return conn.execute("SELECT COUNT(*) FROM usage_calls").fetchone()[0]

        with patch.object(assistant_usage, "FOLD_BATCH_ROWS", 2):
            with self.assertRaises(OSError):
                self.ledger.fold(at("2026-11-01T00:00:00"), 13, now, fails_in_the_second_batch)
            # The first batch stays folded, the second one is untouched.
            self.assertEqual(detail_rows(), 3)
            self.assertEqual([(row[3], row[6]) for row in self.periods()], [(3, 2)])

            result = self.ledger.fold(at("2026-11-01T00:00:00"), 13, now, month_start)

        self.assertEqual(result.folded_calls, 3)
        self.assertEqual(detail_rows(), 0)
        self.assertEqual([(row[3], row[6]) for row in self.periods()], [(15, 5)])

    def test_a_keep_longer_than_the_calendar_keeps_every_total(self) -> None:
        self.seed("2025-10-15T10:00:00", 1)
        now = at("2026-12-21T10:00:00")

        result = self.ledger.fold(at("2026-11-01T00:00:00"), 999_999, now, month_start)

        self.assertEqual((result.folded_calls, result.deleted_totals), (1, 0))

    def test_totals_older_than_thirteen_months_are_deleted(self) -> None:
        self.seed("2025-10-15T10:00:00", 1)  # period 2025-10: 14 months before 2026-12
        self.seed("2025-11-15T10:00:00", 2)  # period 2025-11: exactly 13 months before
        self.seed("2026-01-15T10:00:00", 3)
        now = at("2026-12-21T10:00:00")

        result = self.ledger.fold(at("2026-11-01T00:00:00"), 13, now, month_start)

        self.assertEqual(result.folded_calls, 3)
        self.assertEqual(result.deleted_totals, 1)
        self.assertEqual(
            [row[0] for row in self.periods()],
            ["2025-11-01T00:00:00.000000Z", "2026-01-01T00:00:00.000000Z"],
        )
        later = self.ledger.fold(
            at("2026-11-01T00:00:00"), 13, now + timedelta(days=31), month_start
        )
        self.assertEqual(later.deleted_totals, 1)


class ReadOnlyTests(LedgerTestCase):
    def test_the_report_connection_reads_and_cannot_write(self) -> None:
        self.reserve(held=5)
        with closing(connect_read_only(self.path)) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM usage_calls").fetchone()[0], 1)
            with self.assertRaises(sqlite3.OperationalError):
                conn.execute("DELETE FROM usage_calls")


if __name__ == "__main__":
    unittest.main()
