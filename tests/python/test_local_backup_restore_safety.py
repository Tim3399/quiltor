"""A failed or rotated restore source must never erase the active manuscript."""

import errno
import os
import sqlite3
import tempfile
import unittest
from contextlib import closing
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.application.backups import BackupFileUnusable
from quiltor.delivery.http import errors as http_errors
from quiltor.infrastructure.persistence.sqlite import manuscript, restore, revisions, schema


class LocalBackupRestoreSafetyTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name).resolve()
        self.database = self.root / "world.sqlite3"
        self.backups = self.root / "backups"
        self.backups.mkdir()
        schema.initialize(self.database)
        self._save("Original manuscript")

    def tearDown(self):
        self.temporary.cleanup()

    def _save(self, body):
        state = {"chapters": [{"id": "c1", "title": "Chapter", "body": body, "note": ""}]}
        revisions.save_with_revision("manuscript", state, None, db_path=self.database)

    def _restore(self, name):
        restore.restore_backup(name, db_path=self.database, backups_dir=self.backups)

    def _back_up(self):
        return restore.backup_if_due(force=True, db_path=self.database, backups_dir=self.backups)

    def _copies(self):
        return (
            ("backup", self._back_up),
            ("damaged", lambda: restore.keep_damaged_world(self.database, self.backups)),
        )

    def _clock_stands_still(self):
        """What two processes see that ask in the same tick of the clock (T-461)."""

        class Still(datetime):
            @classmethod
            def now(cls, tz=None):
                return cls(2026, 12, 1, 10, 11, 12, 123456, tz)

        return patch.object(restore, "datetime", Still)

    def _body(self, name):
        return manuscript.load(self.backups / name)["chapters"][0]["body"]

    FIRST, SECOND = "backup-20261201-101112-123456", "backup-20261201-101112-123457"

    def test_two_safety_copies_of_the_same_moment_are_both_kept(self):
        with self._clock_stands_still():
            self.assertEqual(self._back_up(), "ok")
            self._save("Later manuscript")
            self.assertEqual(self._back_up(), "ok")
        self.assertEqual(
            [entry["name"] for entry in restore.list_backups(self.backups)],
            [f"{self.SECOND}.sqlite3", f"{self.FIRST}.sqlite3"],
        )
        self.assertEqual(self._body(f"{self.FIRST}.sqlite3"), "Original manuscript")
        self.assertEqual(self._body(f"{self.SECOND}.sqlite3"), "Later manuscript")
        self.assertEqual(list(self.backups.glob("*.tmp")), [])

    def test_a_copy_another_process_finishes_while_the_name_is_reserved_stays(self):
        finished = self.backups / f"{self.FIRST}.sqlite3"
        reserve = os.open

        def finish_first(path, flags, mode=0o777):
            if not finished.exists():
                finished.write_bytes(b"the other process's copy")
            return reserve(path, flags, mode)

        with self._clock_stands_still(), patch.object(restore.os, "open", finish_first):
            self.assertEqual(self._back_up(), "ok")
        self.assertEqual(finished.read_bytes(), b"the other process's copy")
        self.assertEqual(self._body(f"{self.SECOND}.sqlite3"), "Original manuscript")
        self.assertEqual(list(self.backups.glob("*.tmp")), [])

    def test_the_unfinished_copy_of_another_process_stays_untouched(self):
        for kind, copy in self._copies():
            with self.subTest(kind=kind), self._clock_stands_still():
                foreign = self.backups / f"{kind}-20261201-101112-123456.tmp"
                foreign.write_bytes(b"still being written")
                copy()
                with patch.object(restore, "_copy", side_effect=OSError("disk")):
                    self.assertRaises(OSError, copy)
                self.assertEqual(foreign.read_bytes(), b"still being written")
                self.assertEqual(list(self.backups.glob(f"{kind}-*.tmp")), [foreign])
        kept = self.backups / restore.DAMAGED_DIR / "first.sqlite3"
        self.assertEqual(manuscript.load(kept)["chapters"][0]["body"], "Original manuscript")

    def test_a_half_written_copy_is_not_kept_as_the_damaged_world(self):
        def break_off(_database, target):
            target.write_bytes(b"SQLite format 3\x00 and no more")
            error = sqlite3.DatabaseError("database disk image is malformed")
            error.sqlite_errorcode = sqlite3.SQLITE_CORRUPT
            raise error

        with patch.object(restore, "_copy", break_off):
            self.assertEqual(self._back_up(), "damaged")
        left = [path.relative_to(self.backups) for path in self.backups.rglob("*")]
        damaged = Path(restore.DAMAGED_DIR)
        self.assertCountEqual(left, [damaged, damaged / restore.CHECKED_NAME])

    def test_a_reservation_is_cleaned_up_when_the_report_fails(self):
        def fail(_check):
            raise RuntimeError("report")

        with self.assertRaisesRegex(RuntimeError, "report"):
            restore.backup_if_due(
                force=True, db_path=self.database, backups_dir=self.backups, report=fail
            )
        self.assertEqual(list(self.backups.iterdir()), [])

    def _refuse_reservations(self, times, calls):
        reserve = os.open

        def refuse(path, flags, mode=0o777):
            if Path(path).suffix == ".tmp":
                calls.append(path)
                if len(calls) <= times:
                    raise PermissionError(errno.EACCES, "Permission denied")
            return reserve(path, flags, mode)

        return patch.object(restore.os, "open", refuse)

    def test_a_name_that_is_just_being_removed_is_passed_over(self):
        for kind, copy in self._copies():
            calls = []
            with self.subTest(kind=kind), self._refuse_reservations(1, calls):
                copy()
                self.assertEqual(len(calls), 2)
                self.assertEqual(list(self.backups.glob("*.tmp")), [])
        self.assertEqual(len(restore.list_backups(self.backups)), 1)
        self.assertTrue((self.backups / restore.DAMAGED_DIR / "first.sqlite3").is_file())

    def test_a_folder_that_takes_no_files_is_read_only_storage_not_a_forbidden_action(self):
        for kind, copy in self._copies():
            calls = []
            with self.subTest(kind=kind), self._refuse_reservations(1000, calls):
                with self.assertRaises(OSError) as caught:
                    copy()
                self.assertEqual(len(calls), restore._NAME_TRIES)
                self.assertIsInstance(caught.exception.__cause__, PermissionError)
                answer = http_errors.from_exception(caught.exception)
                self.assertEqual(
                    (answer.status, answer.code, answer.retryable), (503, "storage.read_only", True)
                )
                self.assertNotIn(str(self.backups), str(answer.payload()))

    def test_no_free_name_is_a_clear_error(self):
        with (
            patch.object(restore.os, "open", side_effect=FileExistsError(17, "File exists")),
            self.assertRaisesRegex(FileExistsError, "No free name for a safety copy"),
        ):
            self._back_up()

    def test_the_safety_copy_before_a_restore_is_reported(self):
        self._back_up()
        [backup] = self.backups.glob("backup-*.sqlite3")
        checks = []
        restore.restore_backup(
            backup.name, db_path=self.database, backups_dir=self.backups, report=checks.append
        )
        self.assertEqual([check.health for check in checks], ["ok"])

    def test_restoring_the_oldest_backup_at_the_retention_limit_preserves_its_contents(self):
        for _ in range(restore.MAX_BACKUPS):
            restore.backup_if_due(force=True, db_path=self.database, backups_dir=self.backups)
        oldest = restore.list_backups(self.backups)[-1]["name"]
        self._save("Current manuscript")

        self._restore(oldest)

        self.assertEqual(
            manuscript.load(self.database)["chapters"][0]["body"], "Original manuscript"
        )
        backups = restore.list_backups(self.backups)
        self.assertEqual(len(backups), restore.MAX_BACKUPS)
        self.assertEqual(
            manuscript.load(self.backups / backups[0]["name"])["chapters"][0]["body"],
            "Current manuscript",
        )

    def test_invalid_restore_sources_preserve_the_active_database_and_backup_files(self):
        for kind in (
            "empty",
            "not-sqlite",
            "truncated",
            "unrelated-schema",
            "metadata-only",
            "broken-migration",
        ):
            with self.subTest(kind=kind):
                source = self.backups / f"backup-{kind}.sqlite3"
                if kind in {"empty", "not-sqlite"}:
                    source.write_bytes(b"" if kind == "empty" else b"not a SQLite database")
                elif kind == "truncated":
                    source.write_bytes(self.database.read_bytes()[:128])
                else:
                    with closing(sqlite3.connect(source)) as database, database:
                        if kind == "unrelated-schema":
                            database.execute("CREATE TABLE unrelated(value TEXT)")
                        else:
                            database.execute("CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT)")
                            database.execute(
                                "INSERT INTO meta VALUES('schema_version',?)",
                                (str(schema.SCHEMA_VERSION) if kind == "metadata-only" else "3",),
                            )
                            if kind == "broken-migration":
                                database.execute("CREATE TABLE chapters(unexpected TEXT)")
                before_database = self.database.read_bytes()
                before_backups = {path.name: path.read_bytes() for path in self.backups.iterdir()}

                with self.assertRaises((ValueError, sqlite3.Error)):
                    self._restore(source.name)

                self.assertEqual(self.database.read_bytes(), before_database)
                self.assertEqual(
                    {path.name: path.read_bytes() for path in self.backups.iterdir()},
                    before_backups,
                )

    def test_a_missing_restore_source_is_not_created(self):
        before = self.database.read_bytes()
        # Refused as an unusable backup since F-538-10; still nothing is created.
        with self.assertRaises(BackupFileUnusable) as caught:
            self._restore("backup-missing.sqlite3")
        self.assertIsInstance(caught.exception.__cause__, FileNotFoundError)
        self.assertEqual(self.database.read_bytes(), before)
        self.assertEqual(list(self.backups.iterdir()), [])

    def test_a_successful_restore_leaves_the_source_snapshot_unchanged(self):
        restore.backup_if_due(force=True, db_path=self.database, backups_dir=self.backups)
        source = self.backups / restore.list_backups(self.backups)[0]["name"]
        before = source.read_bytes()
        self._save("Current manuscript")

        self._restore(source.name)

        self.assertEqual(source.read_bytes(), before)
        self.assertEqual(
            manuscript.load(self.database)["chapters"][0]["body"], "Original manuscript"
        )
