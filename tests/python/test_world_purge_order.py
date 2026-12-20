"""Purging a world removes its migration copies before its database (T-435).

A migration copy (`<id>.pre-migration-v<n>-<time>.sqlite3`) holds the whole old world, text
included. The database is what marks a world as not yet removed, so it goes last: whatever
stops the purge before the end leaves the world in the trash, where the same call finishes
the job. Removed the other way round, "database gone" read as "everything gone" and the copy
stayed behind with the author's text.
"""

from __future__ import annotations

import contextlib
import errno
import os
import sqlite3
import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.infrastructure.persistence.sqlite import config, schema, world_catalog

_REAL_UNLINK = Path.unlink
STAMP = "pre-migration-v14-20260101-120000-000001"


class WorldPurgeOrderTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.paths = config.SQLitePaths.from_data_directory(Path(self.temp.name))
        self.owner = "sub-ada"

    # ------------------------------------------------------------------ helpers
    def _trashed_world(self, title: str = "Atlas") -> str:
        world = world_catalog.create_world(title, "", owner_sub=self.owner, paths=self.paths)
        world_catalog.delete_world(world["id"], self.owner, paths=self.paths)
        return world["id"]

    def _copy_files(self, world_id: str, stamp: str = STAMP) -> list[Path]:
        """What a migration leaves: the copy and its sidecars, and an interrupted `.tmp`."""
        names = [
            f"{world_id}.{stamp}.sqlite3",
            f"{world_id}.{stamp}.sqlite3-wal",
            f"{world_id}.{stamp}.sqlite3-shm",
            f"{world_id}.{stamp}.sqlite3-journal",
            f"{world_id}.{stamp}.tmp",
            f"{world_id}.{stamp}.tmp-journal",
        ]
        made = []
        for name in names:
            path = self.paths.worlds / name
            path.write_bytes(b"the old text of the world")
            made.append(path)
        return made

    def _left(self, world_id: str) -> list[str]:
        return sorted(p.name for p in self.paths.worlds.glob(f"{world_id}*"))

    def _trash(self) -> list[str]:
        return [
            w["id"] for w in world_catalog.list_worlds(self.owner, paths=self.paths, deleted=True)
        ]

    @contextmanager
    def _held(self, target: Path):
        """`target` is held by another handle: unlinking it is refused until released.

        Windows refuses to delete a file another handle has open, so there a real handle
        does it. Elsewhere opening a file does not block `unlink`, so the refusal is made.
        """
        if os.name == "nt":
            with open(target, "rb"):
                yield
            return
        blocked = {"on": True}

        def unlink(path: Path, missing_ok: bool = False) -> None:
            if blocked["on"] and path == target:
                raise PermissionError(errno.EACCES, "held")
            _REAL_UNLINK(path, missing_ok=missing_ok)

        with patch.object(Path, "unlink", unlink):
            try:
                yield
            finally:
                blocked["on"] = False

    # ------------------------------------------------------------------ the order
    def test_a_copy_that_cannot_be_removed_leaves_the_world_in_the_trash_and_a_repeat_finishes(
        self,
    ) -> None:
        world_id = self._trashed_world()
        copies = self._copy_files(world_id)
        database = world_catalog.world_db_path(world_id, paths=self.paths)
        with self._held(copies[0]), patch("time.sleep"):
            with self.assertRaises(OSError) as raised:
                world_catalog.purge_world(world_id, self.owner, paths=self.paths)
            self.assertEqual(raised.exception.errno, errno.EBUSY)
            # The database is still there, and the world is still in the trash.
            self.assertTrue(database.exists())
            self.assertEqual(self._trash(), [world_id])
        # Released: the same call removes everything.
        self.assertTrue(world_catalog.purge_world(world_id, self.owner, paths=self.paths))
        self.assertEqual(self._left(world_id), [])
        self.assertEqual(self._trash(), [])

    def test_a_stop_after_the_copies_and_before_the_database_can_be_restored_or_purged(
        self,
    ) -> None:
        world_id = self._trashed_world("Der Hafen")
        self._copy_files(world_id)
        database = world_catalog.world_db_path(world_id, paths=self.paths)

        class Stopped(Exception):
            pass

        def unlink(path: Path, missing_ok: bool = False) -> None:
            if path == database:
                raise Stopped
            _REAL_UNLINK(path, missing_ok=missing_ok)

        with patch.object(Path, "unlink", unlink), self.assertRaises(Stopped):
            world_catalog.purge_world(world_id, self.owner, paths=self.paths)
        # The copies are gone, the world and its content are not.
        self.assertEqual([n for n in self._left(world_id) if ".pre-migration-" in n], [])
        self.assertEqual(self._trash(), [world_id])
        # It can still be restored, and what comes back is the world.
        self.assertTrue(world_catalog.restore_world(world_id, self.owner, paths=self.paths))
        listed = world_catalog.list_worlds(self.owner, paths=self.paths)
        self.assertEqual([(w["id"], w["title"]) for w in listed], [(world_id, "Der Hafen")])
        # ... or purged after another trip to the trash.
        world_catalog.delete_world(world_id, self.owner, paths=self.paths)
        self.assertTrue(world_catalog.purge_world(world_id, self.owner, paths=self.paths))
        self.assertEqual(self._left(world_id), [])

    def test_the_purge_finishes_after_a_stop_without_restoring(self) -> None:
        world_id = self._trashed_world()
        self._copy_files(world_id)
        database = world_catalog.world_db_path(world_id, paths=self.paths)

        def unlink(path: Path, missing_ok: bool = False) -> None:
            if path == database:
                raise RuntimeError("stopped")
            _REAL_UNLINK(path, missing_ok=missing_ok)

        with patch.object(Path, "unlink", unlink), self.assertRaises(RuntimeError):
            world_catalog.purge_world(world_id, self.owner, paths=self.paths)
        self.assertTrue(world_catalog.purge_world(world_id, self.owner, paths=self.paths))
        self.assertEqual(self._left(world_id), [])

    # ------------------------------------------------------------------ what goes, what stays
    def test_the_interrupted_temporary_copy_and_its_journals_go_too(self) -> None:
        world_id = self._trashed_world()
        self._copy_files(world_id)
        world_catalog.purge_world(world_id, self.owner, paths=self.paths)
        self.assertEqual(self._left(world_id), [])

    def test_the_copy_of_another_world_stays(self) -> None:
        world_id = self._trashed_world("Eins")
        other = self._trashed_world("Zwei")
        # An id that shares its first 31 characters with the purged one.
        near = world_id[:-1] + ("0" if world_id[-1] != "0" else "1")
        stays = self._copy_files(other) + self._copy_files(near)
        world_catalog.purge_world(world_id, self.owner, paths=self.paths)
        self.assertTrue(all(path.exists() for path in stays))
        self.assertEqual(self._trash(), [other])

    def test_a_file_that_only_looks_like_a_copy_stays(self) -> None:
        world_id = self._trashed_world()
        stays = []
        for name in (
            f"{world_id}.pre-migration-v14-notastamp.sqlite3",
            f"{world_id}.pre-migration-v14-20260101-120000-000001.sqlite3.bak",
            f"{world_id}.pre-migration-v14-20260101-120000-000001.txt",
        ):
            path = self.paths.worlds / name
            path.write_bytes(b"x")
            stays.append(path)
        world_catalog.purge_world(world_id, self.owner, paths=self.paths)
        self.assertTrue(all(path.exists() for path in stays))

    # ------------------------------------------------------------------ the names the migration gives
    def _names_the_migration_really_gives(self, world_id: str) -> list[Path]:
        """Let `schema.initialize` start a migration of this world and keep the names it picks.

        It makes the temporary file and, once that is complete, renames it to the copy. The
        migration is stopped right after it handed out the temporary name, so the names are
        the real ones and nothing here repeats the format.
        """
        database = world_catalog.world_db_path(world_id, paths=self.paths)
        with contextlib.closing(sqlite3.connect(database)) as connection:
            connection.execute(
                "UPDATE meta SET value=? WHERE key='schema_version'",
                (str(schema.SCHEMA_VERSION - 1),),
            )
            connection.commit()
        handed_out: list[Path] = []

        def stop(source: Path, destination: Path) -> None:
            handed_out.append(Path(destination))
            raise RuntimeError("stopped after the names were chosen")

        with patch.object(schema, "_backup_database", stop), self.assertRaises(RuntimeError):
            schema.initialize(database)
        (temporary,) = handed_out
        return [temporary, temporary.with_suffix(".sqlite3")]

    def test_the_pattern_matches_the_names_the_migration_really_gives(self) -> None:
        world_id = self._trashed_world()
        stays = self._copy_files(self._trashed_world("Anderes"))
        files = []
        for base in self._names_the_migration_really_gives(world_id):
            for suffix in ("", "-wal", "-shm", "-journal"):
                path = base.with_name(base.name + suffix)
                path.write_bytes(b"the old text of the world")
                files.append(path)
        self.assertEqual(len({path.name for path in files}), 8)
        world_catalog.purge_world(world_id, self.owner, paths=self.paths)
        self.assertEqual([path.name for path in files if path.exists()], [])
        self.assertTrue(all(path.exists() for path in stays))

    # ------------------------------------------------------------------ the same function elsewhere
    def test_discarding_a_preview_removes_its_copies_and_database(self) -> None:
        world = world_catalog.create_world(
            "Atlas", "", owner_sub=self.owner, paths=self.paths, preview=True
        )
        self._copy_files(world["id"])
        world_catalog.discard_preview_world(world["id"], self.owner, paths=self.paths)
        self.assertEqual(self._left(world["id"]), [])

    def test_deleting_a_preview_removes_its_copies_and_database(self) -> None:
        world = world_catalog.create_world(
            "Atlas", "", owner_sub=self.owner, paths=self.paths, preview=True
        )
        self._copy_files(world["id"])
        self.assertTrue(world_catalog.delete_world(world["id"], self.owner, paths=self.paths))
        self.assertEqual(self._left(world["id"]), [])

    def test_a_preview_with_a_held_copy_keeps_its_database_for_a_retry(self) -> None:
        world = world_catalog.create_world(
            "Atlas", "", owner_sub=self.owner, paths=self.paths, preview=True
        )
        copies = self._copy_files(world["id"])
        database = world_catalog.world_db_path(world["id"], paths=self.paths)
        with self._held(copies[0]), patch("time.sleep"):
            with self.assertRaises(OSError):
                world_catalog.discard_preview_world(world["id"], self.owner, paths=self.paths)
            self.assertTrue(database.exists())
        world_catalog.discard_preview_world(world["id"], self.owner, paths=self.paths)
        self.assertEqual(self._left(world["id"]), [])


if __name__ == "__main__":
    unittest.main()
