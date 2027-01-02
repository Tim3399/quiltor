"""What a world says about itself once it is restored (T-436): all of it in one step."""

from __future__ import annotations

import json
import os
import sqlite3
import tempfile
import unittest
from contextlib import closing
from datetime import date, timedelta
from pathlib import Path
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.application.backup_manifest import BackupContractError, SnapshotManifest
from quiltor.application.backups.errors import RestoreTargetChanged
from quiltor.domain.manuscript.writing_days import counted_days
from quiltor.domain.story_world.validation import MAX_WRITING_DAYS
from quiltor.infrastructure.backup import SnapshotStore
from quiltor.infrastructure.backup.snapshots import BLOB_STAGING_PREFIX
from quiltor.infrastructure.persistence import mirror
from quiltor.infrastructure.persistence.adapters import worlds as adapter
from quiltor.infrastructure.persistence.adapters.documents import SQLiteDocumentRepository
from quiltor.infrastructure.persistence.adapters.worlds import SQLiteWorldRepository
from quiltor.infrastructure.persistence.sqlite import (
    config,
    restore,
    revisions,
    schema,
    writing_days,
)
from quiltor.infrastructure.persistence.sqlite.connection import connection
from quiltor.infrastructure.persistence.sqlite.purge_mark import PURGE_STARTED_KEY


class RestoreCase(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.worlds = SQLiteWorldRepository(config.SQLitePaths.from_data_directory(self.root))
        self.worlds.prepare()
        self.documents = SQLiteDocumentRepository()
        self.world = self.worlds.create("Welt", "", "alice").id
        self.location = self.worlds.paths_for(self.world).documents
        self.history = SnapshotStore(self.root / "history")
        self.context = self.history.context(
            self.world,
            "",
            self.location.database,
            self.location.manuscript_mirrors,
            self.location.story_world_mirrors,
        )

    def write(self, text: str) -> None:
        state = self.documents.load("manuscript", self.location.database)
        state.pop("structure", None)
        state["chapters"] = [{"id": "c1", "title": "Eins", "body": text, "note": ""}]
        self.documents.save("manuscript", state, None, self.location.database)

    def text(self) -> str:
        chapters = self.documents.load("manuscript", self.location.database)["chapters"]
        return chapters[0]["body"]

    def revisions(self) -> dict[str, int]:
        return self.documents.revision_checkpoint(self.location.database)

    def meta(self, key: str) -> str | None:
        with connection(self.location.database) as database:
            row = database.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
        return row[0] if row else None

    def set_meta(self, key: str, value: str) -> None:
        with connection(self.location.database) as database:
            database.execute("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)", (key, value))

    def version(self) -> SnapshotManifest:
        self.history.commit(self.context, "Version", push=False, authorization=None)
        return self.history.entries(self.context)[-1]

    def restore(self, entry: SnapshotManifest, restore_id: str = "restore-1") -> None:
        before = self.revisions()
        self.history.restore(
            self.context,
            entry,
            prepare=lambda staged: self.worlds.prepare_restore(
                staged, "alice", before, restore_id, self.location.database
            ),
            guard=lambda path: self.worlds.check_restore_target(path, "alice", before),
        )


class PreparedWorldTests(RestoreCase):
    def test_everything_is_in_the_world_the_moment_it_is_there(self):
        self.write("alt")
        self.set_meta("owner_sub", "somebody")
        self.set_meta(PURGE_STARTED_KEY, "x")
        entry = self.version()
        self.set_meta("owner_sub", "alice")
        self.write("neu")
        self.write("neuer")
        before = self.revisions()
        self.restore(entry)
        self.assertEqual(self.text(), "alt")
        self.assertEqual(self.meta("owner_sub"), "alice")
        self.assertEqual(self.meta("mirrors_stale"), "1")
        self.assertIsNone(self.meta(PURGE_STARTED_KEY))
        self.assertTrue(self.worlds.is_restored(self.world, "restore-1"))
        for kind, value in before.items():
            self.assertGreater(self.revisions()[kind], value)

    def test_only_an_older_state_starts_the_time_of_unused_map_images_anew(self):
        """A clean pull takes over the newer state of another device, with its times (D-803)."""
        self.write("alt")
        self.set_meta("last_restore_at", "2026-01-01T00:00:00+00:00")
        entry = self.version()
        for older_state in (False, True):
            with self.subTest(older_state=older_state):
                before = self.revisions()
                self.history.restore(
                    self.context,
                    entry,
                    prepare=lambda staged, before=before, older=older_state: (
                        self.worlds.prepare_restore(
                            staged,
                            "alice",
                            before,
                            "r",
                            self.location.database,
                            older_state=older,
                        )
                    ),
                )
                kept = self.meta("last_restore_at") == "2026-01-01T00:00:00+00:00"
                self.assertIs(kept, not older_state)

    def test_a_writer_does_not_go_on_from_a_save_before_the_restore(self):
        """The receipt of a save (T-428) travels in a version; the restored world has none."""

        def save(text: str, expected: int, seq: int) -> revisions.Saved:
            state = self.documents.load("manuscript", self.location.database)
            state.pop("structure", None)
            state["chapters"] = [{"id": "c1", "title": "Eins", "body": text, "note": ""}]
            return revisions.save_document(
                "manuscript",
                state,
                expected,
                self.location.database,
                writer=revisions.Writer("page-mark", seq),
            )

        expected = self.revisions()["manuscript"]
        save("alt", expected, 1)
        self.assertIsNotNone(self.meta("manuscript_last_save"))
        entry = self.version()
        self.restore(entry)
        self.assertIsNone(self.meta("manuscript_last_save"))
        # The answer to the save never came, so the page still expects the revision before it.
        with self.assertRaises(revisions.ConflictError):
            save("von vor dem Wiederherstellen", expected, 2)
        self.assertEqual(self.text(), "alt")

    def test_a_receipt_is_gone_before_the_staged_database_becomes_the_world(self):
        self.write("alt")
        self.set_meta("figures_last_save", '{"writer":"page-mark","seq":1,"base":0,"revision":1}')
        entry = self.version()
        before = self.revisions()
        staged_receipts: list[object] = []

        def prepare(staged: Path) -> None:
            self.worlds.prepare_restore(staged, "alice", before, "r", self.location.database)
            with closing(sqlite3.connect(staged)) as database:
                staged_receipts.extend(
                    database.execute(
                        "SELECT key FROM meta WHERE key LIKE '%\\_last\\_save' ESCAPE '\\'"
                    )
                )

        self.history.restore(self.context, entry, prepare=prepare)
        self.assertEqual(staged_receipts, [])
        self.assertIsNone(self.meta("figures_last_save"))

    def test_the_id_of_a_restore_that_travelled_in_a_version_is_not_taken_for_this_one(self):
        self.write("alt")
        first = self.version()
        self.restore(first, "pull-1")
        self.write("weiter")
        carries_pull_1 = self.version()
        self.write("später")
        self.restore(carries_pull_1, "version-2")
        self.assertFalse(self.worlds.is_restored(self.world, "pull-1"))
        self.assertTrue(self.worlds.is_restored(self.world, "version-2"))

    def test_an_older_schema_is_migrated_before_it_becomes_the_world(self):
        self.write("alt")
        entry = self.version()
        migrated: list[Path] = []
        real = schema.initialize

        def initialize(path):
            migrated.append(Path(path))
            return real(path)

        with patch.object(adapter.schema, "initialize", initialize):
            self.restore(entry)
        self.assertNotIn(self.location.database, migrated)
        self.assertEqual(len(migrated), 1)


class TitleTests(RestoreCase):
    """An older state of the text does not take a rename back (T-655)."""

    def test_a_version_from_before_the_rename_comes_back_under_the_new_title(self):
        self.write("alt")
        entry = self.version()
        self.worlds.rename(self.world, "Neuer Name", "alice")
        self.write("neu")
        before = self.revisions()
        self.history.restore(
            self.context,
            entry,
            prepare=lambda staged: self.worlds.prepare_restore(
                staged, "alice", before, "r", self.location.database, keep_writing_days=True
            ),
        )
        self.assertEqual(self.text(), "alt")
        self.assertEqual(self.worlds.open(self.world, "alice").summary.title, "Neuer Name")

    def test_so_does_a_local_backup(self):
        self.write("alt")
        backup = restore.backup_if_due(
            force=True, db_path=self.location.database, backups_dir=self.location.backups
        )
        assert backup is not None
        self.worlds.rename(self.world, "Neuer Name", "alice")
        self.write("neu")
        name = restore.list_backups(self.location.backups)[0]["name"]
        restore.restore_backup(name, self.location.database, self.location.backups)
        self.assertEqual(self.text(), "alt")
        self.assertEqual(self.worlds.open(self.world, "alice").summary.title, "Neuer Name")


class WritingDaysTests(RestoreCase):
    """What was written stays counted, whatever state of the text comes back (T-204)."""

    def write_days(self, text: str, days: dict[str, int] | None) -> None:
        self.write(text)
        state = self.documents.load("manuscript", self.location.database)
        state.pop("writingDays", None)
        if days is not None:
            state["writingDays"] = days
        self.documents.save("manuscript", state, None, self.location.database)

    def days(self) -> dict[str, int] | None:
        return self.documents.load("manuscript", self.location.database).get("writingDays")

    def bring_back(self, entry: SnapshotManifest, *, keep: bool = True) -> None:
        before = self.documents.revision_checkpoint(self.location.database)
        self.history.restore(
            self.context,
            entry,
            prepare=lambda staged: self.worlds.prepare_restore(
                staged, "alice", before, "r", self.location.database, keep_writing_days=keep
            ),
        )

    def test_days_written_after_a_version_stay(self):
        self.write_days("alt", {"2026-03-01": 100, "2026-03-02": 50})
        entry = self.version()
        self.write_days("neu", {"2026-03-01": 100, "2026-03-02": 80, "2026-03-03": 30})
        self.bring_back(entry)
        self.assertEqual(self.text(), "alt")
        self.assertEqual(self.days(), {"2026-03-01": 100, "2026-03-02": 80, "2026-03-03": 30})

    def test_two_versions_one_after_the_other_keep_the_days_of_both(self):
        self.write_days("erste", {"2026-03-01": 100, "2026-03-02": 10})
        first = self.version()
        self.write_days("zweite", {"2026-03-02": 20, "2026-03-03": 30})
        second = self.version()
        self.write_days("jetzt", None)
        self.bring_back(first)
        self.bring_back(second)
        self.assertEqual(self.text(), "zweite")
        # The second of March was written on after the first version.
        self.assertEqual(self.days(), {"2026-03-01": 100, "2026-03-02": 20, "2026-03-03": 30})

    def test_words_that_come_back_with_the_text_count_again(self):
        self.write_days("mit 1200 Wörtern von heute", {"2026-03-01": 1200, "2026-03-02": -10})
        entry = self.version()
        # Then 5,000 words were deleted by mistake.
        self.write_days("fast leer", {"2026-03-01": -3800, "2026-03-02": -40})
        self.bring_back(entry)
        self.assertEqual(self.days(), {"2026-03-01": 1200, "2026-03-02": -10})

    def test_a_sync_pull_takes_the_days_of_the_cloud(self):
        self.write_days("Wolke", {"2026-03-01": 5})
        entry = self.version()
        self.write_days("hier", {"2026-03-02": 7})
        self.bring_back(entry, keep=False)
        self.assertEqual(self.days(), {"2026-03-01": 5})

    def test_without_a_world_the_days_are_those_of_the_version(self):
        self.write_days("alt", {"2026-03-01": 5})
        entry = self.version()
        self.location.database.unlink()
        self.history.restore(
            self.context,
            entry,
            prepare=lambda staged: self.worlds.prepare_restore(
                staged, "alice", {}, "r", self.location.database, keep_writing_days=True
            ),
        )
        self.assertEqual(self.days(), {"2026-03-01": 5})

    def test_days_that_cannot_be_read_do_not_hold_up_the_restore(self):
        self.write_days("alt", {"2026-03-01": 5})
        entry = self.version()
        for extra in (
            "'{'",
            """'{"writingDays": ["x"]}'""",
            """'{"writingDays": {"gestern": 5}}'""",
            "CAST(X'FFFE' AS TEXT)",
        ):
            with self.subTest(extra=extra):
                self.write_days("neu", {"2026-03-02": 7})
                with connection(self.location.database) as database:
                    database.execute(f"UPDATE manuscript_settings SET extra_json={extra}")
                self.bring_back(entry)
                self.assertEqual(self.text(), "alt")
                self.assertEqual(self.days(), {"2026-03-01": 5})

    def test_a_locked_world_is_not_taken_for_one_without_days(self):
        self.write_days("neu", {"2026-03-02": 7})
        staged = self.root / "staged.sqlite3"
        schema.initialize(staged)
        locked = sqlite3.OperationalError("database is locked")
        locked.sqlite_errorcode = sqlite3.SQLITE_BUSY
        with (
            patch.object(writing_days, "connection", side_effect=locked),
            self.assertRaises(sqlite3.OperationalError),
        ):
            writing_days.carry_writing_days(staged, self.location.database)

    def test_more_than_eleven_years_drop_the_oldest(self):
        first = date(2010, 1, 1)
        days = {str(first + timedelta(days=step)): 1 for step in range(MAX_WRITING_DAYS)}
        self.write_days("alt", days)
        entry = self.version()
        self.write_days("neu", {"2026-03-01": 9})
        self.bring_back(entry)
        kept = self.days() or {}
        self.assertEqual(len(kept), MAX_WRITING_DAYS)
        self.assertNotIn("2010-01-01", kept)
        self.assertEqual((kept["2010-01-02"], kept["2026-03-01"]), (1, 9))

    def write_garden(self, text: str, days: dict[str, int], garden: object = None) -> None:
        self.write_days(text, days or None)
        extra = json.dumps(
            {
                **({"writingDays": days} if days else {}),
                **({} if garden is None else {"writingGarden": garden}),
            }
        )
        with connection(self.location.database) as database:
            database.execute("UPDATE manuscript_settings SET extra_json=?", (extra,))

    def counted(self) -> set[str]:
        state = self.documents.load("manuscript", self.location.database)
        return counted_days(state.get("writingDays"), state.get("writingGarden"))

    def garden(self) -> object:
        return self.documents.load("manuscript", self.location.database).get("writingGarden")

    def test_a_day_that_has_counted_in_either_world_stays_counted(self):
        # As after a sync: the version before it has a minimum the world of the cloud has not.
        fifty = {"minimums": [{"from": "2026-01-01", "words": 50}]}
        self.write_garden("vor der Wolke", {"2026-01-01": 60, "2026-01-02": 60}, fifty)
        entry = self.version()
        self.write_garden("Wolke", {"2026-01-03": 120})
        self.bring_back(entry)
        self.assertEqual(self.counted(), {"2026-01-01", "2026-01-02", "2026-01-03"})
        self.assertEqual(self.garden(), {"keptDays": ["2026-01-01", "2026-01-02"]})

    def test_the_minimums_are_those_of_the_world_that_is_there(self):
        self.write_garden("alt", {"2026-01-01": 100})
        entry = self.version()
        setting = {"minimums": [{"from": "2026-01-01", "words": 500}], "later": 1}
        # It has a setting and no days yet.
        self.write_garden("neu", {}, setting)
        self.bring_back(entry)
        self.assertEqual(self.garden(), {**setting, "keptDays": ["2026-01-01"]})
        self.assertEqual(self.days(), {"2026-01-01": 100})

    def test_the_kept_days_of_both_come_together(self):
        self.write_garden("alt", {"2026-01-01": 5}, {"keptDays": ["2026-01-01", "2026-01-03"]})
        entry = self.version()
        self.write_garden("neu", {"2026-01-02": 5}, {"keptDays": ["2026-01-02"]})
        self.bring_back(entry)
        self.assertEqual(self.garden(), {"keptDays": ["2026-01-01", "2026-01-02", "2026-01-03"]})

    def test_an_old_and_then_a_newer_version_take_no_grown_day_away(self):
        self.write_garden("erste", {"2026-01-01": 100})
        first = self.version()
        self.write_garden(
            "zweite",
            {"2026-01-01": 40, "2026-01-02": 30},
            {"minimums": [{"from": "2026-01-02", "words": 20}], "keptDays": ["2026-01-01"]},
        )
        second = self.version()
        grown = 0
        for entry in (first, second, first):
            self.bring_back(entry)
            self.assertGreaterEqual(len(self.counted()), max(grown, 2))
            grown = len(self.counted())

    def test_a_sync_pull_takes_the_garden_of_the_cloud(self):
        cloud = {"minimums": [{"from": "2026-01-01", "words": 50}]}
        self.write_garden("Wolke", {"2026-01-01": 60}, cloud)
        entry = self.version()
        self.write_garden("hier", {"2026-01-02": 120}, {"keptDays": ["2026-01-02"]})
        self.bring_back(entry, keep=False)
        self.assertEqual(self.garden(), cloud)
        self.assertEqual(self.counted(), {"2026-01-01"})

    def test_without_a_readable_world_the_garden_is_that_of_the_version(self):
        old = {"minimums": [{"from": "2026-01-01", "words": 50}]}
        self.write_garden("alt", {"2026-01-01": 60}, old)
        entry = self.version()
        for extra in ("{", '{"writingGarden": {"keptDays": ["gestern"]}}'):
            with self.subTest(extra=extra):
                self.write_days("neu", None)
                with connection(self.location.database) as database:
                    database.execute("UPDATE manuscript_settings SET extra_json=?", (extra,))
                self.bring_back(entry)
                self.assertEqual(self.text(), "alt")
                self.assertEqual(self.garden(), old)

    def test_a_garden_of_the_version_that_is_none_holds_nothing_up(self):
        self.write_garden("alt", {"2026-01-01": 100}, {"minimums": "viele"})
        entry = self.version()
        self.write_garden("neu", {"2026-01-02": 100}, {"keptDays": ["2026-01-02"]})
        self.bring_back(entry)
        self.assertEqual(self.garden(), {"keptDays": ["2026-01-02"]})
        self.assertEqual(self.counted(), {"2026-01-01", "2026-01-02"})

    def test_an_automatic_backup_keeps_them_too(self):
        self.write_days("alt", {"2026-03-01": 5})
        restore.backup_if_due(
            force=True, db_path=self.location.database, backups_dir=self.location.backups
        )
        name = restore.list_backups(self.location.backups)[0]["name"]
        self.write_days("neu", {"2026-03-02": 7})
        restore.restore_backup(
            name, db_path=self.location.database, backups_dir=self.location.backups
        )
        self.assertEqual(self.text(), "alt")
        self.assertEqual(self.days(), {"2026-03-01": 5, "2026-03-02": 7})


class GuardTests(RestoreCase):
    def test_a_world_changed_since_its_version_is_not_written(self):
        self.write("alt")
        entry = self.version()
        before = self.revisions()
        self.write("von einem zweiten Prozess")
        with self.assertRaises(RestoreTargetChanged):
            self.history.restore(
                self.context,
                entry,
                prepare=lambda staged: self.worlds.prepare_restore(
                    staged, "alice", before, "r", self.location.database
                ),
                guard=lambda path: self.worlds.check_restore_target(path, "alice", before),
            )
        self.assertEqual(self.text(), "von einem zweiten Prozess")

    def test_another_accounts_world_is_refused_also_in_the_trash(self):
        self.write("Text")
        entry = self.version()
        for trashed in (False, True):
            with self.subTest(trashed=trashed):
                if trashed:
                    self.worlds.delete(self.world, "alice")
                with self.assertRaises(PermissionError):
                    self.history.restore(
                        self.context,
                        entry,
                        prepare=lambda staged: self.worlds.prepare_restore(
                            staged, "bob", {}, "r", self.location.database
                        ),
                        guard=lambda path: self.worlds.check_restore_target(path, "bob", None),
                    )
                self.assertEqual(self.meta("owner_sub"), "alice")

    def test_a_database_that_is_no_world_is_left_alone(self):
        path = self.root / "worlds" / f"{'a' * 32}.sqlite3"
        with closing(sqlite3.connect(path)) as database:
            database.execute("CREATE TABLE note(text TEXT)")
            database.commit()
        with self.assertRaises(BackupContractError) as raised:
            self.worlds.check_restore_target(path, "alice", None)
        self.assertEqual(raised.exception.code, "backup_restore_failed")

    def test_a_world_that_cannot_say_whose_it_is_is_left_alone(self):
        for owner in (b"\xff\xfe",):
            with connection(self.location.database) as database:
                database.execute(
                    "INSERT OR REPLACE INTO meta(key,value) VALUES('owner_sub',CAST(? AS TEXT))",
                    (owner,),
                )
            with self.assertRaises(BackupContractError) as raised:
                self.worlds.check_restore_target(self.location.database, "alice", None)
            self.assertEqual(raised.exception.code, "backup_restore_failed")

    def test_a_damaged_world_that_still_opens_is_repaired(self):
        self.write("alt " + "x" * 80000)
        entry = self.version()
        self.write("neu " + "x" * 80000)
        with closing(sqlite3.connect(self.location.database)) as database:
            database.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        content = bytearray(self.location.database.read_bytes())
        # A table leaf that claims more free bytes than it has.
        leaf = next(at for at in range(8192, len(content), 4096) if content[at] == 0x0D)
        content[leaf + 7] = (content[leaf + 7] + 37) % 60 or 1
        self.location.database.write_bytes(bytes(content))
        with closing(sqlite3.connect(self.location.database)) as database:
            self.assertNotEqual(database.execute("PRAGMA quick_check").fetchall(), [("ok",)])
        self.worlds.open(self.world, "alice")
        self.restore(entry)
        self.assertTrue(self.text().startswith("alt"))
        with closing(sqlite3.connect(self.location.database)) as database:
            self.assertEqual(database.execute("PRAGMA quick_check").fetchall(), [("ok",)])


class MirrorTests(RestoreCase):
    def chapters(self) -> dict[str, str]:
        return {
            path.name: path.read_text(encoding="utf-8")
            for path in self.location.manuscript_mirrors.glob("*.md")
        }

    def test_they_are_written_from_the_database_and_the_mark_goes(self):
        self.write("alt")
        self.worlds.refresh_mirrors(self.world)
        entry = self.version()
        self.write("neu")
        self.worlds.refresh_mirrors(self.world)
        (self.location.manuscript_mirrors / "02 - Fremd.md").write_text("weg", encoding="utf-8")
        (self.location.manuscript_mirrors / "eigene.md").write_text("bleibt", encoding="utf-8")
        self.restore(entry)
        self.assertTrue(self.worlds.refresh_mirrors(self.world))
        mirrors = self.chapters()
        # A mirror-shaped name the ledger does not know is somebody's file, and stays (T-438).
        self.assertEqual(sorted(mirrors), ["01 - Eins.md", "02 - Fremd.md", "eigene.md"])
        self.assertIn("alt", mirrors["01 - Eins.md"])
        self.assertIsNone(self.meta("mirrors_stale"))

    def test_a_crash_before_them_is_made_good_when_the_world_is_opened(self):
        self.write("alt")
        entry = self.version()
        self.write("neu")
        self.worlds.refresh_mirrors(self.world)
        self.restore(entry)
        self.assertIn("neu", self.chapters()["01 - Eins.md"])
        self.worlds.open(self.world, "alice")
        self.assertIn("alt", self.chapters()["01 - Eins.md"])
        self.assertIsNone(self.meta("mirrors_stale"))

    def test_a_failure_keeps_the_mark_for_the_next_time(self):
        self.write("alt")
        self.restore(self.version())
        with (
            patch.object(mirror, "mirror_text", side_effect=OSError("full")),
            self.assertLogs("quiltor", level="WARNING"),
        ):
            self.assertFalse(self.worlds.refresh_mirrors(self.world))
        self.assertEqual(self.meta("mirrors_stale"), "1")


class BlobTests(RestoreCase):
    def test_a_blob_is_on_disk_before_it_gets_its_name(self):
        self.write("alt")
        order: list[str] = []
        real_fsync = os.fsync
        real_replace = os.replace

        def fsync(descriptor):
            order.append("fsync")
            return real_fsync(descriptor)

        def replace(path, target, **folders):
            if Path(path).name.startswith(BLOB_STAGING_PREFIX):
                order.append("name")
            return real_replace(path, target, **folders)

        with patch("os.fsync", fsync), patch.object(os, "replace", replace):
            self.version()
        names = [i for i, what in enumerate(order) if what == "name"]
        self.assertTrue(names)
        for index in names:
            self.assertGreater(index, 0)
            self.assertEqual(order[index - 1], "fsync")


if __name__ == "__main__":
    unittest.main()
