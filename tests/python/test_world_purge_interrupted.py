"""A permanent removal that stops halfway leaves the world whole, and says so (T-435).

The order of `purge_world`: the world is marked, its write-ahead log is folded into the
database, the folders and the migration copies go, and the database goes last. These tests end
a real process hard (`purge_stop_child.py`, killed by its id) after every step, with and without
the newest text sitting only in the log of a dead process, and then ask what the author would:
is the world in the trash and marked, does it come back with its text, can the removal be
finished.
"""

from __future__ import annotations

import contextlib
import errno
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.application.worlds.types import WorldRestore
from quiltor.infrastructure.persistence.sqlite import config, world_catalog, world_purge
from tests.python.purge_stop_child import STOPS
from tests.python.test_example_world_preview import _Server

OWNER = "sub-ada"
CHILD = Path(__file__).with_name("purge_stop_child.py")
STAMP = "pre-migration-v14-20260101-120000-000001"
OLD = "alter Text"
NEWEST = "neuester Text"
_REAL_UNLINK = Path.unlink
_REAL_OS_UNLINK = os.unlink


def _is_the_held_file(target: Path, path: str | os.PathLike[str], dir_fd: int | None) -> bool:
    """Whether an unlink names `target`: by its full path, or by its name in its own folder.

    `shutil.rmtree` on POSIX removes a file as `os.unlink(name, dir_fd=folder)`. The name alone
    is not enough there: another folder may hold a file of the same name.
    """

    if dir_fd is None:
        return os.path.normcase(os.path.abspath(path)) == os.path.normcase(str(target))
    if Path(path).name != target.name:
        return False
    folder, wanted = os.fstat(dir_fd), os.stat(target.parent)
    return (folder.st_dev, folder.st_ino) == (wanted.st_dev, wanted.st_ino)


def _body(path: Path) -> str:
    with contextlib.closing(sqlite3.connect(path)) as database:
        return database.execute("SELECT body FROM chapters ORDER BY position LIMIT 1").fetchone()[0]


def _quick_check(path: Path) -> str:
    with contextlib.closing(sqlite3.connect(path)) as database:
        return database.execute("PRAGMA quick_check").fetchone()[0]


class WorldCase(unittest.TestCase):
    owner = OWNER

    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.paths = config.SQLitePaths.from_data_directory(self.root)

    def trashed_world(self, *, newest_only_in_the_log: bool = False) -> str:
        """A world in the trash with folders, migration copies and, on request, newer text that
        only a dead process's write-ahead log holds."""
        world = world_catalog.create_world("Der Hafen", "", owner_sub=self.owner, paths=self.paths)
        world_id = world["id"]
        database = world_catalog.world_db_path(world_id, paths=self.paths)
        with contextlib.closing(sqlite3.connect(database)) as connection:
            connection.execute("UPDATE chapters SET body=?", (OLD,))
            connection.commit()
        for parent in (
            self.paths.backups,
            self.paths.data / "history",
            self.paths.data / "manuscripts",
            self.paths.data / "profiles",
        ):
            folder = parent / world_id
            folder.mkdir(parents=True)
            for index in range(3):
                (folder / f"file-{index}").write_text("x")
        for suffix in (".sqlite3", ".sqlite3-wal", ".tmp"):
            (self.paths.worlds / f"{world_id}.{STAMP}{suffix}").write_bytes(b"the old text")
        world_catalog.delete_world(world_id, self.owner, paths=self.paths)
        if newest_only_in_the_log:
            writer = subprocess.Popen(
                [
                    sys.executable,
                    "-c",
                    "import sqlite3,sys,time;"
                    "c=sqlite3.connect(sys.argv[1],isolation_level=None);"
                    "c.execute('PRAGMA wal_autocheckpoint=0');"
                    f"c.execute(\"UPDATE chapters SET body='{NEWEST}'\");"
                    "print('x',flush=True);time.sleep(99)",
                    str(database),
                ],
                stdout=subprocess.PIPE,
                text=True,
            )
            assert writer.stdout is not None
            writer.stdout.readline()
            writer.kill()
            writer.wait()
            writer.stdout.close()
            self.assertTrue(Path(f"{database}-wal").exists())
        return world_id

    def database(self, world_id: str) -> Path:
        return world_catalog.world_db_path(world_id, paths=self.paths)

    def left(self, world_id: str) -> list[str]:
        names = [p.name for p in self.paths.worlds.glob(f"{world_id}*")]
        for parent in (
            self.paths.backups,
            self.paths.data / "history",
            self.paths.data / "manuscripts",
            self.paths.data / "profiles",
        ):
            names += [str(p) for p in (parent / world_id).glob("*")]
        return sorted(names)

    def kept(self, world_id: str) -> list[str]:
        """What a removal that was refused must leave: all but the log files of the database."""
        own_log = (f"{world_id}.sqlite3-wal", f"{world_id}.sqlite3-shm")
        return [name for name in self.left(world_id) if name not in own_log]

    def trash(self) -> list[dict]:
        return world_catalog.list_worlds(self.owner, paths=self.paths, deleted=True)

    def stop_after(self, world_id: str, stop: str) -> None:
        child = subprocess.Popen(
            [sys.executable, str(CHILD), str(self.root), world_id, self.owner, stop],
            stdout=subprocess.PIPE,
            text=True,
        )
        assert child.stdout is not None
        line = child.stdout.readline().strip()
        child.kill()
        child.wait()
        child.stdout.close()
        self.assertEqual(line, "AT", f"the process did not reach {stop}")


class HardStopTests(WorldCase):
    def check(self, *, newest: bool, stop: str) -> None:
        world_id = self.trashed_world(newest_only_in_the_log=newest)
        self.stop_after(world_id, stop)
        if stop == "database":
            self.assertEqual(self.left(world_id), [])
            self.assertEqual(self.trash(), [])
            return
        # In the trash, marked from the mark onward, whole.
        listed = [world for world in self.trash() if world["id"] == world_id]
        self.assertEqual(len(listed), 1)
        self.assertEqual(listed[0].get("purgeStarted", False), stop != "start", stop)
        database = self.database(world_id)
        # Coming back says it was begun, exactly once, and the text is whole and checks out.
        restored = world_catalog.restore_world(world_id, self.owner, paths=self.paths)
        self.assertEqual((bool(restored), restored.purge_interrupted), (True, stop != "start"))
        self.assertFalse(world_catalog.restore_world(world_id, self.owner, paths=self.paths))
        self.assertEqual(_body(database), NEWEST if newest else OLD)
        self.assertEqual(_quick_check(database), "ok")
        with contextlib.closing(sqlite3.connect(database)) as connection:
            marked = connection.execute("SELECT 1 FROM meta WHERE key='purge_started'").fetchone()
        self.assertIsNone(marked)
        self.assertEqual(
            [w["id"] for w in world_catalog.list_worlds(self.owner, paths=self.paths)], [world_id]
        )
        self.assertNotIn("purgeStarted", world_catalog.list_worlds(self.owner, paths=self.paths)[0])
        # Deleting it again and removing it for good clears everything.
        world_catalog.delete_world(world_id, self.owner, paths=self.paths)
        self.assertNotIn("purgeStarted", self.trash()[0])
        self.assertTrue(world_catalog.purge_world(world_id, self.owner, paths=self.paths))
        self.assertEqual(self.left(world_id), [])

    def test_ended_hard_after_every_step_without_a_log_left_behind(self) -> None:
        for stop in STOPS:
            with self.subTest(stop=stop):
                self.check(newest=False, stop=stop)

    def test_ended_hard_after_every_step_with_the_newest_text_only_in_the_log_of_a_dead_process(
        self,
    ) -> None:
        for stop in STOPS:
            with self.subTest(stop=stop):
                self.check(newest=True, stop=stop)

    def test_the_same_call_finishes_what_was_begun(self) -> None:
        for newest in (False, True):
            for stop in ("marker", "folder-half", "folders", "copies", "wal", "shm"):
                with self.subTest(newest=newest, stop=stop):
                    world_id = self.trashed_world(newest_only_in_the_log=newest)
                    self.stop_after(world_id, stop)
                    self.assertTrue(
                        world_catalog.purge_world(world_id, self.owner, paths=self.paths)
                    )
                    self.assertEqual(self.left(world_id), [])
                    self.assertEqual(self.trash(), [])


class NotFinishedTests(WorldCase):
    """What stops the removal without ending the process, and what else may touch the world."""

    @contextlib.contextmanager
    def held(self, target: Path, *, posix: bool = os.name != "nt"):
        """`target` is held by another handle: removing it is refused until released.

        Windows refuses to unlink an open file. POSIX does not, so there the refusal is put
        where a removal really happens: `Path.unlink` for single files, `os.unlink` for what
        `shutil.rmtree` takes out of a folder.
        """
        if not posix:
            with open(target, "rb"):
                yield
            return
        blocked = {"on": True}
        target = target.resolve()

        def unlink(path: Path, missing_ok: bool = False) -> None:
            if blocked["on"] and _is_the_held_file(target, path, None):
                raise PermissionError(errno.EACCES, "held")
            _REAL_UNLINK(path, missing_ok=missing_ok)

        def os_unlink(path, *, dir_fd: int | None = None) -> None:
            if blocked["on"] and _is_the_held_file(target, path, dir_fd):
                raise PermissionError(errno.EACCES, "held")
            _REAL_OS_UNLINK(path, dir_fd=dir_fd)

        with patch.object(Path, "unlink", unlink), patch("os.unlink", os_unlink):
            try:
                yield
            finally:
                blocked["on"] = False

    def test_a_reader_that_keeps_the_log_ends_it_busy_before_anything_is_removed(self) -> None:
        world_id = self.trashed_world(newest_only_in_the_log=True)
        database = self.database(world_id)
        everything = self.kept(world_id)
        reader = sqlite3.connect(database, isolation_level=None)
        reader.execute("BEGIN")
        reader.execute("SELECT * FROM chapters").fetchall()
        waits: list[float] = []
        real_connect = world_purge.connect

        def connect(path=None, **kwargs):
            waits.append(kwargs["timeout"])
            return real_connect(path, **kwargs)

        try:
            with patch.object(world_purge, "connect", connect):
                with self.assertRaises(OSError) as raised:
                    world_catalog.purge_world(world_id, self.owner, paths=self.paths, wait=0.2)
        finally:
            reader.close()
        self.assertEqual(raised.exception.errno, errno.EBUSY)
        # Nothing was removed, the mark was taken back, and the wait was the one asked for.
        self.assertEqual(waits, [0.2])
        self.assertLessEqual(set(everything), set(self.left(world_id)))
        self.assertNotIn("purgeStarted", self.trash()[0])
        self.assertTrue(world_catalog.purge_world(world_id, self.owner, paths=self.paths))
        self.assertEqual(self.left(world_id), [])

    def test_a_writer_in_the_way_ends_it_busy_before_anything_is_removed(self) -> None:
        world_id = self.trashed_world()
        everything = self.kept(world_id)
        writer = sqlite3.connect(self.database(world_id), isolation_level=None)
        writer.execute("BEGIN IMMEDIATE")
        try:
            with self.assertRaises(OSError) as raised:
                world_catalog.purge_world(world_id, self.owner, paths=self.paths, wait=0.2)
        finally:
            writer.rollback()
            writer.close()
        self.assertEqual(raised.exception.errno, errno.EBUSY)
        self.assertNotIn("purgeStarted", self.trash()[0])
        self.assertLessEqual(set(everything), set(self.left(world_id)))

    def test_a_mark_an_earlier_call_left_stays_when_a_later_call_ends_busy(self) -> None:
        # The first removal stopped after it had taken a file out of a folder. A reader (or a
        # writer) in the way of the second must not make the world look untouched.
        for holder in ("reader", "writer"):
            with self.subTest(holder=holder):
                world_id = self.trashed_world()
                self.stop_after(world_id, "folder-half")
                database = self.database(world_id)
                other = sqlite3.connect(database, isolation_level=None)
                try:
                    other.execute("BEGIN" if holder == "reader" else "BEGIN IMMEDIATE")
                    other.execute("SELECT * FROM chapters").fetchall()
                    with self.assertRaises(OSError) as raised:
                        world_catalog.purge_world(world_id, self.owner, paths=self.paths, wait=0.2)
                finally:
                    other.close()
                self.assertEqual(raised.exception.errno, errno.EBUSY)
                listed = [w for w in self.trash() if w["id"] == world_id]
                self.assertTrue(listed[0].get("purgeStarted"))
                restored = world_catalog.restore_world(world_id, self.owner, paths=self.paths)
                self.assertEqual((bool(restored), restored.purge_interrupted), (True, True))

    def test_a_file_that_is_held_leaves_the_world_marked_in_the_trash_and_a_repeat_finishes(
        self,
    ) -> None:
        targets = {
            "a folder": lambda world_id: self.paths.data / "history" / world_id / "file-1",
            "the database": lambda world_id: self.database(world_id),
        }
        # The POSIX way runs here too, on every platform; the Windows way only on Windows.
        ways = (True, False) if os.name == "nt" else (True,)
        for (name, target), posix in [(t, w) for t in targets.items() for w in ways]:
            with self.subTest(held=name, posix=posix):
                world_id = self.trashed_world()
                with self.held(target(world_id), posix=posix), patch("time.sleep"):
                    with self.assertRaises(OSError) as raised:
                        world_catalog.purge_world(world_id, self.owner, paths=self.paths)
                    self.assertEqual(raised.exception.errno, errno.EBUSY)
                    listed = [w for w in self.trash() if w["id"] == world_id]
                    self.assertTrue(listed[0].get("purgeStarted"))
                self.assertTrue(world_catalog.purge_world(world_id, self.owner, paths=self.paths))
                self.assertEqual(self.left(world_id), [])

    def test_a_held_file_holds_only_itself_not_a_file_of_the_same_name_elsewhere(self) -> None:
        held = self.paths.data / "held" / "file-1"
        other = self.paths.data / "other" / "file-1"
        for path in (held, other):
            path.parent.mkdir(parents=True)
            path.write_bytes(b"x")
        folders = {
            7: os.stat(other.parent),
            8: os.stat(held.parent),
        }
        real_fstat = os.fstat
        with patch("os.fstat", lambda fd: folders.get(fd) or real_fstat(fd)):
            self.assertTrue(_is_the_held_file(held.resolve(), "file-1", 8))
            self.assertFalse(_is_the_held_file(held.resolve(), "file-1", 7))
        self.assertTrue(_is_the_held_file(held.resolve(), held, None))
        self.assertFalse(_is_the_held_file(held.resolve(), other, None))
        with self.held(held, posix=True):
            shutil.rmtree(other.parent)
            with self.assertRaises(PermissionError):
                shutil.rmtree(held.parent)
        self.assertFalse(other.exists())
        self.assertTrue(held.exists())

    def test_a_world_restored_meanwhile_stays_with_its_text(self) -> None:
        world_id = self.trashed_world(newest_only_in_the_log=True)
        answers = []
        real = world_catalog._remove_world_folders

        def folders_then_a_restore_by_another_process(*args, **kwargs):
            real(*args, **kwargs)
            answers.append(world_catalog.restore_world(world_id, self.owner, paths=self.paths))

        with (
            patch.object(
                world_catalog, "_remove_world_folders", folders_then_a_restore_by_another_process
            ),
            self.assertRaises(OSError) as raised,
        ):
            world_catalog.purge_world(world_id, self.owner, paths=self.paths)
        self.assertEqual(raised.exception.errno, errno.EBUSY)
        # The other process was told the removal had begun, and the world is alive with its text.
        self.assertEqual((bool(answers[0]), answers[0].purge_interrupted), (True, True))
        self.assertEqual(
            [w["id"] for w in world_catalog.list_worlds(self.owner, paths=self.paths)], [world_id]
        )
        self.assertEqual(_body(self.database(world_id)), NEWEST)
        self.assertEqual(self.trash(), [])

    def test_a_version_that_does_not_know_the_mark_leaves_no_false_one(self) -> None:
        world_id = self.trashed_world()
        self.stop_after(world_id, "folders")
        # v3.26.2 restores by taking the trash mark away and leaves the key behind.
        with contextlib.closing(sqlite3.connect(self.database(world_id))) as connection:
            connection.execute("DELETE FROM meta WHERE key='deleted_at'")
            connection.commit()
        self.assertEqual(
            [w["id"] for w in world_catalog.list_worlds(self.owner, paths=self.paths)], [world_id]
        )
        world_catalog.delete_world(world_id, self.owner, paths=self.paths)
        # Trashed again: the stale mark names the earlier moment and counts for nothing.
        self.assertNotIn("purgeStarted", self.trash()[0])
        restored = world_catalog.restore_world(world_id, self.owner, paths=self.paths)
        self.assertEqual((bool(restored), restored.purge_interrupted), (True, False))

    def test_a_mark_that_names_another_world_counts_for_nothing(self) -> None:
        # A database copied from another world carries that world's mark. The moment of the
        # trash can happen to be the same, so the id alone has to decide.
        world_id = self.trashed_world()
        other = self.trashed_world()
        self.stop_after(other, "folders")
        with contextlib.closing(sqlite3.connect(self.database(world_id))) as connection:
            deleted_at = connection.execute(
                "SELECT value FROM meta WHERE key='deleted_at'"
            ).fetchone()[0]
            for mark in (
                {"id": other, "deletedAt": deleted_at},
                {"id": world_id, "deletedAt": "2000-01-01T00:00:00+00:00"},
            ):
                connection.execute(
                    "INSERT OR REPLACE INTO meta(key,value) VALUES('purge_started',?)",
                    (json.dumps(mark),),
                )
                connection.commit()
                listed = {w["id"]: w for w in self.trash()}
                self.assertNotIn("purgeStarted", listed[world_id], mark)
            connection.execute(
                "INSERT OR REPLACE INTO meta(key,value) VALUES('purge_started',?)",
                (json.dumps({"id": world_id, "deletedAt": deleted_at}),),
            )
            connection.commit()
        listed = {w["id"]: w for w in self.trash()}
        self.assertTrue(listed[world_id].get("purgeStarted"))
        self.assertTrue(listed[other].get("purgeStarted"))

    def test_a_restore_that_waits_for_a_writer_is_told_what_the_writer_did(self) -> None:
        # Another process holds the writer's lock and takes the removal back itself, then
        # lets go. The waiting restore must read the world after that, find nothing to do and
        # say so; it must not have read the mark before and fail on the stale snapshot.
        world_id = self.trashed_world()
        self.stop_after(world_id, "folders")
        holder = sqlite3.connect(self.database(world_id), isolation_level=None)
        holder.execute("BEGIN IMMEDIATE")
        entered = threading.Event()
        outcome: list[object] = []
        real = world_catalog.connection

        @contextlib.contextmanager
        def connection(*args, **kwargs):
            with real(*args, **kwargs) as database:
                entered.set()
                yield database

        def restore() -> None:
            try:
                outcome.append(world_catalog.restore_world(world_id, self.owner, paths=self.paths))
            except Exception as error:  # the old behaviour: a stale snapshot, "database is locked"
                outcome.append(error)

        with patch.object(world_catalog, "connection", connection):
            waiting = threading.Thread(target=restore)
            waiting.start()
            self.assertTrue(entered.wait(10))
            time.sleep(0.2)  # let it reach its first statement; nothing is asserted about the time
            holder.execute("DELETE FROM meta WHERE key IN ('deleted_at', 'purge_started')")
            holder.execute("COMMIT")
            waiting.join(30)
        holder.close()
        (answer,) = outcome
        assert isinstance(answer, WorldRestore)
        self.assertEqual((bool(answer), answer.purge_interrupted), (False, False))

    def test_the_waits_of_a_removal_are_the_short_ones(self) -> None:
        # F-435-4: a lock someone else holds is waited for at most 2 s while the application
        # lock is held. Recorded, not waited for: nothing here is slow.
        world_id = self.trashed_world()
        waits: list[float] = []
        real = world_purge.connect

        def spy(path=None, **kwargs):
            waits.append(kwargs["timeout"])
            return real(path, **kwargs)

        with patch.object(world_purge, "connect", spy):
            self.assertTrue(world_catalog.purge_world(world_id, self.owner, paths=self.paths))
        self.assertEqual(waits, [world_purge._PURGE_WAIT_SECONDS] * 2)
        self.assertLessEqual(world_purge._PURGE_WAIT_SECONDS, 2.0)

    def test_a_mark_that_is_no_mark_counts_for_nothing_and_breaks_nothing(self) -> None:
        for garbage in ("not json", "[1, 2]", "null", "7", '"text"', "{}", '{"id": 5}'):
            with self.subTest(garbage=garbage):
                world_id = self.trashed_world()
                with contextlib.closing(sqlite3.connect(self.database(world_id))) as connection:
                    connection.execute(
                        "INSERT OR REPLACE INTO meta(key,value) VALUES('purge_started',?)",
                        (garbage,),
                    )
                    connection.commit()
                listed = [w for w in self.trash() if w["id"] == world_id]
                self.assertNotIn("purgeStarted", listed[0])
                self.assertTrue(world_catalog.purge_world(world_id, self.owner, paths=self.paths))
                self.assertEqual(self.left(world_id), [])

    def test_a_preview_is_removed_as_before_and_never_marked(self) -> None:
        world = world_catalog.create_world(
            "Atlas", "", owner_sub=self.owner, paths=self.paths, preview=True
        )
        with patch.object(world_purge, "_mark_purge_started") as marked:
            world_catalog.discard_preview_world(world["id"], self.owner, paths=self.paths)
            again = world_catalog.create_world(
                "Atlas", "", owner_sub=self.owner, paths=self.paths, preview=True
            )
            world_catalog.delete_world(again["id"], self.owner, paths=self.paths)
        marked.assert_not_called()
        self.assertEqual(self.left(world["id"]) + self.left(again["id"]), [])

    def test_a_world_that_is_gone_or_alive_is_answered_as_before(self) -> None:
        world_id = self.trashed_world()
        world_catalog.purge_world(world_id, self.owner, paths=self.paths)
        self.assertFalse(world_catalog.purge_world(world_id, self.owner, paths=self.paths))
        alive = world_catalog.create_world("Lebt", "", owner_sub=self.owner, paths=self.paths)["id"]
        with self.assertRaises(ValueError):
            world_catalog.purge_world(alive, self.owner, paths=self.paths)
        self.assertNotIn("purgeStarted", world_catalog.list_worlds(self.owner, paths=self.paths)[0])


class RouteTests(WorldCase):
    """What the page is told: the trash row and the one answer that says the removal had begun."""

    owner = config.LOCAL_OWNER

    def setUp(self) -> None:
        super().setUp()
        environment = patch.dict(
            os.environ, {"QUILTOR_HOST": "127.0.0.1", "QUILTOR_PUBLIC_URL": ""}
        )
        environment.start()
        self.addCleanup(environment.stop)
        self.server = _Server(self.root)
        self.addCleanup(self.server.close)

    def listed(self, world_id: str) -> dict:
        status, document, _ = self.server.json("GET", "/api/worlds/trash")
        self.assertEqual(status, 200)
        return next(w for w in document["worlds"] if w["id"] == world_id)

    def restore(self, world_id: str):
        status, document, _ = self.server.json("POST", "/api/worlds/restore", {"id": world_id})
        self.assertEqual(status, 200, document)
        return document

    def test_the_trash_row_and_the_restore_answer_say_it_exactly_once(self) -> None:
        world_id = self.trashed_world(newest_only_in_the_log=True)
        self.stop_after(world_id, "folders")
        self.assertIs(self.listed(world_id)["purgeStarted"], True)
        self.assertEqual(self.restore(world_id), {"ok": True, "purgeInterrupted": True})
        # The repeat of a restore whose answer was lost is "already", and says nothing more.
        self.assertEqual(self.restore(world_id), {"ok": True, "already": True})
        _, document, _ = self.server.json("GET", "/api/worlds")
        self.assertEqual([w["id"] for w in document["worlds"]], [world_id])
        self.assertNotIn("purgeStarted", document["worlds"][0])
        self.assertEqual(_body(self.database(world_id)), NEWEST)

    def test_a_world_that_was_only_trashed_carries_no_mark_and_no_hint(self) -> None:
        world_id = self.trashed_world()
        self.assertNotIn("purgeStarted", self.listed(world_id))
        self.assertEqual(self.restore(world_id), {"ok": True})

    def test_the_removal_that_was_begun_is_finished_by_the_same_request(self) -> None:
        world_id = self.trashed_world()
        self.stop_after(world_id, "copies")
        status, document, _ = self.server.json("POST", "/api/worlds/purge", {"id": world_id})
        self.assertEqual((status, document), (200, {"ok": True}))
        self.assertEqual(self.left(world_id), [])

    def test_a_busy_world_is_a_503_and_still_there(self) -> None:
        world_id = self.trashed_world()
        writer = sqlite3.connect(self.database(world_id), isolation_level=None)
        writer.execute("BEGIN IMMEDIATE")
        try:
            with patch.object(world_purge, "_PURGE_WAIT_SECONDS", 0.2):
                status, document, _ = self.server.json(
                    "POST", "/api/worlds/purge", {"id": world_id}
                )
        finally:
            writer.rollback()
            writer.close()
        self.assertEqual((status, document["error"]["code"]), (503, "storage.locked"))
        self.assertNotIn("purgeStarted", self.listed(world_id))

    def test_versions_that_are_listed_but_have_lost_their_blobs_fail_cleanly(self) -> None:
        # After a removal that stopped inside the history folder, the index can be there while
        # blobs are gone: the versions are listed, one cannot be opened, nothing else happens.
        status, document, _ = self.server.json(
            "POST", "/api/worlds/create", {"title": "Der Hafen", "backupUrl": ""}
        )
        world_id = document["world"]["id"]
        status, kept, _ = self.server.json(
            "POST", "/api/backup", {"worldId": world_id, "message": "eins"}
        )
        self.assertTrue(kept.get("created"), kept)
        self.server.json("POST", "/api/worlds/delete", {"id": world_id})
        self.stop_after(world_id, "marker")
        history = self.paths.data / "history" / world_id
        blobs = [p for p in history.rglob("*") if p.is_file() and p.name != "index.jsonl"]
        self.assertTrue(blobs)
        for blob in blobs:
            blob.unlink()
        self.assertEqual(self.restore(world_id), {"ok": True, "purgeInterrupted": True})
        before = _body(self.database(world_id))
        status, log, _ = self.server.json("GET", f"/api/history?world={world_id}")
        self.assertEqual(status, 200)
        commit = log["commits"][0]["hash"]
        status, failure, _ = self.server.json(
            "POST", "/api/history/restore", {"worldId": world_id, "hash": commit}
        )
        # The generic refusal, as for any version the history cannot open: no crash, and nothing
        # below is changed. A more specific wording would be a change of its own.
        self.assertEqual((status, failure["error"]["code"]), (400, "request.invalid"))
        self.assertEqual(_body(self.database(world_id)), before)
        _, document, _ = self.server.json("GET", "/api/worlds")
        self.assertEqual([w["id"] for w in document["worlds"]], [world_id])


if __name__ == "__main__":
    unittest.main()
