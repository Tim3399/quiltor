from __future__ import annotations

import copy
import io
import json
import os
import tempfile
import unittest
from contextlib import closing
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from unittest import mock

import _isolation  # noqa: F401
from test_usage_limits import VALID

from quiltor.infrastructure.inference import usage_limits_file
from quiltor.infrastructure.inference.usage_limits_file import (
    ACTIVE,
    LIMITS_FILE_VARIABLE,
    UNAVAILABLE,
    UNMETERED,
    UsageLimitsSource,
)
from quiltor.infrastructure.observability import StdlibStructuredLogger
from quiltor.infrastructure.persistence.assistant_usage import (
    AssistantUsageLedger,
    UsageWindows,
    connect_read_only,
    ledger_path,
)
from quiltor.modules.assistant.usage_limits import AccountLimits
from quiltor.modules.assistant.usage_meter import UsageMeter
from quiltor.modules.assistant.usage_policy import LimitsPolicy
from tests.python.narrowing import present


class RecordingLogger:
    def __init__(self) -> None:
        self.events: list[tuple[str, str, dict[str, Any]]] = []

    def event(self, level: str, name: str, **fields: Any) -> None:
        self.events.append((level, name, fields))

    def names(self) -> list[str]:
        return [name for _level, name, _fields in self.events]


def unreadable() -> Any:
    """Every open of a file is refused, as after a too tight umask; its stat still works."""
    return mock.patch.object(Path, "open", side_effect=PermissionError(13, "Permission denied"))


class SourceTestCase(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "limits.json"
        self.logger = RecordingLogger()
        self.tick = 1_700_000_000_000_000_000

    def write(self, document: Any) -> None:
        """Write the file with a modification time that surely differs from the last one."""
        raw = document if isinstance(document, str) else json.dumps(document)
        self.path.write_text(raw, encoding="utf-8")
        self.tick += 1_000_000_000
        os.utime(self.path, ns=(self.tick, self.tick))

    def with_day_limit(self, day_micro: int) -> dict[str, Any]:
        document = copy.deepcopy(VALID)
        document["userDefaults"]["dayMicro"] = day_micro
        return document


class StartStateTests(SourceTestCase):
    def test_without_the_variable_the_host_is_unmetered_with_one_warning(self) -> None:
        source = UsageLimitsSource.from_environment({}, self.logger)
        state = source.current()
        self.assertEqual(state.status, UNMETERED)
        self.assertIsNone(state.limits)
        self.assertEqual(
            (state.anchor_day, state.detail_periods, state.keep_totals_months), (1, 2, 13)
        )
        self.assertIsNone(state.price_for("local"))
        self.assertIsNone(state.limits_for("sub-a"))
        self.assertIsNone(state.host_limits())
        source.current()
        self.assertEqual(
            self.logger.events,
            [("warning", "assistant.limits_unset", {"variable": LIMITS_FILE_VARIABLE})],
        )

    def test_an_empty_variable_counts_as_unset(self) -> None:
        source = UsageLimitsSource.from_environment({LIMITS_FILE_VARIABLE: "  "}, self.logger)
        self.assertEqual(source.current().status, UNMETERED)

    def test_a_missing_file_at_start_is_unavailable_with_one_error_naming_the_path(self) -> None:
        source = UsageLimitsSource.from_environment(
            {LIMITS_FILE_VARIABLE: str(self.path)}, self.logger
        )
        state = source.current()
        source.current()
        self.assertEqual(state.status, UNAVAILABLE)
        self.assertIsNone(state.price_for("local"))
        self.assertEqual(len(self.logger.events), 1)
        level, name, fields = self.logger.events[0]
        self.assertEqual((level, name), ("error", "assistant.limits_unavailable"))
        self.assertEqual(fields["file"], str(self.path))
        self.assertEqual(fields["reason"], "missing")

    def test_an_invalid_file_at_start_is_unavailable(self) -> None:
        self.write(self.with_day_limit(-1))
        source = UsageLimitsSource(self.path, self.logger)
        self.assertEqual(source.current().status, UNAVAILABLE)
        _level, name, fields = self.logger.events[0]
        self.assertEqual(name, "assistant.limits_unavailable")
        self.assertEqual((fields["reason"], fields["field"]), ("invalid", "/userDefaults/dayMicro"))

    def test_a_valid_file_is_active(self) -> None:
        self.write(VALID)
        state = UsageLimitsSource(self.path, self.logger).current()
        self.assertEqual(state.status, ACTIVE)
        self.assertEqual((state.host, state.anchor_day), ("host-a", 4))
        self.assertIsNotNone(state.price_for("local"))
        self.assertEqual(self.logger.names(), ["assistant.limits_loaded"])


class ReloadTests(SourceTestCase):
    def test_a_changed_limit_applies_at_the_next_check(self) -> None:
        self.write(VALID)
        source = UsageLimitsSource(self.path, self.logger)
        self.assertEqual(
            source.current().limits_for("sub-a"), AccountLimits(False, 500000, 5000000, 50000)
        )

        self.write(self.with_day_limit(123))

        self.assertEqual(
            source.current().limits_for("sub-a"), AccountLimits(False, 123, 5000000, 50000)
        )

    def test_an_unchanged_file_is_not_read_again(self) -> None:
        self.write(VALID)
        source = UsageLimitsSource(self.path, self.logger)
        first = source.current()
        # Same size and time, other content: the file did not change for the source.
        changed = json.dumps(self.with_day_limit(500001))
        self.assertEqual(len(changed), len(json.dumps(VALID)))
        self.path.write_text(changed, encoding="utf-8")
        os.utime(self.path, ns=(self.tick, self.tick))
        self.assertIs(source.current(), first)

    def test_an_invalid_change_keeps_the_previous_limits_and_logs_once(self) -> None:
        self.write(VALID)
        source = UsageLimitsSource(self.path, self.logger)
        before = source.current()

        self.write(self.with_day_limit(-1))
        for _ in range(3):
            self.assertIs(source.current(), before)

        errors = [event for event in self.logger.events if event[0] == "error"]
        self.assertEqual(len(errors), 1)
        self.assertEqual(errors[0][1], "assistant.limits_invalid")
        self.assertEqual(errors[0][2]["field"], "/userDefaults/dayMicro")

        self.write("{ not json")
        source.current()
        self.path.unlink()
        source.current()
        source.current()
        reasons = [
            fields["reason"] for level, _name, fields in self.logger.events if level == "error"
        ]
        self.assertEqual(reasons, ["invalid", "invalid", "missing"])
        self.assertEqual(source.current().limits_for("sub-a"), before.limits_for("sub-a"))

        self.write(self.with_day_limit(7))
        self.assertEqual(present(source.current().limits_for("sub-a")).day_micro, 7)

    def test_a_file_that_appears_later_makes_an_unavailable_host_active(self) -> None:
        source = UsageLimitsSource(self.path, self.logger)
        self.assertEqual(source.current().status, UNAVAILABLE)
        self.write(VALID)
        self.assertEqual(source.current().status, ACTIVE)
        self.assertEqual(
            self.logger.names(), ["assistant.limits_unavailable", "assistant.limits_loaded"]
        )

    def test_a_file_above_the_size_limit_is_refused_unread(self) -> None:
        self.write(" " * (1024 * 1024) + json.dumps(VALID))
        source = UsageLimitsSource(self.path, self.logger)
        self.assertEqual(source.current().status, UNAVAILABLE)
        self.assertEqual(self.logger.events[0][2]["reason"], "too_large")

    def test_a_failed_read_is_tried_again_although_the_file_did_not_change(self) -> None:
        """chmod changes neither time nor size (F-584s1-3)."""
        self.write(VALID)
        with unreadable():
            source = UsageLimitsSource(self.path, self.logger)
            for _ in range(3):
                self.assertEqual(source.current().status, UNAVAILABLE)
        self.assertEqual(self.logger.names(), ["assistant.limits_unavailable"])
        self.assertEqual(self.logger.events[0][2]["reason"], "unreadable")

        self.assertEqual(source.current().status, ACTIVE)
        source.current()
        self.assertEqual(
            self.logger.names(), ["assistant.limits_unavailable", "assistant.limits_loaded"]
        )

    def test_a_change_first_read_in_vain_applies_once_it_can_be_read(self) -> None:
        self.write(VALID)
        source = UsageLimitsSource(self.path, self.logger)
        document = self.with_day_limit(7)
        document["accounts"]["sub-a"] = {"blocked": True}
        self.write(document)
        with unreadable():
            for _ in range(3):
                self.assertFalse(present(source.current().limits_for("sub-a")).blocked)
        self.assertTrue(present(source.current().limits_for("sub-a")).blocked)
        self.assertEqual(
            self.logger.names(),
            ["assistant.limits_loaded", "assistant.limits_invalid", "assistant.limits_loaded"],
        )

    @unittest.skipIf(
        os.name == "nt" or getattr(os, "geteuid", lambda: 1)() == 0,
        "file modes do not keep this user out",
    )
    def test_chmod_alone_makes_the_file_apply(self) -> None:
        self.write(VALID)
        self.path.chmod(0)
        source = UsageLimitsSource(self.path, self.logger)
        self.assertEqual(source.current().status, UNAVAILABLE)
        self.path.chmod(0o600)
        self.assertEqual(source.current().status, ACTIVE)

    def test_refused_content_is_not_read_again_until_it_changes(self) -> None:
        self.write("{ not json")
        source = UsageLimitsSource(self.path, self.logger)
        with mock.patch.object(usage_limits_file, "load_usage_limits") as load:
            source.current()
        load.assert_not_called()


class RepeatedKeyTests(SourceTestCase):
    """A repeated key makes the file invalid, in each of the three states (F-584s1-2)."""

    def repeated(self) -> str:
        source = json.dumps(VALID)
        return source.replace('"accounts": {', '"accounts": {"sub-blocked": {"dayMicro": 9}, ')

    def test_at_start_the_server_engine_is_unavailable(self) -> None:
        self.write(self.repeated())
        self.assertEqual(UsageLimitsSource(self.path, self.logger).current().status, UNAVAILABLE)
        self.assertEqual(self.logger.events[0][2]["field"], "/accounts/sub-blocked")

    def test_after_a_valid_read_the_block_stays(self) -> None:
        self.write(VALID)
        source = UsageLimitsSource(self.path, self.logger)
        self.write(self.repeated().replace("500000", "400000"))
        state = source.current()
        self.assertEqual(state.status, ACTIVE)
        self.assertTrue(present(state.limits_for("sub-blocked")).blocked)
        self.assertEqual(present(state.limits_for("sub-a")).day_micro, 500000)
        self.assertEqual(
            self.logger.names(), ["assistant.limits_loaded", "assistant.limits_invalid"]
        )

    def test_without_the_variable_no_file_is_read(self) -> None:
        self.write(self.repeated())
        self.assertEqual(
            UsageLimitsSource.from_environment({}, self.logger).current().status, UNMETERED
        )


class RetentionTests(SourceTestCase):
    def test_the_fold_keeps_what_the_file_says(self) -> None:
        """Three periods of detail rows and one month of totals (F-584s3-10)."""
        document = copy.deepcopy(VALID)
        document["retention"] = {"detailPeriods": 3, "keepTotalsMonths": 1}
        self.write(document)
        source = UsageLimitsSource(self.path, self.logger)
        now = [datetime(2026, 12, 21, tzinfo=UTC)]
        path = ledger_path(self.path.parent)
        ledger = AssistantUsageLedger(path, clock=lambda: now[0])
        for month in (8, 9, 10, 11, 12):
            now[0] = datetime(2026, month, 10, tzinfo=UTC)
            call = ledger.reserve(
                owner_sub="sub-a",
                host="host-a",
                job_id=f"month-{month}",
                call_no=1,
                model="local",
                held_micro=1,
                price_version="1",
                runner="r",
                windows=UsageWindows(now[0], now[0], now[0]),
                admit=lambda _totals: None,
            )
            ledger.settle(present(call.call_id), None, 1, "ok")
        now[0] = datetime(2026, 12, 21, tzinfo=UTC)
        meter = UsageMeter(
            ledger=ledger,
            limits=source,
            policy=LimitsPolicy(source, UsageWindows, clock=lambda: now[0]),
            model="local",
            clock=lambda: now[0],
        )

        self.assertTrue(meter.fold_due())

        with closing(connect_read_only(path)) as conn:
            kept = [row["job_id"] for row in conn.execute("SELECT job_id FROM usage_calls")]
            totals = conn.execute("SELECT COUNT(*) FROM usage_periods").fetchone()[0]
        self.assertEqual(kept, ["month-10", "month-11", "month-12"])
        self.assertEqual(totals, 0)


class LogLineTests(SourceTestCase):
    def test_the_log_line_names_the_path_and_never_a_value_of_the_file(self) -> None:
        canary = "Kanarienvogel7q2x"
        document = copy.deepcopy(VALID)
        document["host"] = canary
        document["userDefaults"]["dayMicro"] = -1
        self.write(document)
        stream = io.StringIO()
        logger = StdlibStructuredLogger(name="quiltor.test.limits", stream=stream)

        UsageLimitsSource(self.path, logger)

        line = json.loads(stream.getvalue().strip())
        self.assertEqual(line["event"], "assistant.limits_unavailable")
        self.assertEqual(line["level"], "error")
        self.assertEqual(line["file"], str(self.path))
        self.assertEqual(line["reason"], "invalid")
        self.assertEqual(line["failed"], 1)
        self.assertNotIn(canary, stream.getvalue())


if __name__ == "__main__":
    unittest.main()
