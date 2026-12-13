"""T-441: a permanent removal takes along what an unfinished restore left, and nothing else.

v3.26.2 staged a restore beside its targets (`.quiltor-restore-stage-*`, `.quiltor-restore-backup-*`
in `worlds/`, `data/manuscripts/` and `data/profiles/`), and today's restoring sets logs aside
(`<id>.sqlite3-wal.orphan-<moment>`). The leftovers here are built the way those writers build them:
mirrors and staged databases are blobs of the world's history, and the set-aside database is the
live file, whose rows match the "Before restore" snapshot in other bytes (F-441-2). The world's
own history is real: `SnapshotStore.commit`.
"""

from __future__ import annotations

import contextlib
import errno
import logging
import os
import shutil
import sqlite3
import tempfile
import unittest
import zlib
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.application.backup_manifest import validate_manifest
from quiltor.application.backups.ports import SnapshotKind
from quiltor.infrastructure.backup.snapshots import SnapshotStore
from quiltor.infrastructure.persistence.sqlite import (
    config,
    restore_leftovers,
    world_catalog,
    world_purge,
)
from quiltor.infrastructure.persistence.sqlite.purge_mark import PURGE_STARTED_KEY
from tests.python.test_audit268_backupserver_storage import make_directory_link
from tests.python.test_example_world_preview import _Server

OWNER = "sub-ada"
STAMP = "20261201-101112-123456"
LOG = "quiltor.infrastructure.persistence.sqlite.restore_leftovers"


def _meta(path: Path, key: str) -> str | None:
    with contextlib.closing(sqlite3.connect(path)) as database:
        row = database.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
    return row[0] if row else None


def _no_rmtree(path) -> None:
    raise AssertionError(f"an empty leftover is removed folder by folder: {path}")


def _raises(error: Exception):
    def action(path) -> None:
        raise error

    return action


class LeftoverCase(unittest.TestCase):
    def setUp(self) -> None:
        restore_leftovers.forget_for_tests()
        self.addCleanup(restore_leftovers.forget_for_tests)
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.paths = config.SQLitePaths.from_data_directory(self.root)
        self.store = SnapshotStore(self.paths.data / "history")
        self.counter = 0

    # ------------------------------------------------------------------ the world and its history

    def world(self, title: str = "Der Hafen", chapter: str | None = None) -> str:
        world_id = world_catalog.create_world(title, "", owner_sub=OWNER, paths=self.paths)["id"]
        self.mirror(world_id, chapter or f"Der Morgen lag still über {title}.")
        self.snapshot(world_id, "Before restore", "before-restore")
        return world_id

    def database(self, world_id: str) -> Path:
        return world_catalog.world_db_path(world_id, paths=self.paths)

    def mirror(self, world_id: str, text: str) -> None:
        for name in ("manuscripts", "profiles"):
            folder = self.paths.data / name / world_id
            folder.mkdir(parents=True, exist_ok=True)
            (folder / "01 - Kapitel.md").write_text(text, encoding="utf-8")

    def context(self, world_id: str):
        return self.store.context(
            world_id,
            "",
            self.database(world_id),
            self.paths.data / "manuscripts" / world_id,
            self.paths.data / "profiles" / world_id,
        )

    def snapshot(self, world_id: str, message: str, kind: SnapshotKind) -> None:
        self.store.commit(self.context(world_id), message, push=False, kind=kind)

    def blob_bytes(self, world_id: str, logical: str) -> bytes:
        entry = self.store.entries(self.context(world_id))[-1]
        records = validate_manifest(entry, expected_world=world_id).files
        digest = next(r.digest for r in records if r.logical_path == logical)
        blob = self.paths.data / "history" / world_id / "blobs" / digest[:2] / digest[2:]
        return zlib.decompress(blob.read_bytes())

    # ------------------------------------------------------------------ leftovers as v3.26.2 left them

    def name(self, kind: str) -> str:
        self.counter += 1
        return f".quiltor-restore-{kind}-{self.counter:08d}"

    def staged_database(self, world_id: str) -> Path:
        path = self.paths.worlds / self.name("stage")
        path.write_bytes(self.blob_bytes(world_id, "world.sqlite3"))
        return path

    def set_aside_database(self, world_id: str) -> Path:
        """The live file, moved aside: same rows as the "Before restore" snapshot, other bytes."""
        path = self.paths.worlds / self.name("backup")
        shutil.copyfile(self.database(world_id), path)
        blob = self.blob_bytes(world_id, "world.sqlite3")
        self.assertNotEqual(path.read_bytes(), blob, "the leftover must not be a blob here")
        return path

    def mirror_leftover(self, world_id: str, kind: str, place: str = "manuscripts") -> Path:
        folder = self.paths.data / place / self.name(kind)
        shutil.copytree(self.paths.data / place / world_id, folder)
        return folder

    def all_leftovers(self, world_id: str) -> list[Path]:
        return [
            self.staged_database(world_id),
            self.set_aside_database(world_id),
            self.mirror_leftover(world_id, "stage"),
            self.mirror_leftover(world_id, "backup"),
            self.mirror_leftover(world_id, "stage", "profiles"),
            self.mirror_leftover(world_id, "backup", "profiles"),
        ]

    def purge(self, world_id: str, **kwargs) -> bool:
        if not world_catalog._is_trashed(self.database(world_id)):
            world_catalog.delete_world(world_id, OWNER, paths=self.paths)
        return world_catalog.purge_world(world_id, OWNER, paths=self.paths, **kwargs)


class RestoreLeftoverTests(LeftoverCase):
    def test_every_leftover_of_the_world_goes_with_it(self) -> None:
        world_id = self.world()
        leftovers = self.all_leftovers(world_id)
        # An operating system's own file in a mirror does not keep the leftover (F-441-3).
        (leftovers[3] / ".DS_Store").write_bytes(b"\x00\x00\x00\x01Bud1")
        (leftovers[2] / "Thumbs.db").write_bytes(b"thumbs")
        self.assertTrue(self.purge(world_id))
        self.assertEqual([path for path in leftovers if path.exists()], [])
        self.assertFalse(self.database(world_id).exists())

    def test_the_set_aside_database_goes_by_its_rows(self) -> None:
        world_id = self.world()
        leftover = self.set_aside_database(world_id)
        self.assertTrue(self.purge(world_id))
        self.assertFalse(leftover.exists())

    def test_comparing_rows_puts_no_copy_of_a_world_into_the_system_temp(self) -> None:
        # F-441-7: an interrupted comparison must not leave a whole world database behind.
        world_id = self.world()
        leftover = self.set_aside_database(world_id)
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        created: list[str] = []
        real = tempfile.mkdtemp

        def watched(*args, **kwargs) -> str:
            folder = real(*args, **kwargs)
            created.append(Path(folder).name)
            return folder

        with (
            patch.object(tempfile, "tempdir", temp.name),
            patch.object(tempfile, "mkdtemp", watched),
        ):
            self.assertTrue(self.purge(world_id))
        self.assertFalse(leftover.exists())
        self.assertEqual([name for name in created if name.startswith("quiltor-leftover-")], [])
        self.assertEqual(list(Path(temp.name).glob("quiltor-leftover-*")), [])

    def test_a_set_aside_database_with_other_rows_stays(self) -> None:
        world_id = self.world()
        leftover = self.set_aside_database(world_id)
        with contextlib.closing(sqlite3.connect(leftover)) as database:
            database.execute("UPDATE chapters SET body='nur hier'")
            database.commit()
        with self.assertLogs(LOG, logging.WARNING):
            self.purge(world_id)
        self.assertTrue(leftover.exists())

    def test_a_set_aside_database_two_worlds_share_stays(self) -> None:
        mine = self.world("Der Hafen")
        twin = world_catalog.create_world("Zwilling", "", owner_sub=OWNER, paths=self.paths)["id"]
        shutil.copyfile(self.database(mine), self.database(twin))
        self.mirror(twin, "Ein anderer Spiegel.")
        self.snapshot(twin, "Before restore", "before-restore")
        leftover = self.set_aside_database(mine)
        with self.assertLogs(LOG, logging.WARNING):
            self.purge(mine)
        self.assertTrue(leftover.exists())

    def test_a_database_matching_only_an_ordinary_snapshot_goes(self) -> None:
        # F-441-6: v3.26.2 wrote no "Before restore" when nothing had changed since the last
        # snapshot; the set-aside database then has the rows of that ordinary one.
        world_id = world_catalog.create_world("Ohne", "", owner_sub=OWNER, paths=self.paths)["id"]
        self.mirror(world_id, "Text")
        self.snapshot(world_id, "Von Hand", "manual")
        leftover = self.paths.worlds / self.name("backup")
        shutil.copyfile(self.database(world_id), leftover)
        self.assertTrue(self.purge(world_id))
        self.assertFalse(leftover.exists())

    def test_an_unchanged_world_whose_before_restore_was_skipped_loses_its_database(self) -> None:
        # The Critic's probe: a snapshot, then a restore with nothing changed, so the
        # "Before restore" commit creates no entry and the leftover matches the older snapshot.
        world_id = world_catalog.create_world("Still", "", owner_sub=OWNER, paths=self.paths)["id"]
        self.mirror(world_id, "Der Morgen lag still. Dann kam Wind.")
        self.snapshot(world_id, "Von Hand", "manual")
        before = len(self.store.entries(self.context(world_id)))
        self.snapshot(world_id, "Before restore", "before-restore")
        self.assertEqual(len(self.store.entries(self.context(world_id))), before)
        leftover = self.set_aside_database(world_id)
        self.assertTrue(self.purge(world_id))
        self.assertFalse(leftover.exists())

    def test_a_database_matching_an_older_snapshot_goes(self) -> None:
        world_id = self.world()
        leftover = self.paths.worlds / self.name("backup")
        shutil.copyfile(self.database(world_id), leftover)
        with contextlib.closing(sqlite3.connect(self.database(world_id))) as database:
            database.execute("UPDATE chapters SET body='später'")
            database.commit()
        self.snapshot(world_id, "Von Hand", "manual")
        self.assertTrue(self.purge(world_id))
        self.assertFalse(leftover.exists())

    def test_the_leftovers_of_another_world_stay(self) -> None:
        mine = self.world("Der Hafen")
        other = self.world("Die Werft")
        theirs = self.all_leftovers(other)
        with self.assertLogs(LOG, logging.WARNING):
            self.purge(mine)
        self.assertEqual([path for path in theirs if not path.exists()], [])

    def test_a_leftover_two_worlds_share_stays(self) -> None:
        same = "Der Morgen lag still über dem Hafen."
        mine = self.world("Der Hafen", same)
        self.world("Die Kopie", same)
        shared = self.mirror_leftover(mine, "stage")
        self.purge(mine)
        self.assertTrue(shared.exists())

    def test_a_leftover_folder_with_a_file_of_no_world_stays_whole(self) -> None:
        world_id = self.world()
        folder = self.mirror_leftover(world_id, "backup")
        (folder / "notiz.txt").write_text("fremd", encoding="utf-8")
        self.purge(world_id)
        self.assertEqual(sorted(p.name for p in folder.iterdir()), ["01 - Kapitel.md", "notiz.txt"])

    def test_a_leftover_folder_of_system_files_alone_stays(self) -> None:
        world_id = self.world()
        folder = self.paths.data / "manuscripts" / self.name("backup")
        folder.mkdir()
        (folder / ".DS_Store").write_bytes(b"x")
        self.purge(world_id)
        self.assertTrue(folder.exists())

    def test_a_link_is_never_followed(self) -> None:
        world_id = self.world()
        target = self.root / "elsewhere"
        shutil.copytree(self.paths.data / "manuscripts" / world_id, target)
        link = self.paths.data / "manuscripts" / self.name("stage")
        make_directory_link(self, link, target)
        inner = self.mirror_leftover(world_id, "backup")
        make_directory_link(self, inner / "inside", target)
        self.purge(world_id)
        self.assertTrue((target / "01 - Kapitel.md").exists())
        self.assertTrue(inner.exists())

    def test_a_leftover_that_is_a_link_is_not_even_read(self) -> None:
        # Nothing behind a link or junction is opened, not only nothing removed.
        world_id = self.world()
        target = self.root / "elsewhere"
        shutil.copytree(self.paths.data / "manuscripts" / world_id, target)
        make_directory_link(self, self.paths.data / "manuscripts" / self.name("stage"), target)
        opened: list[Path] = []
        real = restore_leftovers._content_digest

        def watched(path: Path, info: os.stat_result) -> str:
            opened.append(path)
            return real(path, info)

        with patch.object(restore_leftovers, "_content_digest", watched):
            self.purge(world_id)
        self.assertEqual([path for path in opened if "stage" in str(path)], [])
        self.assertTrue((target / "01 - Kapitel.md").exists())

    def test_a_link_put_in_place_before_the_removal_is_not_followed(self) -> None:
        world_id = self.world()
        folder = self.mirror_leftover(world_id, "stage")
        target = self.root / "elsewhere"
        shutil.copytree(folder, target)
        real_owner = restore_leftovers._owner

        def swap(paths, leftover, world):
            found = real_owner(paths, leftover, world)
            if leftover.path == folder:
                shutil.rmtree(folder)
                make_directory_link(self, folder, target)
            return found

        with patch.object(restore_leftovers, "_owner", swap):
            self.purge(world_id)
        self.assertTrue((target / "01 - Kapitel.md").exists())

    def test_an_empty_leftover_folder_goes(self) -> None:
        world_id = self.world()
        folder = self.paths.data / "profiles" / self.name("stage")
        (folder / "leer" / "tiefer").mkdir(parents=True)
        self.purge(world_id)
        self.assertFalse(folder.exists())

    def test_the_empty_folder_is_removed_folder_by_folder(self) -> None:
        world_id = self.world()
        folder = self.paths.data / "profiles" / self.name("stage")
        (folder / "leer").mkdir(parents=True)
        with patch.object(restore_leftovers, "shutil", SimpleNamespace(rmtree=_no_rmtree)):
            self.purge(world_id)
        self.assertFalse(folder.exists())

    def test_a_leftover_that_cannot_go_stops_before_the_history(self) -> None:
        world_id = self.world()
        leftovers = self.all_leftovers(world_id)
        held = PermissionError(errno.EACCES, "held")
        with (
            patch.object(world_catalog, "_REMOVE_RETRY_DELAYS", ()),
            patch.object(restore_leftovers, "shutil", SimpleNamespace(rmtree=_raises(held))),
            self.assertRaises(OSError) as raised,
        ):
            self.purge(world_id)
        self.assertEqual(raised.exception.errno, errno.EBUSY)
        self.assertTrue((self.paths.data / "history" / world_id).exists())
        self.assertTrue(self.database(world_id).exists())
        # The files before it went, so the mark stays: a removal has begun.
        self.assertIsNotNone(_meta(self.database(world_id), PURGE_STARTED_KEY))
        self.assertTrue(self.purge(world_id))
        self.assertEqual([path for path in leftovers if path.exists()], [])

    def test_a_first_leftover_that_cannot_go_takes_a_fresh_mark_back(self) -> None:
        world_id = self.world()
        self.mirror_leftover(world_id, "stage")
        held = PermissionError(errno.EACCES, "held")
        with (
            patch.object(world_catalog, "_REMOVE_RETRY_DELAYS", ()),
            patch.object(restore_leftovers, "shutil", SimpleNamespace(rmtree=_raises(held))),
            self.assertRaises(OSError),
        ):
            self.purge(world_id)
        self.assertIsNone(_meta(self.database(world_id), PURGE_STARTED_KEY))

    def test_a_removal_that_stopped_halfway_finishes(self) -> None:
        world_id = self.world()
        folder = self.mirror_leftover(world_id, "backup")
        (folder / "02 - Zweites.md").write_bytes((folder / "01 - Kapitel.md").read_bytes())
        (folder / "01 - Kapitel.md").unlink()
        self.purge(world_id)
        self.assertFalse(folder.exists())

    def test_a_leftover_is_read_once_per_process(self) -> None:
        first = self.world("Der Hafen")
        second = self.world("Die Werft")
        third = self.world("Das Dorf")
        foreign = self.set_aside_database(third)
        with contextlib.closing(sqlite3.connect(foreign)) as database:
            database.execute("UPDATE chapters SET body='nur hier'")
            database.commit()
        real = restore_leftovers._row_digest_of
        read: list[Path] = []

        def counted(path: Path):
            read.append(path)
            return real(path)

        with (
            patch.object(restore_leftovers, "_row_digest_of", counted),
            self.assertLogs(LOG, logging.WARNING) as logged,
        ):
            self.purge(first)
            self.purge(second)
        self.assertEqual(read.count(foreign), 1)
        self.assertEqual(len([line for line in logged.output if str(foreign) in line]), 1)


class RestoreOrphanTests(LeftoverCase):
    def orphans(self, world_id: str) -> list[Path]:
        names = [
            f"{world_id}.sqlite3-wal.orphan-{STAMP}",
            f"{world_id}.sqlite3-journal.orphan-{STAMP}",
            f".{world_id}.importing.sqlite3",
            f".{world_id}.{'ab' * 16}.importing.sqlite3",
            f".{world_id}.{'ab' * 16}.importing.sqlite3-wal",
        ]
        for name in names:
            (self.paths.worlds / name).write_bytes(b"der Text")
        return [self.paths.worlds / name for name in names]

    def test_the_set_aside_logs_and_imports_go_with_the_world(self) -> None:
        world_id = self.world()
        other = "f" * 32
        mine, theirs = self.orphans(world_id), self.orphans(other)
        self.assertTrue(self.purge(world_id))
        self.assertEqual([path for path in mine if path.exists()], [])
        self.assertEqual([path for path in theirs if not path.exists()], [])

    def test_a_discarded_preview_takes_them_too(self) -> None:
        world_id = self.world()
        mine = self.orphans(world_id)
        world_catalog._remove_world_files(world_id, self.database(world_id), paths=self.paths)
        self.assertEqual([path for path in mine if path.exists()], [])


class TrashEntryTests(LeftoverCase):
    """D-410: a late permanent removal meets only the trash entry it was asked for."""

    def trashed(self) -> tuple[str, str]:
        world_id = self.world()
        world_catalog.delete_world(world_id, OWNER, paths=self.paths)
        return world_id, _meta(self.database(world_id), "deleted_at") or ""

    def test_a_late_request_leaves_a_newer_trash_entry_alone(self) -> None:
        world_id, first = self.trashed()
        world_catalog.restore_world(world_id, OWNER, paths=self.paths)
        world_catalog.delete_world(world_id, OWNER, paths=self.paths)
        self.assertNotEqual(_meta(self.database(world_id), "deleted_at"), first)
        self.assertFalse(
            world_catalog.purge_world(world_id, OWNER, paths=self.paths, deleted_at=first)
        )
        self.assertTrue(self.database(world_id).exists())
        self.assertIsNone(_meta(self.database(world_id), PURGE_STARTED_KEY))

    def test_a_late_request_for_a_restored_world_changes_nothing(self) -> None:
        world_id, first = self.trashed()
        world_catalog.restore_world(world_id, OWNER, paths=self.paths)
        self.assertFalse(
            world_catalog.purge_world(world_id, OWNER, paths=self.paths, deleted_at=first)
        )
        self.assertTrue(self.database(world_id).exists())

    def test_the_entry_asked_for_goes(self) -> None:
        world_id, first = self.trashed()
        self.assertTrue(
            world_catalog.purge_world(world_id, OWNER, paths=self.paths, deleted_at=first)
        )
        self.assertFalse(self.database(world_id).exists())

    def test_without_an_entry_any_trash_entry_goes(self) -> None:
        world_id, _ = self.trashed()
        self.assertTrue(world_catalog.purge_world(world_id, OWNER, paths=self.paths, deleted_at=""))
        self.assertFalse(self.database(world_id).exists())

    def test_the_trash_entry_is_read_under_the_write_lock(self) -> None:
        # F-441-4: between reading the entry and setting the mark, no restore may come in.
        world_id, first = self.trashed()
        database = self.database(world_id)
        attempts: list[str] = []
        real = world_purge.purge_marker_fits

        def restore_meanwhile(*args):
            with contextlib.closing(sqlite3.connect(database, timeout=0)) as other:
                try:
                    other.execute("DELETE FROM meta WHERE key='deleted_at'")
                    other.commit()
                    attempts.append("restored")
                except sqlite3.OperationalError:
                    attempts.append("locked")
            return real(*args)

        with patch.object(world_purge, "purge_marker_fits", restore_meanwhile):
            with contextlib.suppress(OSError):
                world_catalog.purge_world(world_id, OWNER, paths=self.paths, deleted_at=first)
        self.assertEqual(attempts[0], "locked")


class TrashEntryRouteTests(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.server = _Server(Path(temporary.name))
        self.addCleanup(self.server.close)

    def post(self, path: str, payload: dict) -> dict:
        status, body, _ = self.server.json("POST", path, payload)
        self.assertEqual(status, 200, body)
        return body

    def test_the_route_passes_the_trash_entry_on(self) -> None:
        world_id = self.post("/api/worlds/create", {"title": "Der Hafen", "backupUrl": ""})[
            "world"
        ]["id"]
        self.post("/api/worlds/delete", {"id": world_id})
        first = self.trash_entry(world_id)
        self.post("/api/worlds/restore", {"id": world_id})
        self.post("/api/worlds/delete", {"id": world_id})
        self.assertEqual(
            self.post("/api/worlds/purge", {"id": world_id, "deletedAt": first}),
            {"ok": True, "already": True},
        )
        self.assertEqual(self.trash_ids(), [world_id])
        self.assertEqual(
            self.post(
                "/api/worlds/purge", {"id": world_id, "deletedAt": self.trash_entry(world_id)}
            ),
            {"ok": True},
        )
        self.assertEqual(self.trash_ids(), [])

    def trash(self) -> list[dict]:
        status, body, _ = self.server.json("GET", "/api/worlds/trash")
        self.assertEqual(status, 200, body)
        return body["worlds"]

    def trash_ids(self) -> list[str]:
        return [world["id"] for world in self.trash()]

    def trash_entry(self, world_id: str) -> str:
        return next(world["deletedAt"] for world in self.trash() if world["id"] == world_id)


if __name__ == "__main__":
    unittest.main()
