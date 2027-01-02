"""What only automatic versions hold does not count for an account, and the number that says
how much that is is never higher than the truth (T-233 R6b): the writers that lower it."""

from __future__ import annotations

import os
import subprocess
import sys
import unittest
from typing import cast
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.application.backup_manifest import SnapshotManifest, manifest_identifier
from quiltor.application.backups.periodic_bytes import PERIODIC_BYTES_NAME, periodic_bytes
from quiltor.bootstrap.web import periodic_allowance
from quiltor.delivery.http import world_quota
from tests.python.test_damaged_world_recovery import TEXT
from tests.python.test_periodic_versions import ROOT, _Case

_OTHER = """
import sys
from pathlib import Path
from quiltor.infrastructure.backup import SnapshotStore
store = SnapshotStore(Path(sys.argv[1]))
context = store.context(sys.argv[2], "", Path("x"), Path("x"), Path("x"))
entry = next(entry for entry in store.entries(context) if entry["id"] == sys.argv[3])
store._count_less(context, entry)
"""


class AllowanceSettingTests(unittest.TestCase):
    def test_a_quarter_of_the_byte_limit_unless_the_operator_says_otherwise(self):
        for environment, hosted, expected in (
            ({}, False, None),
            ({}, True, 512 * 1024 * 1024),
            ({"QUILTOR_MAX_WORLD_BYTES_PER_ACCOUNT": "400"}, True, 100),
            ({"QUILTOR_MAX_PERIODIC_BYTES_PER_ACCOUNT": "0"}, True, 0),
            ({"QUILTOR_MAX_PERIODIC_BYTES_PER_ACCOUNT": "77"}, True, 77),
        ):
            with (
                self.subTest(environment=environment, hosted=hosted),
                patch.dict(os.environ, environment),
            ):
                self.assertEqual(expected, periodic_allowance(hosted))


class AccountBytesTests(_Case):
    def setUp(self) -> None:
        super().setUp()
        for number in range(2):
            self._later(hours=1)
            self._write(f"Stand {number} " * 500)

    def _truth(self) -> int:
        only, sizes = self.store.periodic_holdings(self._context(), self._entries())
        return sum(sizes.get(digest, 0) for digest in set().union(*only.values()))

    def test_the_judgment_leaves_out_what_only_automatic_versions_hold(self):
        self.assertGreater(self._truth(), 0)
        self.assertEqual(self._truth(), periodic_bytes(self.history))
        counted = world_quota._world_bytes(self.app.application, self.world)
        number = self.history / PERIODIC_BYTES_NAME
        size = number.stat().st_size
        number.unlink()
        everything = world_quota._world_bytes(self.app.application, self.world)
        self.assertEqual(self._truth() - size, everything - counted)

    def test_keeping_the_newest_counts_its_blobs_again(self):
        self._write(TEXT)
        self._later(hours=1)
        self._write("neu")
        self._keep_version()
        self.assertLessEqual(periodic_bytes(self.history), self._truth())

    def test_keeping_the_automatic_version_itself_counts_its_blobs_again(self):
        context = self._context()
        newest = self._periodic()[-1]
        before = periodic_bytes(self.history)
        self.store._append_label(context, newest["id"], "automatic")
        self.assertLess(periodic_bytes(self.history), before)
        self.assertLessEqual(periodic_bytes(self.history), self._truth())

    def test_an_entry_with_the_same_files_counts_them_again(self):
        entry = self._periodic()[-1]
        only, _ = self.store.periodic_holdings(self._context(), self._entries())
        self.assertTrue(only[entry["id"]])
        self.store._count_less(self._context(), entry)
        self.assertLessEqual(periodic_bytes(self.history), self._truth())

    def test_an_entry_that_gets_no_label_has_counted_them_again_already(self):
        # An entry without a label is nobody's automatic version: what it names counts from the
        # moment it is in the index, whether or not anything is written after it.
        held = self._periodic()[-1]
        before = periodic_bytes(self.history)
        # The same files under another moment, as a transfer or a copy brings them.
        body = {key: value for key, value in held.items() if key != "id"}
        body["created"] = "2001-01-01T00:00:00"
        other = cast(SnapshotManifest, {**body, "id": manifest_identifier(body, held["format"])})
        self.store._append_entry(self._context(), other)
        self.assertLess(periodic_bytes(self.history), before)
        self.assertLessEqual(periodic_bytes(self.history), self._truth())

    def test_two_writers_that_each_count_less_never_end_above_the_truth(self):
        entry = self._periodic()[-1]
        before = periodic_bytes(self.history)
        self.store._count_less(self._context(), entry)
        self.store._count_less(self._context(), entry)
        self.assertLess(periodic_bytes(self.history), before)
        self.assertLessEqual(periodic_bytes(self.history), self._truth())

    def test_a_number_that_cannot_be_read_counts_everything(self):
        for content in (b"", b"12", b"12\nx\n", b"-1\n"):
            with self.subTest(content=content):
                (self.history / PERIODIC_BYTES_NAME).write_bytes(content)
                self.assertEqual(0, periodic_bytes(self.history))

    def test_a_writer_of_a_second_process_lowers_it_too(self):
        entry = self._periodic()[-1]
        before = periodic_bytes(self.history)
        env = {**os.environ, "PYTHONPATH": str(ROOT / "src")}
        subprocess.run(
            [sys.executable, "-c", _OTHER, str(self.data / "history"), self.world, entry["id"]],
            env=env,
            check=True,
            timeout=60,
        )
        self.assertLess(periodic_bytes(self.history), before)


if __name__ == "__main__":
    unittest.main()
