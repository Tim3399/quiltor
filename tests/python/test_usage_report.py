"""The operator report of the usage ledger (T-584, D-584-g)."""

from __future__ import annotations

import importlib.util
import io
import json
import os
import sqlite3
import tempfile
import unittest
from contextlib import closing
from datetime import UTC, datetime
from pathlib import Path
from unittest import mock

import _isolation

from quiltor.hosts.cli import usage_report as cli
from quiltor.infrastructure.inference.usage_limits_file import MAX_FILE_BYTES
from quiltor.infrastructure.persistence import assistant_usage_report as report
from quiltor.infrastructure.persistence.assistant_usage import (
    AssistantUsageLedger,
    UsageWindows,
    ledger_path,
)
from quiltor.infrastructure.persistence.sqlite.config import SQLitePaths
from quiltor.modules.assistant.usage_cost import UsageTokens
from quiltor.modules.assistant.usage_limits import UsageLimits, parse_usage_limits
from tests.python.narrowing import present

TYPER_AVAILABLE = importlib.util.find_spec("typer") is not None

NOW = datetime(2026, 12, 21, 10, 0, tzinfo=UTC)
HOST = "host-a"

LIMITS = {
    "version": 1,
    "host": HOST,
    "periodAnchorDay": 4,
    "userDefaults": {"dayMicro": 500000, "monthMicro": 5000000, "overrunAllowanceMicro": 50000},
    "hostLimits": {"admissionMicro": 170000000, "hardMicro": 180000000},
    "accounts": {"sub-dora": {"blocked": True}},
    "prices": {},
}

# The seeded period (anchor day 4: 2026-12-04 to 2027-01-04). Costs in micro-dollars.
EXPECTED = """\
Usage report of {ledger}
Now: 2026-12-21T10:00:00Z   Host: host-a
Period: 2026-12-04 to 2027-01-04 (00:00 UTC, anchor day 4). Open calls count with their hold.

Today (2026-12-21 UTC): $3.25 in 2 calls

Top users of the period by cost:
  account    calls   cost
  sub-alice      1  $3.00
  sub-erin       1  $2.50
  sub-bob        2  $1.25
  sub-dora       1  $0.00

Period per model:
  model  calls  input  output  cache read  cache write   cost
  local      2    100      50          10            5  $5.50
  haiku      3    200      80           0            0  $1.25

Month limit per account (* = above 50 %):
     account     used  limit    share
  *  sub-alice  $3.00  $5.00   60.0 %
     sub-erin   $2.50  $5.00   50.0 %
     sub-bob    $1.25  $5.00   25.0 %
     sub-dora   $0.00  $5.00  blocked
"""


class Clock:
    def __init__(self, moment: datetime):
        self.moment = moment

    def __call__(self) -> datetime:
        return self.moment


def _windows(moment: datetime) -> UsageWindows:
    return UsageWindows(moment, moment, moment)


def _limits() -> UsageLimits:
    parsed = parse_usage_limits(json.dumps(LIMITS))
    assert isinstance(parsed, UsageLimits), parsed
    return parsed


def seed(path: Path) -> AssistantUsageLedger:
    """Calls through the ledger API: settled, open, before the period, and at cost 0."""
    clock = Clock(NOW)
    ledger = AssistantUsageLedger(path, clock=clock)

    def call(
        owner: str,
        model: str,
        when: datetime,
        cost: int,
        tokens: UsageTokens | None = None,
        *,
        settle: bool = True,
    ) -> None:
        clock.moment = when
        reservation = ledger.reserve(
            owner_sub=owner,
            host=HOST,
            job_id=f"job-{owner}-{when.isoformat()}",
            call_no=1,
            model=model,
            held_micro=cost,
            price_version="test-1",
            runner="runner-1",
            windows=_windows(when),
            admit=lambda _totals: None,
        )
        assert reservation.call_id is not None
        if settle:
            ledger.settle(reservation.call_id, tokens, cost, "ok")

    call(
        "sub-alice",
        "local",
        datetime(2026, 12, 21, 8, 0, tzinfo=UTC),
        3_000_000,
        UsageTokens(input_tokens=100, output_tokens=50, cache_read_tokens=10, cache_write_tokens=5),
    )
    call("sub-erin", "local", datetime(2026, 12, 4, 0, 0, tzinfo=UTC), 2_500_000)
    call(
        "sub-bob",
        "haiku",
        datetime(2026, 12, 10, 12, 0, tzinfo=UTC),
        1_000_000,
        UsageTokens(input_tokens=200, output_tokens=80),
    )
    # Still running: counts today with its hold.
    call("sub-bob", "haiku", datetime(2026, 12, 21, 9, 0, tzinfo=UTC), 250_000, settle=False)
    # Blocked account, a call at cost 0 before the block.
    call("sub-dora", "haiku", datetime(2026, 12, 5, 0, 0, tzinfo=UTC), 0)
    # The previous period: not in the report.
    call("sub-carol", "local", datetime(2026, 12, 3, 23, 59, tzinfo=UTC), 9_000_000)
    return ledger


class UsageReportTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.data = Path(self._tmp.name) / "data"
        self.ledger = ledger_path(self.data)
        self.limits_file = Path(self._tmp.name) / "limits.json"
        self.limits_file.write_text(json.dumps(LIMITS), encoding="utf-8")

    def run_cli(self, *argv: str, environ: dict[str, str] | None = None) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.dict(os.environ, environ or {}):
            code = cli.run(["--data", str(self.data), *argv], now=lambda: NOW, out=out, err=err)
        return code, out.getvalue(), err.getvalue()

    def test_the_report_of_a_seeded_ledger(self) -> None:
        seed(self.ledger)
        code, out, err = self.run_cli("--limits", str(self.limits_file))
        self.assertEqual((0, ""), (code, err))
        self.assertEqual(EXPECTED.format(ledger=self.ledger), out)

    def test_the_limits_file_comes_from_the_variable(self) -> None:
        seed(self.ledger)
        code, out, _err = self.run_cli(
            environ={"QUILTOR_ASSISTANT_LIMITS_FILE": str(self.limits_file)}
        )
        self.assertEqual(0, code)
        self.assertEqual(EXPECTED.format(ledger=self.ledger), out)

    def test_top_limits_the_user_list(self) -> None:
        seed(self.ledger)
        code, out, _err = self.run_cli("--limits", str(self.limits_file), "--top", "1")
        self.assertEqual(0, code)
        self.assertIn("  sub-alice      1  $3.00\n\nPeriod per model:", out)

    def test_an_account_above_half_of_its_month_is_marked_and_one_at_or_below_not(self) -> None:
        seed(self.ledger)
        shares = {
            share.owner_sub: share
            for share in present(report.build_report(self.ledger, _limits(), NOW).shares)
        }
        self.assertTrue(shares["sub-alice"].marked)  # 60 %
        self.assertFalse(shares["sub-erin"].marked)  # exactly 50 %
        self.assertFalse(shares["sub-bob"].marked)  # 25 %
        self.assertNotIn("sub-carol", shares)  # previous period
        # A month limit of 0: marked as soon as anything was spent.
        self.assertTrue(report.AccountShare("sub-x", 1, 0, blocked=False).marked)
        self.assertFalse(report.AccountShare("sub-x", 0, 0, blocked=False).marked)

    def test_it_answers_while_a_write_transaction_is_open(self) -> None:
        seed(self.ledger)
        with closing(sqlite3.connect(self.ledger, timeout=0.1)) as writer:
            writer.execute("BEGIN IMMEDIATE")
            writer.execute(
                "INSERT INTO usage_calls(owner_sub, host, job_id, call_no, model, started_at,"
                " state, held_micro, cost_micro, price_version) VALUES"
                " ('sub-zoe', ?, 'j', 1, 'local', '2026-12-21T09:30:00.000000Z', 'open',"
                " 7000000, 7000000, 'test-1')",
                (HOST,),
            )
            code, out, err = self.run_cli("--limits", str(self.limits_file))
            writer.rollback()
        self.assertEqual((0, ""), (code, err))
        self.assertEqual(EXPECTED.format(ledger=self.ledger), out)  # the open write is not seen

    def test_the_ledger_is_opened_read_only(self) -> None:
        seed(self.ledger)
        writes: list[str] = []

        opener = report.connect_read_only

        def spy(path: Path) -> sqlite3.Connection:
            conn = opener(path)
            try:
                conn.execute("CREATE TABLE probe(a)")
                writes.append("allowed")
            except sqlite3.OperationalError as exc:
                writes.append(str(exc))
            return conn

        with mock.patch.object(report, "connect_read_only", spy):
            report.build_report(self.ledger, None, NOW)
        self.assertEqual(["attempt to write a readonly database"], writes)

    def test_without_a_ledger_it_says_so_and_exits_1(self) -> None:
        code, out, err = self.run_cli("--limits", str(self.limits_file))
        self.assertEqual((cli.NO_LEDGER, ""), (code, out))
        self.assertEqual(
            f"No usage ledger at {self.ledger}: no server-engine call has been recorded there.\n",
            err,
        )
        self.assertFalse(self.ledger.exists())

    def test_without_a_limits_file_it_reports_with_anchor_day_1(self) -> None:
        seed(self.ledger)
        code, out, err = self.run_cli()
        self.assertEqual((0, ""), (code, err))
        self.assertIn("Period: 2026-12-01 to 2027-01-01 (00:00 UTC, anchor day 1).", out)
        self.assertIn("Month limit per account (* = above 50 %):\n  no limits file,", out)
        self.assertNotIn("Host:", out)

    def test_a_named_limits_file_that_is_missing_exits_2(self) -> None:
        seed(self.ledger)
        missing = Path(self._tmp.name) / "nope.json"
        code, out, err = self.run_cli("--limits", str(missing))
        self.assertEqual((cli.BAD_LIMITS, ""), (code, out))
        self.assertEqual(f"Limits file {missing} is missing.\n", err)

    def test_an_invalid_limits_file_exits_2_with_the_first_error(self) -> None:
        seed(self.ledger)
        self.limits_file.write_text('{"version": 1}', encoding="utf-8")
        code, out, err = self.run_cli("--limits", str(self.limits_file))
        self.assertEqual((cli.BAD_LIMITS, ""), (code, out))
        self.assertTrue(err.startswith(f"Limits file {self.limits_file} is not valid: /"), err)

    def test_a_file_the_server_refuses_exits_2_with_one_line(self) -> None:
        """Not UTF-8 gave a traceback, and too large a report (F-584s4-1)."""
        seed(self.ledger)
        source = json.dumps(LIMITS)
        for data, reason in (
            (
                source.replace(HOST, "b\u00fcro").encode("latin-1"),
                "cannot be read: it is not UTF-8",
            ),
            (b" " * MAX_FILE_BYTES + source.encode(), f"is larger than {MAX_FILE_BYTES} bytes."),
            (
                source.replace('"version"', '"version": 1, "version"').encode(),
                "is not valid: /version",
            ),
        ):
            with self.subTest(reason=reason):
                self.limits_file.write_bytes(data)
                code, out, err = self.run_cli("--limits", str(self.limits_file))
                self.assertEqual((cli.BAD_LIMITS, ""), (code, out))
                self.assertTrue(err.startswith(f"Limits file {self.limits_file} {reason}"), err)
                self.assertEqual(1, err.count("\n"))

    def test_without_data_it_reads_the_ledger_of_the_server(self) -> None:
        seed(self.ledger)
        for environ in (
            {"QUILTOR_DATA_DIR": str(self.data)},
            {"QUILTOR_HOME": str(self.data.parent)},
        ):
            with self.subTest(environ=environ), mock.patch.dict(os.environ, environ):
                out = io.StringIO()
                self.assertEqual(0, cli.run([], now=lambda: NOW, out=out))
                self.assertEqual(
                    ledger_path(SQLitePaths.from_environment().data), self.ledger.resolve()
                )
        with mock.patch.dict(os.environ):
            for name in ("QUILTOR_DATA_DIR", "QUILTOR_HOME"):
                os.environ.pop(name, None)
            self.assertEqual(cli._data_dir(None), SQLitePaths.from_environment().data)

    def test_cost_under_another_host_label_is_named(self) -> None:
        """The host limits count only the rows of the current label (F-584s1-4)."""
        seed(self.ledger)
        self.limits_file.write_text(json.dumps({**LIMITS, "host": "host-new"}), encoding="utf-8")
        code, out, _err = self.run_cli("--limits", str(self.limits_file))
        self.assertEqual(0, code)
        self.assertIn(
            "Warning: $6.75 of this period is recorded under the host label 'host-a' and does "
            "not count towards the limits of host 'host-new'.\n",
            out,
        )

    def test_the_test_run_does_not_see_a_limits_file_of_the_machine(self) -> None:
        isolated = _isolation.isolated({cli.LIMITS_FILE_VARIABLE: "/x.json"}, self.data)
        self.assertNotIn(cli.LIMITS_FILE_VARIABLE, isolated)

    def test_an_empty_ledger_reports_no_calls(self) -> None:
        AssistantUsageLedger(self.ledger)
        code, out, _err = self.run_cli("--limits", str(self.limits_file))
        self.assertEqual(0, code)
        self.assertIn("Today (2026-12-21 UTC): $0.00 in 0 calls", out)
        self.assertEqual(3, out.count("  no calls in this period"))

    def test_dollars_round_half_up_to_the_cent(self) -> None:
        self.assertEqual("$0.01", report.dollars(5_000))
        self.assertEqual("$0.00", report.dollars(4_999))
        self.assertEqual("$180.00", report.dollars(180_000_000))

    @unittest.skipUnless(TYPER_AVAILABLE, "The packaged CLI dependency typer is not installed")
    def test_the_quiltor_command_runs_the_report(self) -> None:
        from typer.testing import CliRunner

        from quiltor.hosts.cli.main import app

        seed(self.ledger)
        result = CliRunner().invoke(
            app,
            ["usage", "report", "--data", str(self.data), "--limits", str(self.limits_file)],
        )
        self.assertEqual(0, result.exit_code, result.output)
        self.assertIn("Top users of the period by cost:", result.output)
        empty = Path(self._tmp.name) / "empty"
        result = CliRunner().invoke(app, ["usage", "report", "--data", str(empty)])
        self.assertEqual(cli.NO_LEDGER, result.exit_code)


if __name__ == "__main__":
    unittest.main()
