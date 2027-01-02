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
from typing import cast
from unittest.mock import Mock, patch

import _isolation  # noqa: F401

from quiltor.application import server_time
from quiltor.application.backup_manifest import SnapshotManifest
from quiltor.application.backups.damaged import DamagedWorldRecovery
from quiltor.application.backups.repeats import restore_answer
from quiltor.application.server_time import wire_time, wire_timestamp
from quiltor.infrastructure.backup import SnapshotStore
from quiltor.infrastructure.persistence import world_request
from quiltor.infrastructure.persistence.sqlite import (
    assistant_history,
    config,
    damaged_worlds,
    schema,
    world_catalog,
)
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

    def test_a_moment_without_a_local_time_here_passes_untouched(self):
        # astimezone() overflows at the calendar's edge; Windows answers OSError (F-R2-2-3).
        for error in (OverflowError, OSError, ValueError):
            failing = Mock(side_effect=error("no local time"))
            with (
                self.subTest(error=error.__name__),
                patch.object(server_time, "_in_server_zone", failing),
            ):
                self.assertEqual(wire_time("0001-01-01T00:00:00"), "0001-01-01T00:00:00")
                self.assertEqual(wire_time(datetime(1, 1, 1)), "0001-01-01T00:00:00")
        self.assertEqual(wire_time("0001-01-01T00:00:00")[:10], "0001-01-01")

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


UTC_ANSWER = "2026-11-10T11:04:00+00:00"


class RecoveryAnswersInUtcTest(unittest.TestCase):
    """Damaged-world sources and the restore answer name stored naive moments with the
    server's offset (F-R2-2-2)."""

    def _recovery(self, entries, snapshots):
        worlds = Mock()
        worlds.damaged_details.return_value = {"title": "W"}
        local = Mock()
        local.list_local.return_value = []
        history = Mock()
        history.entries.return_value = entries
        history.kinds.return_value = ["manual"] * len(entries)
        remote = Mock()
        remote.snapshots.return_value = snapshots
        return DamagedWorldRecovery(worlds, Mock(), Mock(), local, history, remote, Mock())

    def test_versions_and_server_snapshots_carry_the_offset(self):
        naive = {"id": "v", "created": "2026-11-10T11:04:00", "message": "", "title": "W"}
        recovery = self._recovery([naive], [naive])
        with _server_in_utc():
            result, _context, _error = recovery.local_sources("w", "owner", "")
            remote = recovery.remote_section(Mock(), "http://server", lambda: Mock())
        self.assertEqual(result["versions"][0]["created"], UTC_ANSWER)
        self.assertEqual(result["versions"][0]["kind"], "manual")
        self.assertEqual(remote["snapshots"][0]["created"], UTC_ANSWER)

    def test_the_dated_restore_answer_carries_the_offset(self):
        entry = cast(SnapshotManifest, {"id": "v", "created": "2026-11-10T11:04:00", "files": {}})
        with _server_in_utc():
            self.assertEqual(restore_answer(entry, dated=True).get("created"), UTC_ANSWER)
        self.assertNotIn("created", restore_answer(entry))


class WorldTimesInUtcTest(unittest.TestCase):
    """`updated` of the world list, a world request and a damaged world, and the assistant's
    `createdAt`, carry the server's offset (F-R2-2-2, F-R2-2 item 5)."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.paths = config.SQLitePaths.from_data_directory(Path(self.temp.name).resolve())
        zone = _server_in_utc()
        zone.start()
        self.addCleanup(zone.stop)

    def _offset(self, value: str) -> timedelta | None:
        return datetime.fromisoformat(value).utcoffset()

    def _pin_mtime(self, path: Path) -> None:
        os.utime(path, (INSTANT.timestamp(), INSTANT.timestamp()))

    def test_the_world_list_and_a_new_world_carry_the_offset(self):
        made = world_catalog.create_world("Atlas", "", owner_sub=None, paths=self.paths)
        self.assertEqual(self._offset(made["updated"]), timedelta(0))
        self._pin_mtime(world_catalog.world_db_path(made["id"], paths=self.paths))
        (listed,) = world_catalog.list_worlds(owner_sub=None, paths=self.paths)
        self.assertEqual(listed["updated"], UTC_ANSWER)

    def test_a_requested_world_carries_the_offset_made_and_found(self):
        key = "0123abcd-4567-89ab-cdef-0123456789ab"
        made = world_request.create_requested_world(self.paths, "Atlas", "", None, key)
        self.assertEqual(self._offset(made["updated"]), timedelta(0))
        self._pin_mtime(world_catalog.world_db_path(made["id"], paths=self.paths))
        again = world_request.create_requested_world(self.paths, "Atlas", "", None, key)
        self.assertEqual(again["updated"], UTC_ANSWER)

    def test_a_damaged_world_carries_the_offset(self):
        made = world_catalog.create_world("Atlas", "", owner_sub=None, paths=self.paths)
        self._pin_mtime(world_catalog.world_db_path(made["id"], paths=self.paths))
        self.assertEqual(
            damaged_worlds.damaged_entry(made["id"], self.paths)["updated"], UTC_ANSWER
        )

    def test_a_damaged_world_without_a_file_time_carries_the_offset(self):
        # No file at all: the entry is dated now, as before, but with the offset.
        entry = damaged_worlds.damaged_entry("a" * 32, self.paths)
        updated = entry["updated"]
        assert isinstance(updated, str)
        self.assertEqual(self._offset(updated), timedelta(0))

    def test_an_assistant_interaction_carries_the_offset(self):
        database = Path(self.temp.name) / "world.sqlite3"
        schema.initialize(database)
        assistant_history.log_interaction("q", {"message": "a"}, db_path=database)
        (row,) = assistant_history.list_interactions(db_path=database)
        self.assertEqual(self._offset(row["createdAt"]), timedelta(0))


if __name__ == "__main__":
    unittest.main()
