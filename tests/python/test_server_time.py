"""Moments the API hands out carry the server's offset (F-R2-2).

Stored timestamps stay local and naive. The browser reads a string without an offset as its
own local time, so a server in UTC showed every version an hour early in Berlin. The server
zone is pinned through the one hook that reads it, so these tests mean the same on every
platform: Windows has no time.tzset to move the process into UTC.
"""

import os
import sqlite3
import tempfile
import unittest
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.application import server_time
from quiltor.application.server_time import wire_time, wire_timestamp
from quiltor.infrastructure.backup import SnapshotStore
from quiltor.infrastructure.persistence.sqlite.restore import list_backups

# 11:04 in a server that runs in UTC; 12:04 in Berlin on that day (CET, +01:00).
STORED = datetime(2026, 11, 10, 11, 4)
INSTANT = datetime(2026, 11, 10, 11, 4, tzinfo=UTC)


def _server_in_utc():
    return patch.object(
        server_time,
        "_in_server_zone",
        lambda moment: moment.astimezone(UTC) if moment.tzinfo else moment.replace(tzinfo=UTC),
    )


class WireTimeTest(unittest.TestCase):
    def test_a_naive_value_is_server_time_with_its_offset(self):
        with _server_in_utc():
            self.assertEqual(wire_time("2026-11-10T11:04:00"), "2026-11-10T11:04:00+00:00")

    def test_without_a_pinned_zone_the_offset_is_the_servers_own(self):
        answer = datetime.fromisoformat(wire_time("2026-11-10T11:04:00"))
        self.assertIsNotNone(answer.tzinfo)
        self.assertEqual(answer, STORED.astimezone())

    def test_a_value_that_has_an_offset_is_handed_out_as_stored(self):
        for stored in ("2026-11-10T12:04:00+01:00", "2026-11-10T11:04:00Z"):
            with _server_in_utc():
                self.assertEqual(wire_time(stored), stored)

    def test_what_is_not_a_moment_passes_untouched(self):
        self.assertEqual(wire_time(""), "")
        self.assertEqual(wire_time("gestern"), "gestern")

    def test_a_file_time_carries_the_offset(self):
        with _server_in_utc():
            self.assertEqual(
                datetime.fromisoformat(wire_timestamp(INSTANT.timestamp())).utcoffset(),
                timedelta(0),
            )
        self.assertIsNotNone(datetime.fromisoformat(wire_timestamp(0)).tzinfo)


class HistoryInUtcTest(unittest.TestCase):
    """The history answer of a server in UTC names the instant it kept, with its offset."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name).resolve()

    def tearDown(self):
        self.temp.cleanup()

    def _context(self, store: SnapshotStore):
        database = self.root / "w.sqlite3"
        manuscripts = self.root / "manuscripts" / "w"
        profiles = self.root / "profiles" / "w"
        manuscripts.mkdir(parents=True)
        profiles.mkdir(parents=True)
        with sqlite3.connect(database) as db:
            db.execute("CREATE TABLE chapters(id TEXT PRIMARY KEY, position, title, body)")
            db.execute("INSERT INTO chapters VALUES('c1', 1, 'Kapitel', 'Eins.')")
        db.close()
        return store.context("w", "", database, manuscripts, profiles)

    def test_history_and_chapter_timeline_dates_carry_the_offset(self):
        store = SnapshotStore(self.root / "history", now=lambda: STORED)
        ctx = self._context(store)
        store.commit(ctx, "", push=False)

        # The index keeps the released naive format, so old and new entries read alike.
        self.assertEqual(store.entries(ctx)[-1]["created"], "2026-11-10T11:04:00")
        with _server_in_utc():
            (entry,) = store.history(ctx)
            (timeline,) = store.chapter_timeline(ctx, "c1")["entries"]

        for date in (entry["date"], timeline["date"]):
            self.assertEqual(date, "2026-11-10T11:04:00+00:00")
            self.assertEqual(datetime.fromisoformat(date), INSTANT)
        berlin = datetime.fromisoformat(entry["date"]).astimezone(timezone(timedelta(hours=1)))
        self.assertEqual(f"{berlin:%H:%M}", "12:04")

    def test_local_backups_list_their_time_with_the_offset(self):
        backups = self.root / "backups"
        backups.mkdir()
        copy = backups / "backup-1.sqlite3"
        copy.write_bytes(b"")
        os.utime(copy, (INSTANT.timestamp(), INSTANT.timestamp()))

        with _server_in_utc():
            (listed,) = list_backups(backups)

        self.assertEqual(listed["created"], "2026-11-10T11:04:00+00:00")


if __name__ == "__main__":
    unittest.main()
