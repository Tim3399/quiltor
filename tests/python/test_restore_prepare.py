"""What a world says about itself once it is restored (T-436): all of it in one step."""

from __future__ import annotations

import os
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.application.backup_manifest import BackupContractError
from quiltor.application.backups.errors import RestoreTargetChanged
from quiltor.infrastructure.backup import SnapshotStore
from quiltor.infrastructure.backup.snapshots import BLOB_STAGING_PREFIX
from quiltor.infrastructure.persistence import mirror
from quiltor.infrastructure.persistence.adapters import worlds as adapter
from quiltor.infrastructure.persistence.adapters.documents import SQLiteDocumentRepository
from quiltor.infrastructure.persistence.adapters.worlds import SQLiteWorldRepository
from quiltor.infrastructure.persistence.sqlite import config, revisions, schema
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

    def version(self) -> dict:
        self.history.commit(self.context, "Version", push=False, authorization=None)
        return self.history.entries(self.context)[-1]

    def restore(self, entry: dict, restore_id: str = "restore-1") -> None:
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
