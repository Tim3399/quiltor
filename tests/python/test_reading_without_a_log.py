"""Reading a WAL database whose -wal and -shm files are missing (T-598).

A backup, its staged copy and a world copied from another machine are such files. SQLite
3.54.0 (Apple's build) cannot open one with mode=ro. On an older SQLite these tests pass with
and without the fix, except those that guard a pending log or journal.
"""

import shutil
import sqlite3
import tempfile
import unittest
from contextlib import closing, suppress
from pathlib import Path

import _isolation  # noqa: F401

from quiltor.infrastructure.persistence.sqlite import manuscript, restore, revisions, schema
from quiltor.infrastructure.persistence.sqlite.world_listing import listed_meta


class ReadingWithoutALogTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.database = self.root / "world.sqlite3"
        schema.initialize(self.database)
        state = {"chapters": [{"id": "c1", "title": "Chapter", "body": "Kept", "note": ""}]}
        revisions.save_with_revision("manuscript", state, None, db_path=self.database)

    def _alone(self, source: Path, name: str) -> Path:
        """The database file only, as copied without its sidecars."""

        folder = self.root / name
        folder.mkdir()
        copy = folder / source.name
        shutil.copyfile(source, copy)
        self.assertEqual(copy.read_bytes()[18:20], b"\x02\x02", "not a WAL database")
        return copy

    def _fold_the_log(self) -> None:
        with closing(sqlite3.connect(self.database)) as database:
            database.execute("PRAGMA wal_checkpoint(TRUNCATE)")

    def test_a_backup_without_wal_and_shm_files_is_restored_and_not_written(self):
        backups = self.root / "backups"
        restore.backup_if_due(force=True, db_path=self.database, backups_dir=backups)
        (backup,) = backups.glob("backup-*.sqlite3")
        backup = self._alone(backup, "chosen").rename(self.root / "chosen" / backup.name)
        before = backup.read_bytes()

        with restore.staged_backup(backup.name, backup.parent) as staged:
            self.assertEqual(manuscript.load(staged.path)["chapters"][0]["body"], "Kept")

        self.assertEqual(backup.read_bytes(), before)
        self.assertEqual(list(backup.parent.iterdir()), [backup])

    def test_a_world_without_a_log_is_listed_and_not_written(self):
        self._fold_the_log()
        world = self._alone(self.database, "listed")
        before = world.read_bytes()

        self.assertEqual(
            listed_meta(world, ("schema_version",)),
            {"schema_version": str(schema.SCHEMA_VERSION)},
        )
        self.assertEqual(world.read_bytes(), before)

    def test_an_older_world_without_a_log_is_migrated(self):
        with closing(sqlite3.connect(self.database)) as database, database:
            database.execute("UPDATE meta SET value='7' WHERE key='schema_version'")
        self._fold_the_log()
        world = self._alone(self.database, "older")

        self.assertTrue(schema.initialize(world))

        self.assertEqual(manuscript.load(world)["chapters"][0]["body"], "Kept")

    def test_reading_leaves_a_pending_log_out_of_the_file(self):
        with closing(sqlite3.connect(self.database)) as writer:
            writer.execute("PRAGMA wal_autocheckpoint=0")
            with writer:
                writer.execute("INSERT INTO meta(key,value) VALUES('only_in_log','yes')")
            folder = self.root / "stopped"
            folder.mkdir()
            world = folder / "world.sqlite3"
            log = folder / "world.sqlite3-wal"
            shutil.copyfile(self.database, world)
            shutil.copyfile(f"{self.database}-wal", log)
        before = world.read_bytes(), log.read_bytes()

        self.assertEqual(listed_meta(world, ("only_in_log",)), {"only_in_log": "yes"})
        self.assertFalse(schema.initialize(world))

        self.assertEqual((world.read_bytes(), log.read_bytes()), before)

    def test_listing_leaves_a_journal_beside_a_world_where_it_is(self):
        self._fold_the_log()
        world = self._alone(self.database, "journal")
        journal = world.with_name(f"{world.name}-journal")
        journal.write_bytes(b"J: an open rollback journal. " * 40)
        before = world.read_bytes(), journal.read_bytes()

        # Whether a read-only connection can read such a world depends on the SQLite version.
        with suppress(sqlite3.Error):
            listed_meta(world, ("schema_version",))

        self.assertEqual((world.read_bytes(), journal.read_bytes()), before)


if __name__ == "__main__":
    unittest.main()
