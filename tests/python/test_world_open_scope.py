"""Opening a world reads that world only, however many others there are (T-552)."""

from __future__ import annotations

import tempfile
import unittest
from collections.abc import Callable
from pathlib import Path
from typing import Any
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.infrastructure.persistence.adapters.worlds import SQLiteWorldRepository
from quiltor.infrastructure.persistence.sqlite import config, world_catalog

OWNER = config.LOCAL_OWNER


class OpeningReadsOneWorld(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.paths = config.SQLitePaths.from_data_directory(Path(temp.name))
        self.repository = SQLiteWorldRepository(self.paths)
        for number in range(3):
            self.repository.create(f"Fremd {number}", "", "another-account")

    def _listed_during(self, action: Callable[[], Any]) -> set[str]:
        read: set[str] = set()
        real = world_catalog.listed_meta

        def listed(path: Path, *args: Any, **options: Any) -> Any:
            read.add(path.stem)
            return real(path, *args, **options)

        with patch.object(world_catalog, "listed_meta", listed):
            action()
        return read

    def test_opening_a_world_reads_no_other_world(self) -> None:
        mine = self.repository.create("Meine", "", OWNER).id

        read = self._listed_during(lambda: self.repository.open(mine, OWNER))

        self.assertEqual(read, {mine})

    def test_a_promoted_preview_is_looked_up_among_its_owners_worlds_only_once(self) -> None:
        preview = self.repository.create_preview("Beispiel", OWNER).id
        calls: list[frozenset[str] | None] = []
        real = world_catalog.list_worlds

        def listing(*args: Any, **options: Any) -> Any:
            calls.append(options.get("only"))
            return real(*args, **options)

        with patch.object(world_catalog, "list_worlds", listing):
            # The catalog's own call: the adapter looks the world up once more afterwards.
            world_catalog.finish_promotion(preview, paths=self.paths)

        # The two readings of the taken titles need every world; the record at the end does not.
        self.assertEqual(calls[-1], frozenset({preview}))
