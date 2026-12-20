"""The name a world's origin is stored under is part of the files on disk (T-431).

A world made from the example world carries `origin = example` in its `meta` for good (D-127).
Renaming the key or the value would leave every such world on disk looking like the author's own,
so the stored names are pinned here against a real database, not only against the constants.
"""

from __future__ import annotations

import contextlib
import sqlite3
import tempfile
import unittest
from pathlib import Path

import _isolation  # noqa: F401

from quiltor.infrastructure.persistence.sqlite import config, world_catalog


class StoredOriginNameTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.paths = config.SQLitePaths.from_data_directory(Path(self.temp.name))

    def test_the_constants_are_the_names_older_databases_carry(self) -> None:
        self.assertEqual(config.ORIGIN_KEY, "origin")
        self.assertEqual(config.EXAMPLE_ORIGIN, "example")
        self.assertEqual(world_catalog.ORIGIN_KEY, "origin")
        self.assertEqual(world_catalog.EXAMPLE_ORIGIN, "example")

    def test_a_preview_stores_its_origin_under_that_name(self) -> None:
        world = world_catalog.create_world("Atlas", "", "alice", paths=self.paths, preview=True)
        database = world_catalog.world_db_path(world["id"], paths=self.paths)
        with contextlib.closing(sqlite3.connect(database)) as connection:
            stored = connection.execute("SELECT value FROM meta WHERE key='origin'").fetchone()
        self.assertEqual(stored[0] if stored else None, "example")

    def test_an_origin_written_by_an_older_version_is_read(self) -> None:
        world = world_catalog.create_world("Atlas", "", "alice", paths=self.paths)
        database = world_catalog.world_db_path(world["id"], paths=self.paths)
        with contextlib.closing(sqlite3.connect(database)) as connection:
            connection.execute("INSERT OR REPLACE INTO meta(key,value) VALUES('origin','example')")
            connection.commit()
        listed = world_catalog.list_worlds("alice", paths=self.paths)
        self.assertEqual([w.get("origin") for w in listed], ["example"])

    def test_a_world_of_the_author_has_no_origin(self) -> None:
        world_catalog.create_world("Atlas", "", "alice", paths=self.paths)
        self.assertEqual(
            [w.get("origin") for w in world_catalog.list_worlds("alice", paths=self.paths)], [None]
        )


if __name__ == "__main__":
    unittest.main()
