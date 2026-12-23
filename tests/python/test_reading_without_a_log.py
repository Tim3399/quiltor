"""Reading a WAL database whose -wal and -shm files are missing (T-598).

A backup, its staged copy and a world copied from another machine are such files. SQLite
3.54.0 (Apple's build) cannot open one with mode=ro. An older SQLite can, so there the tests
that read such a file pass without the fix too, and only the test of the chosen mode fails
without it. The tests that guard a pending log or journal, those of a linked world among them,
fail on a wrong fix, not on a missing one; only the test of a linked world's pending log also
fails without the fix, at has_log, which did not follow the link.
"""

import hashlib
import os
import shutil
import sqlite3
import tempfile
import unittest
from contextlib import closing, suppress
from pathlib import Path
from unittest import mock

import _isolation  # noqa: F401

from quiltor.infrastructure.persistence.sqlite import (
    config,
    manuscript,
    restore,
    revisions,
    schema,
    world_catalog,
)
from quiltor.infrastructure.persistence.sqlite.connection import has_log, reading_uri
from quiltor.infrastructure.persistence.sqlite.world_listing import listed_meta


def _digests(*files: Path) -> list[str]:
    """What two states are compared by: a difference of whole databases takes minutes to print."""

    return [hashlib.sha256(file.read_bytes()).hexdigest() for file in files]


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

    def test_a_database_without_a_log_is_opened_rw(self):
        self._fold_the_log()
        reads = (
            ("list", lambda path: listed_meta(path, ("schema_version",))),
            ("initialize", schema.initialize),
        )
        for name, read in reads:
            world = self._alone(self.database, name)

            with mock.patch("sqlite3.connect", wraps=sqlite3.connect) as connect:
                read(world)

            modes = [call.args[0].rpartition("?")[2] for call in connect.call_args_list]
            self.assertEqual(modes, ["mode=rw"], name)

    def test_the_address_for_reading_never_makes_the_file(self):
        missing = self.root / "missing.sqlite3"

        with self.assertRaises(sqlite3.OperationalError):
            sqlite3.connect(reading_uri(missing), uri=True).close()

        self.assertFalse(missing.exists())

    def test_reading_sees_what_is_committed_after_the_address_was_chosen(self):
        self._fold_the_log()
        world = self._alone(self.database, "shared")
        uri = reading_uri(world)

        with closing(sqlite3.connect(world)) as writer:
            with writer:
                writer.execute("INSERT INTO meta(key,value) VALUES('later','yes')")
            with closing(sqlite3.connect(uri, uri=True)) as reader:
                row = reader.execute("SELECT value FROM meta WHERE key='later'").fetchone()

        self.assertEqual(row, ("yes",))

    def _linked(self, target: Path) -> tuple[config.SQLitePaths, Path]:
        """A world in the list that is a link to a database elsewhere."""

        paths = config.SQLitePaths.from_data_directory(self.root / "data")
        paths.worlds.mkdir(parents=True)
        link = paths.worlds / f"{'a' * 32}.sqlite3"
        try:
            os.symlink(target, link)
        except OSError:
            self.skipTest("cannot create a file symlink on this machine")
        return paths, link

    def _read_every_way(self, paths: config.SQLitePaths, link: Path) -> None:
        # Whether a read-only connection can read a world with a journal depends on SQLite.
        with suppress(sqlite3.Error):
            world_catalog.list_worlds(paths=paths)
        with suppress(sqlite3.Error):
            listed_meta(link, ("schema_version",))
        with suppress(sqlite3.Error):
            schema.initialize(link)

    def _stopped_with_a_log(self) -> tuple[Path, Path]:
        """A database and its pending log, as a writer that was stopped leaves them."""

        folder = self.root / "stopped"
        folder.mkdir()
        world = folder / "world.sqlite3"
        log = folder / "world.sqlite3-wal"
        with closing(sqlite3.connect(self.database)) as writer:
            writer.execute("PRAGMA wal_autocheckpoint=0")
            with writer:
                writer.execute("INSERT INTO meta(key,value) VALUES('only_in_log','yes')")
            shutil.copyfile(self.database, world)
            shutil.copyfile(f"{self.database}-wal", log)
        return world, log

    def test_reading_a_linked_world_leaves_the_log_beside_its_target(self):
        world, log = self._stopped_with_a_log()
        paths, link = self._linked(world)
        before = _digests(world, log)

        self.assertTrue(has_log(link))
        self._read_every_way(paths, link)

        self.assertEqual(_digests(world, log), before)

    def test_reading_a_linked_world_leaves_the_journal_beside_its_target(self):
        self._fold_the_log()
        world = self._alone(self.database, "target")
        journal = world.with_name(f"{world.name}-journal")
        journal.write_bytes(b"J: an open rollback journal. " * 40)
        paths, link = self._linked(world)
        before = _digests(world, journal)

        self._read_every_way(paths, link)

        self.assertEqual(_digests(world, journal), before)

    def test_a_log_or_journal_beside_the_link_keeps_the_read_read_only(self):
        self._fold_the_log()
        _, link = self._linked(self._alone(self.database, "target"))
        for suffix in ("-wal", "-journal"):
            with self.subTest(suffix=suffix):
                sidecar = Path(f"{link}{suffix}")
                sidecar.write_bytes(b"left beside the link")

                self.assertEqual(reading_uri(link).rpartition("?")[2], "mode=ro")
                self.assertEqual(has_log(link), suffix == "-wal")

                sidecar.unlink()

    def test_reading_leaves_a_pending_log_out_of_the_file(self):
        world, log = self._stopped_with_a_log()
        before = _digests(world, log)

        self.assertEqual(listed_meta(world, ("only_in_log",)), {"only_in_log": "yes"})
        self.assertFalse(schema.initialize(world))

        self.assertEqual(_digests(world, log), before)

    def test_listing_leaves_a_journal_beside_a_world_where_it_is(self):
        self._fold_the_log()
        world = self._alone(self.database, "journal")
        journal = world.with_name(f"{world.name}-journal")
        journal.write_bytes(b"J: an open rollback journal. " * 40)
        before = _digests(world, journal)

        # Whether a read-only connection can read such a world depends on the SQLite version.
        with suppress(sqlite3.Error):
            listed_meta(world, ("schema_version",))

        self.assertEqual(_digests(world, journal), before)


if __name__ == "__main__":
    unittest.main()
