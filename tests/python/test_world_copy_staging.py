"""A pull, a new version and a chapter read that end hard leave no world copy behind (T-600)."""

from __future__ import annotations

import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import closing
from pathlib import Path
from typing import Any, NoReturn
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.application.synchronization.use_cases import SynchronizationUseCases
from quiltor.infrastructure.backup import SnapshotStore
from quiltor.infrastructure.backup import snapshots as snapshots_module
from quiltor.infrastructure.persistence.adapters.documents import SQLiteDocumentRepository
from quiltor.infrastructure.platform.restore_staging import (
    COPY_PREFIX,
    MARKER,
    MIN_AGE_SECONDS,
    UNMARKED_MIN_AGE_SECONDS,
    sweep_restore_staging,
)

ROOT = Path(__file__).resolve().parents[2]
ENDPOINT = "https://cloud.test"


def _end() -> NoReturn:
    os._exit(9)  # the way a killed process ends: no cleanup runs


def context_of(store: SnapshotStore, home: Path) -> Any:
    return store.context(
        "harbour", ENDPOINT, home / "world.sqlite3", home / "manuscripts", home / "profiles"
    )


def hard_end(operation: str, home: Path) -> None:
    """Run `operation` on a real world and end the process while its copy is in the temp."""
    documents = SQLiteDocumentRepository()
    with closing(sqlite3.connect(home / "world.sqlite3")) as database, database:
        database.execute("CREATE TABLE chapters (id TEXT, body TEXT)")
        database.execute("INSERT INTO chapters VALUES ('c1', 'private text')")
    store = SnapshotStore(home / "history", check_copy=lambda _copy: _end())
    context = context_of(store, home)
    if operation == "version":
        store.commit(context, "version", push=False)
        return
    store = SnapshotStore(home / "history")
    store.commit(context, "version", push=False)
    (entry,) = store.entries(context)
    if operation == "chapter":
        real_connect = sqlite3.connect

        def connect(target: Any, *args: Any, **options: Any) -> Any:
            if "immutable=1" in str(target):
                _end()
            return real_connect(target, *args, **options)

        with patch.object(snapshots_module.sqlite3, "connect", connect):
            store.chapter_comparison(context, entry["id"], "c1")
        return
    remote = MagicMock()
    remote.account.return_value = {"accountId": "a", "access": "read-write"}
    remote.sync_head.return_value = {"generation": 1, "snapshotId": entry["id"]}
    remote.snapshots.return_value = [entry]
    remote.fetch_blob.side_effect = lambda _context, digest, _auth: store._read_blob(
        context, digest
    )
    worlds = MagicMock()
    worlds.open.return_value.summary.backup_url = ENDPOINT
    service = SynchronizationUseCases(worlds, documents, store, remote, MagicMock())
    with patch.object(documents, "migrate", lambda _database: _end()):
        service.preview(context, "owner", MagicMock())


class WorldCopyStagingTests(unittest.TestCase):
    def setUp(self) -> None:
        # Only this test's own folders are ever swept, never the real system temp.
        self.base = Path(tempfile.mkdtemp(prefix="quiltor-test-600-")).resolve()
        self.addCleanup(shutil.rmtree, self.base, True)
        self.temp = self.base / "temp"
        self.temp.mkdir()

    def age(self, folder: Path, seconds: float = MIN_AGE_SECONDS + 60) -> None:
        then = time.time() - seconds
        os.utime(folder, (then, then))

    def left_by_a_hard_end(self, operation: str) -> list[Path]:
        home = self.base / operation
        home.mkdir()
        done = subprocess.run(
            [sys.executable, "-m", "tests.python.test_world_copy_staging", operation, str(home)],
            env={
                **os.environ,
                "PYTHONPATH": os.pathsep.join([str(ROOT / "src"), str(ROOT / "tests" / "python")]),
                "TMP": str(self.temp),
                "TEMP": str(self.temp),
                "TMPDIR": str(self.temp),
            },
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=False,
            timeout=120,
        )
        self.assertEqual(done.returncode, 9, done.stderr)
        return list(self.temp.iterdir())

    def assert_gone_at_the_next_start(self, operation: str) -> None:
        left = self.left_by_a_hard_end(operation)
        self.assertEqual(len(left), 1, left)
        self.assertTrue(list(left[0].rglob("world.sqlite3")), "the copy was not there yet")
        self.age(left[0])
        sweep_restore_staging(self.temp)
        self.assertEqual(list(self.temp.iterdir()), [])

    def test_a_pull_that_ended_hard_leaves_no_copy_after_the_next_start(self):
        self.assert_gone_at_the_next_start("pull")

    def test_a_version_that_ended_hard_leaves_no_copy_after_the_next_start(self):
        self.assert_gone_at_the_next_start("version")

    def test_a_chapter_read_that_ended_hard_leaves_no_copy_after_the_next_start(self):
        self.assert_gone_at_the_next_start("chapter")

    def test_the_copy_of_a_live_process_stays(self):
        store = SnapshotStore(self.base / "history")
        with patch.object(tempfile, "tempdir", str(self.temp)), store.world_copy_staging() as raw:
            folder = Path(raw)
            self.age(folder, UNMARKED_MIN_AGE_SECONDS + 60)
            swept = sweep_restore_staging(self.temp)
            self.assertEqual((swept.removed, swept.removed_unmarked), ([], []))
            self.assertTrue((folder / MARKER).is_file())

    def test_an_old_copy_folder_without_a_valid_marker_stays(self):
        # No version left one unmarked, so it may be a copy a person made (F-600-1).
        for name, marker in (("unmarked", None), ("damaged", "not json")):
            folder = self.temp / f"{COPY_PREFIX}{name}"
            folder.mkdir()
            (folder / "world.sqlite3").write_bytes(b"precious")
            if marker is not None:
                (folder / MARKER).write_text(marker, encoding="utf-8")
            self.age(folder, UNMARKED_MIN_AGE_SECONDS + 60)
        swept = sweep_restore_staging(self.temp, alive=lambda _owner: False)
        self.assertEqual((swept.removed, swept.removed_unmarked), ([], []))
        self.assertEqual(len(list(self.temp.rglob("world.sqlite3"))), 2)

    def copy_folder_without_a_start(self, seconds: float) -> Path:
        # What `restore_staging` writes where the own process start cannot be read (F-600-3).
        folder = self.temp / f"{COPY_PREFIX}nostart"
        folder.mkdir()
        (folder / MARKER).write_text('{"pid": 1, "started": null}', encoding="utf-8")
        (folder / "world.sqlite3").write_bytes(b"private")
        self.age(folder, seconds)
        return folder

    def test_a_copy_folder_whose_marker_names_no_start_goes_after_a_week(self):
        folder = self.copy_folder_without_a_start(UNMARKED_MIN_AGE_SECONDS + 60)
        swept = sweep_restore_staging(self.temp)
        self.assertEqual(swept.removed_unmarked, [folder.name])
        self.assertFalse(folder.exists())

    def test_a_copy_folder_whose_marker_names_no_start_stays_for_a_week(self):
        folder = self.copy_folder_without_a_start(UNMARKED_MIN_AGE_SECONDS - 600)
        swept = sweep_restore_staging(self.temp)
        self.assertEqual((swept.removed, swept.removed_unmarked), ([], []))
        self.assertTrue((folder / "world.sqlite3").is_file())

    def test_a_folder_without_the_quiltor_prefix_stays(self):
        names = ("tmpabc12345", "copy-quiltor-copy-x", "quiltor-copyx", COPY_PREFIX.upper() + "x")
        for name in names:
            folder = self.temp / name
            folder.mkdir()
            (folder / MARKER).write_text('{"pid": 1, "started": "gone"}', encoding="utf-8")
            self.age(folder, UNMARKED_MIN_AGE_SECONDS + 60)
        swept = sweep_restore_staging(self.temp, alive=lambda _owner: False)
        self.assertEqual((swept.removed, swept.removed_unmarked), ([], []))
        self.assertEqual(len(list(self.temp.iterdir())), len(names))


if __name__ == "__main__":
    hard_end(sys.argv[1], Path(sys.argv[2]))
