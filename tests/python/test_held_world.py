"""A sound world that another program holds is never taken for a damaged one (T-522).

Nothing that could not be read is removed, replaced or put aside, and a stop anywhere leaves the
world where its author finds it, with the text that was still only in its log.
"""

from __future__ import annotations

import contextlib
import ctypes
import errno
import os
import shutil
import sqlite3
import tempfile
import time
import unittest
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any
from unittest.mock import patch

import _isolation  # noqa: F401
from event_support import logged_events

from quiltor.application.backups.damaged import WorldNotDamaged
from quiltor.infrastructure.persistence import installing
from quiltor.infrastructure.persistence.adapters import worlds as adapter_module
from quiltor.infrastructure.persistence.sqlite import (
    config,
    damaged_worlds,
    set_aside,
    world_catalog,
    world_state,
)
from quiltor.infrastructure.persistence.sqlite.connection import connect
from quiltor.infrastructure.platform import system
from tests.python.test_damaged_world_recovery import TEXT, _settle, _World
from tests.python.test_example_world_preview import _Server

LOGGED = "Dieser Satz steht nur im Log."
OWNER = config.LOCAL_OWNER
WINDOWS = system.os_name() == "windows"


class Stop(BaseException):
    """The process ends here: no `except OSError` and no clean-up for one runs."""


def _foreign_table(path: Path, *, row: bool = False) -> None:
    with contextlib.closing(connect(path)) as database:
        database.execute("CREATE TABLE other (x)")
        if row:
            database.execute("INSERT INTO other VALUES ('a row of something else')")
        database.commit()


@contextlib.contextmanager
def simulated_hold(path: Path) -> Iterator[None]:
    """What Windows answers while another program has the file open and shares nothing."""

    real_open, real_connect = Path.open, sqlite3.connect
    real_moves = {name: getattr(os, name) for name in ("replace", "rename")}

    def refused() -> PermissionError:
        return PermissionError(errno.EACCES, "held by another program")

    def opened(self: Path, *args: Any, **options: Any) -> Any:
        if self == path:
            raise refused()
        return real_open(self, *args, **options)

    def connected(database: Any, *args: Any, **options: Any) -> Any:
        if path.name in str(database):
            raise sqlite3.OperationalError("unable to open database file")
        return real_connect(database, *args, **options)

    def move(name: str) -> Callable[[Any, Any], None]:
        def moved(source: Any, target: Any) -> None:
            if Path(source) == path:
                raise refused()
            real_moves[name](source, target)

        return moved

    with (
        patch.object(Path, "open", opened),
        patch.object(sqlite3, "connect", connected),
        patch.object(os, "replace", move("replace")),
        patch.object(os, "rename", move("rename")),
    ):
        yield


@contextlib.contextmanager
def real_hold(path: Path) -> Iterator[None]:
    """A handle of this process that shares nothing (Windows only)."""

    library: Any = vars(ctypes)["WinDLL"]  # absent from the types of the other platforms
    kernel = library("kernel32", use_last_error=True)
    kernel.CreateFileW.restype = ctypes.c_void_p
    kernel.CreateFileW.argtypes = [
        ctypes.c_wchar_p,
        ctypes.c_uint32,
        ctypes.c_uint32,
        ctypes.c_void_p,
        ctypes.c_uint32,
        ctypes.c_uint32,
        ctypes.c_void_p,
    ]
    kernel.CloseHandle.argtypes = [ctypes.c_void_p]
    handle = kernel.CreateFileW(str(path), 0x80000000, 0, None, 3, 0x80, None)
    assert handle != ctypes.c_void_p(-1).value, "the file could not be held"
    try:
        yield
    finally:
        kernel.CloseHandle(handle)


HOLDS = {"simulated": simulated_hold, **({"real": real_hold} if WINDOWS else {})}


class HeldWorldTests(_World, unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        environment = patch.dict(
            os.environ, {"QUILTOR_HOST": "127.0.0.1", "QUILTOR_PUBLIC_URL": ""}
        )
        environment.start()
        self.addCleanup(environment.stop)
        self.server = _Server(Path(self.temp.name))
        self.addCleanup(self.server.close)
        # Not about automatic versions, and a worker would write beside what is compared (T-233).
        self.server.application.periodic_versions = None
        self.paths = config.SQLitePaths.from_data_directory(Path(self.temp.name))
        # A wait for a held file is real time; nothing here needs it.
        quick = patch.object(world_catalog, "_REMOVE_RETRY_DELAYS", (0.001,))
        quick.start()
        self.addCleanup(quick.stop)
        self._make()

    # ------------------------------------------------------------------ helpers

    @property
    def worlds(self) -> Any:
        """The repository, past HTTP: a Stop must reach the test."""
        return self.server.application.application.worlds._worlds

    def _all_files(self) -> dict[str, bytes]:
        """Every file of the world, but the index of a log, which any reading rebuilds."""
        data = self.paths.data
        return {
            path.relative_to(data).as_posix(): path.read_bytes()
            for path in sorted(data.rglob("*"))
            if path.is_file()
            and self.world in path.relative_to(data).as_posix()
            and not path.name.endswith("-shm")
            and path.name != "revisions.json"
        }

    def _leave_text_in_the_log(self) -> None:
        """The newest text only in the log, as a process that was killed leaves it."""
        live = connect(self.database)
        try:
            live.execute("PRAGMA wal_autocheckpoint = 0")
            live.execute("PRAGMA secure_delete = ON")
            with live:
                live.execute("UPDATE chapters SET body=?", (TEXT,))
            live.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            with live:
                live.execute("UPDATE chapters SET body=?", (LOGGED,))
            file, log = self.database.read_bytes(), Path(f"{self.database}-wal").read_bytes()
        finally:
            live.close()
        self.assertNotIn(LOGGED.encode(), file)
        self.assertIn(LOGGED.encode(), log)
        Path(f"{self.database}-shm").unlink(missing_ok=True)
        self.database.write_bytes(file)
        Path(f"{self.database}-wal").write_bytes(log)

    def _keep_copies(self) -> None:
        self._keep_version()
        self._keep_backup()

    @contextlib.contextmanager
    def _called_damaged(self) -> Iterator[None]:
        """The first look says "damaged" of a sound world: it was held, or is sound since."""
        real = damaged_worlds.file_state

        def looked(path: Path) -> Any:
            return "damaged" if path == self.database and path.exists() else real(path)

        with patch.object(damaged_worlds, "file_state", looked):
            yield

    @contextlib.contextmanager
    def _stopping(self, after: int) -> Iterator[list[str]]:
        """Stop before the change of a file or folder that follows `after` others."""
        done: list[str] = []
        patches = []
        for owner, name in (
            (os, "replace"),
            (os, "rename"),
            (os, "link"),
            (Path, "unlink"),
            (Path, "write_text"),
            (shutil, "rmtree"),
        ):
            real = getattr(owner, name)

            def change(*args: Any, _real: Any = real, _name: str = name, **options: Any) -> Any:
                if len(done) == after:
                    raise Stop(f"{_name} {args}")
                done.append(_name)
                return _real(*args, **options)

            patches.append(patch.object(owner, name, change))
        with contextlib.ExitStack() as stack:
            for one in patches:
                stack.enter_context(one)
            yield done

    def _post(self, path: str, payload: dict[str, Any]) -> tuple[int, str]:
        status, answer, _ = self.server.json("POST", path, payload)
        error = answer.get("error") or {}
        return status, error.get("code", "") if isinstance(error, dict) else str(error)

    def _purge(self) -> tuple[int, str]:
        return self._post("/api/worlds/purge-damaged", {"id": self.world})

    def _trash(self) -> dict[str, dict[str, Any]]:
        _, answer, _ = self.server.json("GET", "/api/worlds/trash")
        return {world["id"]: world for world in answer["worlds"]}

    def _tear_the_file_its_log_makes_whole(self) -> tuple[bytes, bytes]:
        """Stop in a checkpoint: a page of the file is broken, and its log still holds it."""
        live = connect(self.database)
        try:
            live.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            live.execute("PRAGMA wal_autocheckpoint = 0")
            root, size = (
                live.execute("SELECT rootpage FROM sqlite_master WHERE name='meta'").fetchone()[0],
                live.execute("PRAGMA page_size").fetchone()[0],
            )
            with live:
                live.execute("UPDATE chapters SET body=?", (LOGGED,))
                for number in range(300):
                    live.execute(
                        "INSERT INTO meta(key,value) VALUES(?,?)", (f"x{number}", "y" * 60)
                    )
                live.execute("UPDATE meta SET value=value||''")
            file = bytearray(self.database.read_bytes())
            log = Path(f"{self.database}-wal").read_bytes()
        finally:
            live.close()
        file[(root - 1) * size : root * size] = b"\xff" * size
        self.database.write_bytes(file)
        Path(f"{self.database}-wal").write_bytes(log)
        return bytes(file), log

    def _assert_sound(self, text: str) -> None:
        listed = self._listed()[self.world]
        self.assertEqual(
            (listed["title"], listed.get("damaged"), listed.get("held")),
            ("Kaputte Welt", None, None),
        )
        self.assertEqual(self._text(), text)
        self.assertEqual(self._set_aside(), [])

    # ------------------------------------------------------------------ held

    def test_a_held_world_stays_listed_as_held_and_never_as_damaged(self) -> None:
        self._keep_backup()
        for name, hold in HOLDS.items():
            with self.subTest(name), patch.object(adapter_module, "_HELD_WAIT_SECONDS", 0):
                with hold(self.database):
                    listed = self._listed()
                    self.assertEqual(listed[self.world]["title"], "Kaputte Welt")
                    self.assertIs(listed[self.world]["held"], True)
                    self.assertNotIn("damaged", listed[self.world])
                    self.assertNotIn("held", listed[self.neighbour])
                    self.assertNotIn(self.world, self._listed("someone-else"))
                self._assert_sound(TEXT)

    @contextlib.contextmanager
    def _log_held_simulated(self) -> Iterator[None]:
        """The file reads alone, but not with its log: that is what a held log leaves."""
        real = world_catalog.listed_meta

        def listed(path: Path, *args: Any, **options: Any) -> Any:
            if path == self.database:
                raise sqlite3.OperationalError("unable to open database file")
            return real(path, *args, **options)

        with patch.object(world_catalog, "listed_meta", listed):
            yield

    def test_a_world_whose_log_is_held_stays_listed_as_held(self) -> None:
        self._leave_text_in_the_log()
        log = Path(f"{self.database}-wal")
        holds = {"simulated": self._log_held_simulated}
        if WINDOWS:
            holds["real"] = lambda: real_hold(log)
        before = self._all_files()
        for name, hold in holds.items():
            with self.subTest(name), patch.object(adapter_module, "_HELD_WAIT_SECONDS", 0):
                with hold():
                    listed = self._listed()
                    self.assertIs(listed[self.world]["held"], True)
                    self.assertNotIn("damaged", listed[self.world])
                    self.assertNotIn(self.world, self._listed("someone-else"))
                self.assertEqual(self._all_files(), before)
        self._assert_sound(LOGGED)

    def test_a_command_on_a_held_world_is_logged_as_expected_without_a_traceback(self) -> None:
        logger = self.server.application.observability.logger
        seen: list[tuple[str, dict[str, Any]]] = []
        original = logger.event

        def event(level: str, name: str, **fields: Any) -> None:
            seen.append((name, fields))
            original(level, name, **fields)

        with (
            patch.object(type(logger), "event", staticmethod(event)),
            simulated_hold(self.database),
        ):
            self.assertEqual(self._purge(), (503, "storage.locked"))
        names = [name for name, _ in seen]
        self.assertNotIn("http.unhandled", names)
        held = [fields for name, fields in seen if name == "world.command_held"]
        self.assertEqual(held, [{"operation": "purge_damaged", "world_id": self.world}])

    def test_nothing_of_a_held_world_is_removed_replaced_or_put_aside(self) -> None:
        self._keep_copies()
        backup = self._keep_backup()
        self._leave_text_in_the_log()
        before = self._all_files()
        self.assertGreater(len(before), 5)
        for name, hold in HOLDS.items():
            with self.subTest(name):
                with hold(self.database):
                    self.assertEqual(self._purge(), (503, "storage.locked"))
                    status, answer, _ = self._restore("local", backup)
                    self.assertEqual((status, answer["error"]["code"]), (503, "storage.locked"))
                    status, answer, _ = self.server.json(
                        "GET", f"/api/backups/damaged?world={self.world}"
                    )
                    self.assertEqual((status, answer["error"]["code"]), (503, "storage.locked"))
                self.assertEqual(self._all_files(), before)
        self._assert_sound(LOGGED)

    def test_a_world_held_only_from_the_renaming_on_keeps_everything(self) -> None:
        """The check said "damaged"; then the file itself cannot be moved."""
        self._keep_copies()
        self._leave_text_in_the_log()
        before = self._all_files()
        for name, hold in HOLDS.items():
            with self.subTest(name), self._called_damaged():
                with hold(self.database):
                    self.assertEqual(self._purge(), (503, "storage.locked"))
                self.assertEqual(self._all_files(), before)
        self._assert_sound(LOGGED)

    def test_a_held_world_opens_and_saves_with_a_busy_answer(self) -> None:
        _, envelope, _ = self.server.json("GET", f"/api/manuscript?world={self.world}")
        for name, hold in HOLDS.items():
            with self.subTest(name), hold(self.database):
                self.assertEqual(
                    self._post("/api/worlds/open", {"id": self.world}), (503, "storage.locked")
                )
                status, answer, _ = self.server.json(
                    "PUT", f"/api/manuscript?world={self.world}", envelope, {"If-Match": '"1"'}
                )
                self.assertEqual((status, answer["error"]["code"]), (503, "storage.locked"))
                self.assertTrue(answer["error"]["retryable"])

    def test_a_world_held_only_while_it_is_looked_up_is_busy_and_not_gone(self) -> None:
        real = world_catalog.listed_meta

        def held(path: Path, keys: Any) -> Any:
            if path == self.database:
                raise PermissionError(errno.EACCES, "held")
            return real(path, keys)

        with patch.object(world_catalog, "listed_meta", held):
            self.assertEqual(
                self._post("/api/worlds/open", {"id": self.world}), (503, "storage.locked")
            )

    def test_a_world_removed_between_the_look_and_the_opening_is_gone(self) -> None:
        @contextlib.contextmanager
        def gone(path: Path, **_: Any) -> Iterator[None]:
            path.unlink()
            raise sqlite3.OperationalError("unable to open database file")
            yield

        with patch.object(world_catalog, "connection", gone):
            self.assertIsNone(world_catalog.get_world_owner(self.world, paths=self.paths))

    def test_another_account_learns_nothing_of_a_held_world(self) -> None:
        self._keep_backup()
        with simulated_hold(self.database):
            for action in (self.worlds.purge_damaged, self.worlds.require_damaged_owner):
                with self.assertRaises(FileNotFoundError):
                    action(self.world, "someone-else")
                with self.assertRaises(OSError) as caught:
                    action(self.world, OWNER)
                self.assertEqual(caught.exception.errno, errno.EBUSY)

    def test_a_held_copy_stops_a_restore_before_the_revisions_are_counted(self) -> None:
        self._keep_copies()
        wanted = self._keep_backup()
        damaged = self._damage("header")
        other = self.backups / "backup-20200101-000000.sqlite3"
        shutil.copy(self.backups / wanted, other)
        index = self.paths.data / "history" / self.world / "index.jsonl"
        for copy in (other, index):
            for name, hold in HOLDS.items():
                if name == "simulated" and copy == index:
                    continue  # read_bytes and open are the same refusal here
                with self.subTest(copy=copy.name, hold=name):
                    with hold(copy):
                        status, answer, _ = self._restore("local", wanted)
                    self.assertEqual(
                        (status, (answer.get("error") or {}).get("code")), (503, "storage.locked")
                    )
                    self.assertEqual(self.database.read_bytes(), damaged)
                    self.assertEqual(self._set_aside(), [])

    def test_a_broken_copy_does_not_stop_a_restore(self) -> None:
        wanted = self._keep_backup()
        good = (self.backups / wanted).read_bytes()
        self._damage("header")
        broken = {"empty": b"", "header": b"\x00" * 4096, "cut": good[:5000]}
        # A schema format no SQLite knows: an error that is neither damage nor a held file.
        broken["format"] = good[:44] + b"\x00\x00\x00\x63" + good[48:]
        for number, content in enumerate(broken.values()):
            (self.backups / f"backup-2020010{number + 1}-000000.sqlite3").write_bytes(content)
        status, answer, _ = self._restore("local", wanted)
        self.assertEqual(status, 200, answer)
        self.assertEqual(self._text(), TEXT)

    def test_a_broken_old_preview_does_not_stop_a_new_one(self) -> None:
        previews = [
            self.server.json("POST", "/api/worlds/open-example", {"lang": "de"})[1]["world"]["id"]
            for _ in range(2)
        ]
        for preview in previews:
            with (
                contextlib.closing(
                    sqlite3.connect(self.paths.worlds / f"{preview}.sqlite3")
                ) as opened,
                opened,
            ):
                opened.execute(
                    "UPDATE meta SET value='2020-01-01T00:00:00+00:00' WHERE key=?",
                    (config.PREVIEW_KEY,),
                )
        broken = min(previews)  # the sweep meets it first
        real = world_catalog.require_owner

        def owner(world_id: str, *args: Any, **options: Any) -> None:
            if world_id == broken:
                raise sqlite3.DatabaseError("database disk image is malformed")
            real(world_id, *args, **options)

        with patch.object(world_catalog, "require_owner", owner):
            self.worlds.prepare()
            self.assertTrue((self.paths.worlds / f"{broken}.sqlite3").exists())
            status, answer, _ = self.server.json("POST", "/api/worlds/open-example", {"lang": "de"})
        self.assertEqual(status, 200, answer)
        self.assertTrue((self.paths.worlds / f"{broken}.sqlite3").exists())
        self.assertFalse((self.paths.worlds / f"{max(previews)}.sqlite3").exists())

    # ------------------------------------------------------------------ the list

    def test_a_held_world_in_the_trash_stays_in_the_trash(self) -> None:
        self._keep_backup()
        self._post("/api/worlds/delete", {"id": self.world})
        with simulated_hold(self.database), patch.object(adapter_module, "_HELD_WAIT_SECONDS", 0):
            self.assertIs(self._trash()[self.world]["held"], True)
            self.assertNotIn(self.world, self._listed())
            # Before it was read once, only the world itself could say that it is in the trash.
            self.worlds._last_read.clear()
            self.assertIs(self._listed()[self.world]["held"], True)
        self.assertNotIn("held", self._trash()[self.world])
        self._post("/api/worlds/restore", {"id": self.world})
        with simulated_hold(self.database), patch.object(adapter_module, "_HELD_WAIT_SECONDS", 0):
            self.assertNotIn(self.world, self._trash())
            self.assertIs(self._listed()[self.world]["held"], True)

    def test_a_removed_world_is_forgotten(self) -> None:
        self._listed()
        self.assertIn(self.world, self.worlds._last_read)
        self._post("/api/worlds/delete", {"id": self.world})
        self.assertEqual(self._post("/api/worlds/purge", {"id": self.world})[0], 200)
        self.assertNotIn(self.world, self.worlds._last_read)

    def test_the_list_waits_once_for_a_held_world_and_again_after_it_was_free(self) -> None:
        """It waits under the lock every save needs, so a file that stays unreadable costs once."""
        pauses: list[float] = []
        with (
            patch.object(adapter_module, "_HELD_WAIT_SECONDS", 0.05),
            patch.object(adapter_module, "_HELD_PAUSE_SECONDS", 0.02),
            patch.object(adapter_module.time, "sleep", side_effect=pauses.append),
        ):
            with simulated_hold(self.database):
                self._listed()
                self.assertTrue(pauses)
                pauses.clear()
                self._listed()
                self._trash()
                self.assertEqual(pauses, [])
            self._listed()
            with simulated_hold(self.database):
                self._listed()
            self.assertTrue(pauses)

    def test_a_world_free_again_while_the_list_waits_is_listed_as_usual(self) -> None:
        real, looks = damaged_worlds.damage_state, []
        listed_meta = world_catalog.listed_meta

        def state(world_id: str, paths: Any, *rest: Any) -> Any:
            looks.append(world_id)
            return "held" if len(looks) < 3 else real(world_id, paths, *rest)

        def meta(path: Path, keys: Any) -> Any:
            if path == self.database and len(looks) < 3:
                raise PermissionError(errno.EACCES, "held")
            return listed_meta(path, keys)

        with (
            patch.object(damaged_worlds, "damage_state", state),
            patch.object(world_catalog, "listed_meta", meta),
        ):
            self._assert_sound(TEXT)

    def test_a_held_preview_is_not_discarded_loudly_and_never_stops_a_start(self) -> None:
        status, answer, _ = self.server.json("POST", "/api/worlds/open-example", {"lang": "de"})
        self.assertEqual(status, 200, answer)
        preview = self.paths.worlds / f"{answer['world']['id']}.sqlite3"
        for name, hold in HOLDS.items():
            with self.subTest(name), hold(preview):
                status, answer, _ = self.server.json(
                    "POST", "/api/worlds/discard-preview", {"id": preview.stem}
                )
                self.assertEqual((status, answer["discarded"]), (200, False))
                self.assertNotIn(preview.stem, self._listed())
                with patch.object(
                    world_catalog,
                    "list_worlds",
                    return_value=[
                        {"id": preview.stem, "previewCreatedAt": "2020-01-01T00:00:00+00:00"}
                    ],
                ):
                    self.worlds.prepare()
        self.assertTrue(preview.exists())

    # ------------------------------------------------------------------ sound after all

    def test_a_world_that_proves_sound_once_put_aside_loses_nothing(self) -> None:
        self._keep_copies()
        backup = self._keep_backup()
        self._leave_text_in_the_log()
        before = self._all_files()
        with self._called_damaged():
            self.assertEqual(self._purge()[0], 404)
            self.assertEqual(self._all_files(), before)
            status, answer, _ = self._restore("local", backup)
        self.assertEqual((status, answer["error"]["code"]), (409, WorldNotDamaged.code))
        self.assertEqual(self._all_files(), before)
        self._assert_sound(LOGGED)

    def test_a_file_held_once_put_aside_goes_back_to_its_place(self) -> None:
        self._keep_copies()
        self._leave_text_in_the_log()
        before = self._all_files()
        with self._called_damaged(), patch.object(set_aside, "file_state", return_value="held"):
            self.assertEqual(self._purge(), (503, "storage.locked"))
        self.assertEqual(self._all_files(), before)
        self._assert_sound(LOGGED)

    def test_a_log_that_is_held_brings_the_file_back_to_it(self) -> None:
        self._leave_text_in_the_log()
        before = self._all_files()
        real = os.replace

        def move(source: Any, target: Any) -> None:
            if str(source).endswith("-wal"):
                raise PermissionError(errno.EACCES, "held")
            real(source, target)

        with self._called_damaged(), patch.object(os, "replace", move):
            self.assertEqual(self._purge(), (503, "storage.locked"))
        self.assertEqual(self._all_files(), before)
        self._assert_sound(LOGGED)

    def test_a_main_file_torn_while_its_log_was_written_back_is_sound_with_the_log(self) -> None:
        """What stopping in a checkpoint leaves. Reading it changes neither file nor log."""
        file, log = self._tear_the_file_its_log_makes_whole()
        self.assertIsNone(damaged_worlds.damage_state(self.world, self.paths))
        self.assertEqual(self._purge()[0], 404)
        self._listed()
        self.assertEqual(self.database.read_bytes(), file)
        self.assertEqual(Path(f"{self.database}-wal").read_bytes(), log)
        self._assert_sound(LOGGED)

    # ------------------------------------------------------------------ a stop anywhere

    def _after_a_stop(self, look: str) -> None:
        """The first thing that happens after the process is started again."""
        if look == "start":
            self.worlds.prepare()
        elif look == "save":
            status, envelope, _ = self.server.json("GET", f"/api/manuscript?world={self.world}")
            self.assertEqual(status, 200, "an open tab must find its world again")
            self.assertEqual(envelope["payload"]["chapters"][0]["body"], LOGGED)
        elif look == "open":
            self.assertEqual(self._post("/api/worlds/open", {"id": self.world})[0], 200)
        elif look == "again":
            self.assertEqual(self._purge()[0], 404)

    def test_a_stop_anywhere_gives_a_sound_world_back_with_its_log(self) -> None:
        """Moved away, or halfway back: file and log may lie in two places."""
        self._keep_copies()
        for look in ("list", "start", "save", "open", "again"):
            stopped = 0
            for after in range(20):
                self._leave_text_in_the_log()
                before = self._all_files()
                with self.subTest(look=look, after=after):
                    try:
                        with self._called_damaged(), self._stopping(after):
                            self.worlds.purge_damaged(self.world, OWNER)
                    except Stop:
                        stopped += 1
                    except FileNotFoundError:
                        self.assertEqual(self._all_files(), before)
                        break
                    self._after_a_stop(look)
                    self._assert_sound(LOGGED)
                    self.assertTrue(
                        set(before) - {f"worlds/{self.database.name}-wal"} <= set(self._all_files())
                    )
            self.assertGreaterEqual(stopped, 4, "away and back are four moves")

    def test_a_stop_anywhere_leaves_a_damaged_world_listed_and_removable(self) -> None:
        for owner in (OWNER, "author"):
            finished, stops = False, 0
            for after in range(80):
                with self.subTest(owner=owner, after=after):
                    self._make()
                    self._keep_copies()
                    if owner != OWNER:
                        for path in (self.database, *self.backups.glob("backup-*.sqlite3")):
                            with contextlib.closing(sqlite3.connect(path)) as opened, opened:
                                opened.execute(
                                    "INSERT OR REPLACE INTO meta VALUES('owner_sub',?)", (owner,)
                                )
                        shutil.rmtree(self.paths.data / "history" / self.world)
                    self._damage("header")
                    Path(f"{self.database}-wal").write_bytes(b"newest text may be here" * 50)
                    try:
                        with self._stopping(after):
                            self.worlds.purge_damaged(self.world, owner)
                        finished = True
                    except Stop:
                        stops += 1
                    if after % 2:
                        self.worlds.prepare()
                    listed = self._listed(owner).get(self.world)
                    if self.database.exists() or self._set_aside():
                        assert listed is not None, "a removal that stopped is listed"
                        self.assertIs(listed["damaged"], True)
                        self.assertEqual(listed["title"], "Kaputte Welt")
                        self.assertTrue(self.worlds.purge_damaged(self.world, owner))
                    self.assertNotIn(self.world, self._listed(owner))
                    self.worlds.prepare()
                    self.assertEqual(
                        self._all_files(), {}, "nothing of it stays, its title neither"
                    )
                if finished:
                    break
            self.assertTrue(finished)
            self.assertGreater(stops, 12)

    def test_a_stop_while_a_damaged_world_is_put_aside_leaves_it_restorable(self) -> None:
        backup = self._keep_backup()
        real = damaged_worlds.put_aside
        for after in range(4):
            self._damage("header")
            log = f"log {after}".encode() * 50
            Path(f"{self.database}-wal").write_bytes(log)

            def stopping(world_id: str, paths: Any, _after: int = after) -> Path:
                with self._stopping(_after):
                    return real(world_id, paths)

            with self.subTest(after=after):
                with (
                    patch.object(damaged_worlds, "put_aside", stopping),
                    contextlib.suppress(Stop),
                ):
                    self.server.application.application.damaged_worlds.restore(
                        self.world, OWNER, "local", backup
                    )
                status, answer, _ = self._restore("local", backup)
                if status != 200:
                    self.assertEqual(answer["error"]["code"], WorldNotDamaged.code)
                self._assert_restored(log)

    def _assert_restored(self, log: bytes) -> None:
        """The old log lies beside the file it belongs to, never beside the new world."""
        self.assertEqual(self._text(), TEXT)
        self.assertNotIn("damaged", self._listed()[self.world])
        kept = self._set_aside()[-1]
        self.assertEqual(Path(f"{kept}-wal").read_bytes(), log)
        place = Path(f"{self.database}-wal")
        self.assertFalse(place.exists() and log in place.read_bytes())

    # ------------------------------------------------------------------ the note

    def _stop_before_the_file_goes(self) -> None:
        with (
            patch.object(world_catalog, "_remove_database_files", side_effect=Stop),
            self.assertRaises(Stop),
        ):
            self.worlds.purge_damaged(self.world, OWNER)

    def test_the_note_of_a_removal_counts_only_while_the_file_is_missing(self) -> None:
        self._damage("header")
        self._stop_before_the_file_goes()
        note = self.backups / damaged_worlds.DAMAGED_DIR / set_aside.NOTE_NAME
        self.assertIn("Kaputte Welt", note.read_text("utf-8"))
        self.assertEqual(self._listed()[self.world]["title"], "Kaputte Welt")
        self.database.write_bytes(b"\x01" * 4096)
        self.assertEqual(damaged_worlds.copies_meta(self.world, self.paths), [])
        self.worlds.prepare()
        self.assertFalse(note.exists())
        self.assertTrue(self._set_aside())

    def test_the_note_goes_when_the_world_is_restored(self) -> None:
        backup = self._keep_backup()
        self._damage("header")
        with (
            patch.object(damaged_worlds, "_remove_entries", side_effect=Stop),
            self.assertRaises(Stop),
        ):
            self.worlds.purge_damaged(self.world, OWNER)
        note = self.backups / damaged_worlds.DAMAGED_DIR / set_aside.NOTE_NAME
        self.assertTrue(note.exists())
        status, answer, _ = self._restore("local", backup)
        self.assertEqual(status, 200, answer)
        self.assertFalse(note.exists())

    def test_a_world_that_is_back_between_two_removals_keeps_what_is_left(self) -> None:
        """Another process restored it while a removal ran (F-522-3)."""
        steps = (
            (damaged_worlds, "_write_note"),
            (damaged_worlds, "remove_restore_leftovers"),
            (world_catalog, "_purge_restore_orphans"),
            (world_catalog, "_purge_migration_copies"),
        )
        for owner, name in steps:
            with self.subTest(name):
                self._make()
                self._keep_version()
                backup = self._keep_backup()
                good = (self.backups / backup).read_bytes()
                self._damage("header")
                history = {path for path in self._all_files() if path.startswith("history/")}
                self.assertTrue(history)
                real = getattr(owner, name)

                def restored(*args: Any, _real: Any = real, _good: bytes = good, **options: Any):
                    _real(*args, **options)
                    self.database.write_bytes(_good)

                with patch.object(owner, name, restored):
                    self.assertEqual(self._purge(), (503, "storage.locked"))
                self.assertEqual(self._text(), TEXT)
                self.assertTrue((self.backups / backup).exists())
                if name != "_purge_migration_copies":  # the versions went in the step before
                    self.assertLessEqual(history, set(self._all_files()))

    def test_a_restore_keeps_a_log_at_the_place_of_a_file_put_aside(self) -> None:
        """N7: a log that belongs to no file any more is kept, as a restore elsewhere does."""
        stray = b"Y: a log at the world's place. " * 40
        backup = self._keep_backup()
        self._damage("header")
        Path(f"{self.database}-wal").write_bytes(b"X: the damaged file's own log. " * 40)
        damaged_worlds.put_aside(self.world, self.paths)
        Path(f"{self.database}-wal").write_bytes(stray)
        self.assertEqual(self._restore("local", backup)[0], 200)
        kept = [path for path in self.paths.worlds.glob(f"{self.database.name}-wal.orphan-*")]
        self.assertEqual([path.read_bytes() for path in kept], [stray])
        self.assertEqual(self._text(), TEXT)

    def test_a_sound_file_without_a_world_is_not_listed_as_held(self) -> None:
        """F-522-5: a creation that stopped right after opening the file leaves one."""
        stray = self.paths.worlds / f"{'a' * 32}.sqlite3"
        for name, make in {
            "empty": lambda: connect(stray).close(),
            "foreign table": lambda: _foreign_table(stray),
        }.items():
            with self.subTest(name), patch.object(adapter_module, "_HELD_WAIT_SECONDS", 0):
                make()
                self.assertNotIn("a" * 32, self._listed())
                self.assertNotIn("a" * 32, self._listed())
                stray.unlink()

    def test_a_restore_that_stopped_after_opening_the_file_can_be_done_again(self) -> None:
        """F-522-6: the empty file it left counts as missing while one is put aside."""
        backup = self._keep_backup()
        self._damage("header")
        damaged_worlds.put_aside(self.world, self.paths)
        connect(self.database).close()  # the state a stop after `connect(db_path)` leaves
        listed = self._listed()[self.world]
        self.assertIs(listed.get("damaged"), True)
        self.assertNotIn("held", listed)
        before = sorted(self.backups.glob("backup-*.sqlite3"))
        status, answer, _ = self._restore("local", backup)
        self.assertEqual(status, 200, answer)
        self.assertEqual(self._text(), TEXT)
        self.assertEqual(sorted(self.backups.glob("backup-*.sqlite3")), before)

    def test_a_sound_file_put_aside_goes_back_over_a_file_without_a_world(self) -> None:
        """F-522-6, neighbour: what is at the place holds nothing, the file put aside the world."""
        self._keep_backup()
        _settle(self.database)
        folder = self.backups / "damaged"
        folder.mkdir(parents=True, exist_ok=True)
        aside = folder / "world-20260101-000000-000000.sqlite3"
        shutil.move(self.database, aside)
        connect(self.database).close()
        with patch.object(adapter_module, "_HELD_WAIT_SECONDS", 0):
            listed = self._listed()[self.world]
        self.assertNotIn("held", listed)
        self.assertNotIn("damaged", listed)
        self.assertFalse(aside.exists())
        self._assert_sound(TEXT)

    def test_an_empty_log_at_either_place_does_not_keep_a_sound_file_aside(self) -> None:
        """T-604: Apple's SQLite leaves an empty log after a clean close, and it is no log. The
        log with the text is found and stays with its file, at whichever place it lies."""
        self._leave_text_in_the_log()
        file, log = self.database.read_bytes(), Path(f"{self.database}-wal").read_bytes()
        folder = self.backups / "damaged"
        folder.mkdir(parents=True, exist_ok=True)
        aside = folder / "world-20260101-000000-000000.sqlite3"
        for name, at_place, at_aside in (
            ("the text beside the file put aside", b"", log),
            ("the text at the place of the world", log, b""),
        ):
            with self.subTest(name), patch.object(adapter_module, "_HELD_WAIT_SECONDS", 0):
                world_catalog._remove_database_files(self.database)
                aside.write_bytes(file)
                Path(f"{self.database}-wal").write_bytes(at_place)
                Path(f"{aside}-wal").write_bytes(at_aside)
                self._assert_sound(LOGGED)
                self.assertFalse(Path(f"{aside}-wal").exists())

    def test_a_torn_file_with_an_empty_log_beside_it_gets_the_one_left_at_the_place(self) -> None:
        """T-604: judged without its log, a whole world would be listed as damaged."""
        self._tear_the_file_its_log_makes_whole()
        folder = self.backups / "damaged"
        folder.mkdir(parents=True, exist_ok=True)
        aside = folder / "world-20260101-000000-000000.sqlite3"
        shutil.move(self.database, aside)
        Path(f"{aside}-wal").write_bytes(b"")
        self._assert_sound(LOGGED)

    def test_an_empty_log_put_aside_never_replaces_the_one_at_the_place(self) -> None:
        self._leave_text_in_the_log()
        log = Path(f"{self.database}-wal").read_bytes()
        self.backups.mkdir(parents=True, exist_ok=True)
        aside = self.backups / "aside.sqlite3"
        shutil.move(self.database, aside)
        Path(f"{aside}-wal").write_bytes(b"")
        set_aside._put_back(aside, self.database)
        self.assertEqual(Path(f"{self.database}-wal").read_bytes(), log)
        self.assertFalse(Path(f"{aside}-wal").exists())
        self._assert_sound(LOGGED)

    def test_a_file_without_a_world_that_holds_anything_is_kept_not_removed(self) -> None:
        """F-522-7: only an empty file goes; one with a table or an open journal is set aside."""
        journal = b"J: an open rollback journal. " * 40
        for name, make in {
            "a foreign table with a row": lambda: _foreign_table(self.database, row=True),
            "an open rollback journal": lambda: (
                connect(self.database).close(),
                Path(f"{self.database}-journal").write_bytes(journal),
            ),
        }.items():
            with self.subTest(name):
                self._make()
                backup = self._keep_backup()
                self._damage("header")
                damaged_worlds.put_aside(self.world, self.paths)
                make()
                content = {
                    path.name: path.read_bytes()
                    for path in self.paths.worlds.glob(f"{self.database.name}*")
                    # The index is rebuilt from the log; an empty log holds nothing.
                    if not path.name.endswith("-shm") and path.stat().st_size
                }
                self.assertIs(self._listed()[self.world].get("damaged"), True)
                kept = {
                    path.name.split(".orphan-")[0]: path.read_bytes()
                    for path in self.paths.worlds.glob(f"{self.database.name}*.orphan-*")
                }
                self.assertEqual(kept, content)
                self.assertEqual(self._restore("local", backup)[0], 200)
                self.assertEqual(self._text(), TEXT)

    def _linked_empty_database(self, name: str) -> Path:
        """A link at the world's place to a database elsewhere that holds only its header."""

        target = Path(self.paths.data) / f"elsewhere-{name}-{self.world}.sqlite3"
        connect(target).close()
        try:
            os.symlink(target, self.database)
        except OSError:
            self.skipTest("cannot create a file symlink on this machine")
        return target

    def test_a_linked_world_with_a_log_or_journal_is_not_empty(self) -> None:
        """T-611: the sidecars of a linked world lie beside its target or beside the link."""
        for place in ("target", "link"):
            for suffix in ("-wal", "-journal"):
                with self.subTest(place=place, suffix=suffix):
                    self._make()
                    self.database.unlink()
                    target = self._linked_empty_database(f"{place}{suffix}")
                    self.assertTrue(world_state.is_empty_database(self.database))
                    sidecar = Path(f"{target if place == 'target' else self.database}{suffix}")
                    sidecar.write_bytes(b"X: something. " * 40)
                    self.assertFalse(world_state.is_empty_database(self.database))

    def test_a_linked_world_with_an_open_journal_keeps_its_link(self) -> None:
        """T-611: kept like a plain file (D-641): the link is renamed, never removed."""
        journal = b"J: an open rollback journal. " * 40
        for place in ("target", "link"):
            with self.subTest(place):
                self._make()
                backup = self._keep_backup()
                self._damage("header")
                damaged_worlds.put_aside(self.world, self.paths)
                target = self._linked_empty_database(place)
                Path(f"{target if place == 'target' else self.database}-journal").write_bytes(
                    journal
                )

                self.assertIs(self._listed()[self.world].get("damaged"), True)

                orphans = [
                    path
                    for path in self.paths.worlds.glob(f"{self.database.name}.orphan-*")
                    if path.is_symlink()
                ]
                self.assertEqual(len(orphans), 1, "the link was removed")
                self.assertEqual(orphans[0].resolve(), target.resolve())
                if place == "target":
                    kept = Path(f"{target}-journal")
                else:
                    (kept,) = self.paths.worlds.glob(f"{self.database.name}-journal.orphan-*")
                self.assertEqual(kept.read_bytes(), journal)
                self.assertEqual(self._restore("local", backup)[0], 200)
                self.assertEqual(self._text(), TEXT)

    def _link_to_nothing(self, form: str = "absolute") -> Path:
        """A link at the world's place that leads to a missing file in a folder that exists:
        by an absolute path, by a relative one, or through a second link."""

        folder = Path(self.paths.data) / f"elsewhere-{self.world}"
        folder.mkdir()
        target = folder / "world.sqlite3"
        links = {"absolute": [(self.database, target)]}
        links["relative"] = [(self.database, Path(os.path.relpath(target, self.database.parent)))]
        middle = Path(self.paths.data) / f"middle-{self.world}"
        links["chain"] = [(middle, target), (self.database, middle)]
        try:
            for link, leads_to in links[form]:
                os.symlink(leads_to, link)
        except OSError as error:
            # Only Windows without the privilege cannot make one; anything else is a failure.
            if getattr(error, "winerror", None) != 1314:
                raise
            self.skipTest("cannot create a file symlink on this machine")
        return target

    def _restore_through_a_link_to_nothing(self, form: str) -> None:
        for suffix in ("-wal", "-journal"):
            with self.subTest(suffix):
                self._make()
                backup = self._keep_backup()
                self._damage("header")
                damaged_worlds.put_aside(self.world, self.paths)
                target = self._link_to_nothing(form)
                beside_target = b"T: unfinished, beside the missing target. " * 40
                beside_link = b"L: unfinished, beside the link. " * 40
                Path(f"{target}{suffix}").write_bytes(beside_target)
                Path(f"{self.database}{suffix}").write_bytes(beside_link)

                self.assertEqual(self._restore("local", backup)[0], 200)

                kept = target.parent.glob(f"{target.name}{suffix}.orphan-*")
                self.assertEqual([path.read_bytes() for path in kept], [beside_target])
                self.assertFalse(Path(f"{self.database}{suffix}").exists())
                # Beside the link, a log is gathered with the damaged files before the logs
                # are set aside; a journal is set aside where it lies.
                if suffix == "-wal":
                    damaged = self.backups / damaged_worlds.DAMAGED_DIR
                    gathered = damaged.glob("world-*.sqlite3-wal")
                else:
                    gathered = self.paths.worlds.glob(f"{self.database.name}-journal.orphan-*")
                self.assertEqual([path.read_bytes() for path in gathered], [beside_link])
                self.assertEqual(self._text(), TEXT)

    def test_a_restore_through_a_link_to_nothing_keeps_what_lies_beside_both_places(self) -> None:
        """T-613: SQLite's Unix code makes the new world at the target and would drop these."""
        self._restore_through_a_link_to_nothing("absolute")

    def test_a_restore_through_a_relative_link_to_nothing_keeps_both_places(self) -> None:
        """A relative link is read against its own folder, not the working folder."""
        self._restore_through_a_link_to_nothing("relative")

    def test_a_restore_through_a_chain_of_links_to_nothing_keeps_both_places(self) -> None:
        """The new world is made at the end of the chain, not at the second link."""
        self._restore_through_a_link_to_nothing("chain")

    def test_a_log_held_beside_a_link_s_target_puts_the_others_back(self) -> None:
        """All of it or nothing, over both places."""
        self._damage("header")
        damaged_worlds.put_aside(self.world, self.paths)
        target = self._link_to_nothing()
        logs = [Path(f"{self.database}-journal"), Path(f"{target.resolve()}-journal")]
        for log in logs:
            log.write_bytes(b"J" * 100)
        real = installing.os.rename

        def rename(source: Any, destination: Any) -> None:
            if Path(source) == logs[1]:
                raise OSError(errno.EBUSY, "held")
            real(source, destination)

        with (
            patch.object(installing, "HELD_RETRY_DELAYS", ()),
            patch.object(installing.os, "rename", rename),
            self.assertRaises(OSError),
        ):
            installing.set_orphans_aside(self.database)
        self.assertEqual([log.read_bytes() for log in logs], [b"J" * 100] * 2)
        self.assertEqual(list(self.paths.data.rglob("*.orphan-*")), [])

        installing.set_orphans_aside(self.database)
        for log in logs:
            kept = log.parent.glob(f"{log.name}.orphan-*")
            self.assertEqual([path.read_bytes() for path in kept], [b"J" * 100])

    # ------------------------------------------------------------------ held logs (T-535)

    def _strays_beside_a_world_put_aside(self) -> str:
        backup = self._keep_backup()
        self._damage("header")
        Path(f"{self.database}-wal").write_bytes(b"X: the damaged file's own log. " * 40)
        damaged_worlds.put_aside(self.world, self.paths)
        Path(f"{self.database}-wal").write_bytes(b"Y: a log at the world's place. " * 40)
        Path(f"{self.database}-journal").write_bytes(b"J: a journal at the place. " * 40)
        return backup

    @contextlib.contextmanager
    def _renames_refused(
        self, suffix: str, times: int | None = None, *, held: bool = True
    ) -> Iterator[list[str]]:
        """Renaming the log at the place is refused (`times` times): by another program that
        holds it (Windows' sharing violation, 32), or for want of rights (`held=False`)."""
        real = os.rename
        refused: list[str] = []

        def rename(source: Any, target: Any, *args: Any, **options: Any) -> None:
            if str(source).endswith(suffix) and (times is None or len(refused) < times):
                refused.append(str(source))
                error = PermissionError(errno.EACCES, "refused")
                if held:
                    setattr(error, "winerror", 32)  # noqa: B010 - unknown off Windows
                raise error
            real(source, target, *args, **options)

        delays = (0, 0, 0, 0, 0) if held else installing.HELD_RETRY_DELAYS
        with (
            patch.object(installing, "HELD_RETRY_DELAYS", delays),
            patch.object(installing.os, "rename", rename),
        ):
            yield refused

    def test_a_log_refused_for_want_of_rights_answers_read_only_at_once(self) -> None:
        """F-535-1: nobody holds the file, so waiting cannot help; T-518's answer, unchanged."""
        backup = self._strays_beside_a_world_put_aside()
        before = self._all_files()
        with self._renames_refused("-journal", held=False) as refused:
            started = time.monotonic()
            status, answer, _ = self._restore("local", backup)
            took = time.monotonic() - started
        self.assertEqual((status, answer["error"]["code"]), (503, "storage.read_only"))
        self.assertEqual(len(refused), 1)
        self.assertLess(took, sum(installing.HELD_RETRY_DELAYS) / 2)
        self.assertEqual(self._all_files(), before)

    def test_a_log_gone_between_the_look_and_the_renaming_does_not_stop_a_restore(self) -> None:
        """F-535-2: another program took the log away; the rest is set aside as usual."""
        backup = self._strays_beside_a_world_put_aside()
        journal = Path(f"{self.database}-journal").read_bytes()
        real = installing.os.rename

        def rename(source: Any, target: Any) -> None:
            if str(source).endswith("-wal") and ".orphan-" in str(target):
                Path(source).unlink()
            real(source, target)

        with patch.object(installing.os, "rename", rename):
            status, _, _ = self._restore("local", backup)
        self.assertEqual(status, 200)
        kept = {
            path.name.split(".orphan-")[0]: path.read_bytes()
            for path in self.paths.worlds.glob("*.orphan-*")
        }
        self.assertEqual(kept, {f"{self.database.name}-journal": journal})
        self.assertEqual(self._text(), TEXT)

    def test_a_log_still_there_after_a_missing_file_answer_stops_the_restore(self) -> None:
        """F-535-3: a name too long for Windows answers FileNotFoundError, the log stays."""
        backup = self._strays_beside_a_world_put_aside()
        before = self._all_files()
        real = installing.os.rename

        def rename(source: Any, target: Any) -> None:
            if str(source).endswith("-journal") and ".orphan-" in str(target):
                raise FileNotFoundError(2, "The filename or extension is too long", str(target))
            real(source, target)

        with patch.object(installing.os, "rename", rename):
            status, answer, _ = self._restore("local", backup)
        self.assertEqual(status, 400)
        self.assertEqual(answer["error"]["code"], "backup.restore_failed")
        self.assertEqual(self._all_files(), before)

    def test_a_restore_waits_for_a_held_log_then_answers_busy_with_nothing_changed(self) -> None:
        backup = self._strays_beside_a_world_put_aside()
        before = self._all_files()
        for name, suffix in {
            "the first log": "-wal",
            "the second, the first moved": "-journal",
        }.items():
            with self.subTest(name), self._renames_refused(suffix) as refused:
                status, answer, _ = self._restore("local", backup)
                self.assertEqual((status, answer["error"]["code"]), (503, "storage.locked"))
                self.assertEqual(len(refused), 6)  # the first try and five more
                self.assertEqual(self._all_files(), before)
        status, _, _ = self._restore("local", backup)
        self.assertEqual(status, 200)
        kept = sorted(
            path.name.split(".orphan-")[0] for path in self.paths.worlds.glob("*.orphan-*")
        )
        self.assertEqual(kept, [f"{self.database.name}-journal", f"{self.database.name}-wal"])
        self.assertEqual(self._text(), TEXT)

    def test_every_restore_route_over_a_held_log_answers_busy_without_a_traceback(self) -> None:
        """T-535: the routes that set logs at a missing world's place aside, over HTTP."""
        version = self._keep_version()
        backup = self._strays_beside_a_world_put_aside()
        before = self._all_files()
        for source, ref in {"local": backup, "version": version}.items():
            with (
                self.subTest(source),
                self._renames_refused("-journal"),
                logged_events(self.server) as seen,
            ):
                status, answer, _ = self._restore(source, ref)
                self.assertEqual((status, answer["error"]["code"]), (503, "storage.locked"))
                self.assertEqual(self._all_files(), before)
                names = [name for name, _ in seen]
                self.assertNotIn("http.unhandled", names)
                self.assertFalse([f for _, f in seen if "traceback" in f or "exc_info" in f])
        self.assertEqual(self._restore("version", version)[0], 200)
        self.assertEqual(self._text(), TEXT)

    def test_a_log_held_for_a_moment_does_not_stop_a_restore(self) -> None:
        backup = self._strays_beside_a_world_put_aside()
        with self._renames_refused("-wal", times=2) as refused:
            self.assertEqual(self._restore("local", backup)[0], 200)
        self.assertEqual(len(refused), 2)
        self.assertEqual(self._text(), TEXT)

    @unittest.skipUnless(WINDOWS, "only Windows refuses to rename an open file")
    def test_a_log_another_program_really_holds_stops_a_restore_as_busy(self) -> None:
        backup = self._strays_beside_a_world_put_aside()
        before = self._all_files()
        with patch.object(installing, "HELD_RETRY_DELAYS", (0, 0, 0, 0, 0)):
            with real_hold(Path(f"{self.database}-journal")):
                status, answer, _ = self._restore("local", backup)
            self.assertEqual((status, answer["error"]["code"]), (503, "storage.locked"))
            self.assertEqual(self._all_files(), before)
            self.assertEqual(self._restore("local", backup)[0], 200)

    def test_installing_a_world_stops_as_busy_before_anything_moves(self) -> None:
        staged = Path(self.temp.name) / "staged.sqlite3"
        shutil.copy(self.backups / self._keep_backup(), staged)
        target = Path(self.temp.name) / "new" / "world.sqlite3"
        target.parent.mkdir()
        Path(f"{target}-wal").write_bytes(b"W" * 100)
        Path(f"{target}-journal").write_bytes(b"J" * 100)
        with self._renames_refused("-journal"):
            with self.assertRaises(OSError) as raised:
                installing.install_world(staged, target)
        self.assertEqual(raised.exception.errno, errno.EBUSY)
        self.assertEqual(
            sorted(path.name for path in target.parent.iterdir()),
            ["world.sqlite3-journal", "world.sqlite3-wal"],
        )
        self.assertEqual(Path(f"{target}-wal").read_bytes(), b"W" * 100)

    # ------------------------------------------------------------------ guards (F-522-4)

    def _older_sound_file(self) -> Path:
        """A sound older file among those put aside, from an earlier stop."""
        self._save_text("ALT: der zur Seite gelegte Stand.")
        _settle(self.database)
        folder = self.backups / "damaged"
        folder.mkdir(parents=True, exist_ok=True)
        older = folder / "world-20260101-000000-000000.sqlite3"
        shutil.copy(self.database, older)
        self._save_text(TEXT)
        _settle(self.database)
        return older

    def test_a_removal_judges_every_file_put_aside_and_keeps_a_sound_older_one(self) -> None:
        self._keep_backup()
        self._older_sound_file()
        self._damage("header")
        self.assertNotEqual(self._purge()[0], 200)
        self.assertEqual(self._text(), "ALT: der zur Seite gelegte Stand.")

    def test_nothing_is_put_back_over_a_log_at_the_worlds_place(self) -> None:
        stray = b"Y: a log at the world's place. " * 40
        self._keep_backup()
        self._leave_text_in_the_log()
        folder = self.backups / "damaged"
        folder.mkdir(parents=True, exist_ok=True)
        aside = folder / "world-20260101-000000-000000.sqlite3"
        os.replace(self.database, aside)
        os.replace(f"{self.database}-wal", f"{aside}-wal")
        place = Path(f"{self.database}-wal")
        place.write_bytes(stray)
        log = Path(f"{aside}-wal").read_bytes()
        with patch.object(adapter_module, "_HELD_WAIT_SECONDS", 0):
            self.assertIs(self._listed()[self.world]["held"], True)
        self.assertEqual(place.read_bytes(), stray)
        self.assertEqual(Path(f"{aside}-wal").read_bytes(), log)
        self.assertFalse(self.database.exists())

    def test_a_held_file_among_those_put_aside_makes_the_world_held(self) -> None:
        self._keep_backup()
        older = self._older_sound_file()
        self._damage("header")
        damaged_worlds.put_aside(self.world, self.paths)
        with simulated_hold(older), patch.object(adapter_module, "_HELD_WAIT_SECONDS", 0):
            self.assertIs(self._listed()[self.world]["held"], True)
            self.assertEqual(self._purge(), (503, "storage.locked"))
        self.assertTrue(older.exists())
        self._listed()  # free again: the sound file goes back to its place
        self.assertEqual(self._text(), "ALT: der zur Seite gelegte Stand.")

    def test_an_sqlite_refusal_that_is_no_damage_makes_the_world_held(self) -> None:
        self._keep_copies()
        before = self._all_files()
        real = sqlite3.connect

        def connected(database: Any, *args: Any, **options: Any) -> Any:
            name = str(database).replace("\\", "/")
            if f"{self.world}.sqlite3" in name or (self.world in name and "/damaged/" in name):
                raise sqlite3.OperationalError("database is locked")
            return real(database, *args, **options)

        with (
            patch.object(sqlite3, "connect", connected),
            patch.object(adapter_module, "_HELD_WAIT_SECONDS", 0),
        ):
            self.assertIs(self._listed()[self.world]["held"], True)
            self.assertEqual(self._purge(), (503, "storage.locked"))
        self.assertEqual(self._all_files(), before)
        self._assert_sound(TEXT)

    def test_a_world_that_is_back_stops_a_removal_before_its_backups_go(self) -> None:
        """Another process restored it meanwhile."""
        backup = self._keep_backup()
        good = (self.backups / backup).read_bytes()
        self._damage("header")
        real = world_catalog._purge_migration_copies

        def restored(*args: Any, **options: Any) -> None:
            real(*args, **options)
            self.database.write_bytes(good)

        with patch.object(world_catalog, "_purge_migration_copies", restored):
            self.assertEqual(self._purge(), (503, "storage.locked"))
        self.assertEqual(self._text(), TEXT)
        self.assertTrue((self.backups / backup).exists())


if __name__ == "__main__":
    unittest.main()
