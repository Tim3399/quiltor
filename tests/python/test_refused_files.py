"""A file the system refuses never costs the author the unsaved text (T-518).

A 403 says "you may not", and the client keeps no draft for it. Every refusal here was a 403
before, measured for D-T-461-2; it is a 503 now, or no failure at all when only an old backup
could not be removed.
"""

from __future__ import annotations

import errno
import os
import sqlite3
import stat
import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path
from typing import Any, cast
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.bootstrap import (
    build_application_services,
    build_feature_availability,
    build_observability,
)
from quiltor.delivery.http import errors as http_errors
from quiltor.hosts.web import server as web_server
from quiltor.infrastructure.persistence.sqlite import config, restore, revisions
from quiltor.infrastructure.platform import system
from tests.python.test_example_world_preview import _Server

HELD = 32  # ERROR_SHARING_VIOLATION: another program has the file open


def refused(path: object, winerror: int | None = None) -> PermissionError:
    error = PermissionError(errno.EACCES, "Permission denied", str(path))
    if winerror is not None:
        cast(Any, error).winerror = winerror
    return error


def sqlite_error(code: int) -> sqlite3.OperationalError:
    error = sqlite3.OperationalError("refused")
    error.sqlite_errorcode = code
    return error


@contextmanager
def held(path: Path, *, others_may_read: bool = False):
    """What a virus scanner or a sync client does under Windows."""
    winapi: Any = __import__("_winapi")  # absent from the types of the other platforms
    handle = winapi.CreateFile(
        str(path), winapi.GENERIC_READ, int(others_may_read), 0, winapi.OPEN_EXISTING, 0, 0
    )
    try:
        yield
    finally:
        winapi.CloseHandle(handle)


class RefusedFileTests(unittest.TestCase):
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
        paths = config.SQLitePaths.from_data_directory(Path(self.temp.name))
        _, answer, _ = self.server.json(
            "POST", "/api/worlds/create", {"title": "Hafen", "backupUrl": ""}
        )
        self.world = answer["world"]["id"]
        self.database = paths.worlds / f"{self.world}.sqlite3"
        self.backups = paths.backups / self.world
        self.assertEqual(self._save("Gesichert.")[0], 200)

    def _read(self) -> dict[str, Any]:
        status, envelope, _ = self.server.json("GET", f"/api/manuscript?world={self.world}")
        self.assertEqual(status, 200, envelope)
        return envelope

    def _body(self) -> str:
        return self._read()["payload"]["chapters"][0]["body"]

    def _save(self, body: str) -> tuple[int, Any]:
        envelope = self._read()
        envelope["payload"]["chapters"] = [{"id": "k", "title": "K", "body": body, "note": ""}]
        envelope["payload"].pop("structure", None)
        revision = revisions.revision("manuscript", db_path=self.database)
        status, answer, _ = self.server.json(
            "PUT",
            f"/api/manuscript?world={self.world}",
            {**envelope, "revision": revision},
            {"If-Match": f'"{revision}"'},
        )
        return status, answer

    def _save_is_refused(self, code: str) -> None:
        status, answer = self._save("Ungesichert.")
        self.assertEqual((status, answer["error"]["code"]), (503, code))
        self.assertTrue(answer["error"]["retryable"])
        self.assertNotIn(self.world, str(answer))
        self.assertEqual(self._body(), "Gesichert.")

    def _due(self):
        return patch.object(restore, "_due", return_value=True)

    @contextmanager
    def _refusing(self, owner: Any, name: str, error: Any):
        """`owner.name` raises what `error` returns for its arguments, and works otherwise."""
        real = getattr(owner, name)

        def call(*arguments, **options):
            if (found := error(*arguments)) is not None:
                raise found
            return real(*arguments, **options)

        with patch.object(owner, name, call):
            yield

    def test_a_backup_folder_that_cannot_be_made_is_read_only_storage(self) -> None:
        def error(path, *_):
            return refused(path) if path == self.backups else None

        with self._due(), self._refusing(Path, "mkdir", error):
            self._save_is_refused("storage.read_only")
        self.assertEqual(self._save("Doch noch.")[0], 200)

    def test_a_new_copy_another_program_holds_is_locked_storage(self) -> None:
        def error(_source, target):
            return refused(target, HELD) if Path(target).name.startswith("backup-") else None

        with self._due(), self._refusing(os, "replace", error):
            self._save_is_refused("storage.locked")
        self.assertEqual(self._save("Doch noch.")[0], 200)

    def test_a_folder_of_damaged_copies_that_may_not_be_read_is_read_only_storage(self) -> None:
        def error(path, *_):
            return refused(path) if path.name == restore.CHECKED_NAME else None

        with self._refusing(Path, "exists", error):
            self._save_is_refused("storage.read_only")
        self.assertEqual(self._save("Doch noch.")[0], 200)

    # ------------------------------------------------------------ Held or read-only

    def test_only_a_holder_makes_an_unclear_refusal_a_busy_file(self) -> None:
        unclear = refused(self.database)
        read_only = sqlite_error(sqlite3.SQLITE_READONLY)
        closed = sqlite_error(sqlite3.SQLITE_CANTOPEN)
        locked, protected = (503, "storage.locked"), (503, "storage.read_only")
        unavailable = (503, "storage.unavailable")
        for error, who, expected in (
            (unclear, "holder", locked),
            (unclear, "nobody", locked),
            (unclear, "rights", protected),
            (read_only, "holder", locked),
            (read_only, "nobody", locked),
            (read_only, "rights", protected),
            (closed, "holder", locked),
            # What did not open may be another file or a drive that is gone: the disk's state
            # (D-674, T-547). The server keeps its http.unhandled line for a wrong path.
            (closed, "nobody", unavailable),
            (closed, "rights", unavailable),
        ):
            with (
                self.subTest(repr(error), who=who),
                patch.object(web_server, "who_refuses", return_value=who) as asked,
                patch.object(restore, "backup_if_due", side_effect=error),
            ):
                status, answer = self._save("Danach.")
                self.assertEqual((status, answer["error"]["code"]), expected)
                asked.assert_called_once_with(str(self.database))

    def test_a_refusal_that_is_clear_asks_nobody(self) -> None:
        for error in (
            refused(self.database, 5),
            refused(self.database, HELD),
            PermissionError("not yours"),
        ):
            with (
                self.subTest(repr(error)),
                patch.object(web_server, "who_refuses") as asked,
                patch.object(restore, "backup_if_due", side_effect=error),
            ):
                self._save("Danach.")
                asked.assert_not_called()

    @unittest.skipUnless(system.os_name() == "windows", "only Windows refuses an open file")
    def test_windows_tells_a_held_file_from_a_read_only_one(self) -> None:
        file = Path(self.temp.name) / "copy.bin"
        file.write_bytes(b"x")

        def opening(*_arguments, **_options) -> None:
            with file.open("r+b"):
                self.fail("the file could be opened")

        def answer() -> str:
            with patch.object(restore, "backup_if_due", side_effect=opening):
                status, answer = self._save("Danach.")
            self.assertEqual(status, 503, answer)
            return answer["error"]["code"]

        with held(file):
            self.assertEqual(answer(), "storage.locked")
        with held(file, others_may_read=True):
            self.assertEqual(answer(), "storage.locked")
        file.chmod(stat.S_IREAD)
        self.addCleanup(file.chmod, stat.S_IWRITE)
        self.assertEqual(answer(), "storage.read_only")

    @unittest.skipUnless(system.os_name() == "windows", "only Windows refuses an open file")
    def test_a_world_others_may_only_read_is_busy_and_a_read_only_one_is_not(self) -> None:
        def delete() -> str:
            status, answer, _ = self.server.json("POST", "/api/worlds/delete", {"id": self.world})
            self.assertEqual(status, 503, answer)
            return answer["error"]["code"]

        with held(self.database, others_may_read=True):
            self._save_is_refused("storage.locked")
            self.assertEqual(delete(), "storage.locked")
        self.database.chmod(stat.S_IREAD)
        self.addCleanup(self.database.chmod, stat.S_IWRITE)
        self._save_is_refused("storage.read_only")
        self.assertEqual(delete(), "storage.read_only")

    # ------------------------------------------------------------ Rotation

    def _fill_rotation(self) -> list[str]:
        for _ in range(restore.MAX_BACKUPS + 1):
            restore.backup_if_due(force=True, db_path=self.database, backups_dir=self.backups)
        names = self._names()
        self.assertEqual(len(names), restore.MAX_BACKUPS)
        return names

    def _names(self) -> list[str]:
        return sorted(path.name for path in self.backups.glob("backup-*.sqlite3"))

    def _rotation_lines(self) -> list[dict[str, Any]]:
        logger = self.server.application.observability.logger
        seen: list[dict[str, Any]] = []
        original = logger.event

        def event(level: str, name: str, **fields: Any) -> None:
            if name == "backup.rotation_failed":
                seen.append({"level": level, **fields})
            original(level, name, **fields)

        patcher = patch.object(type(logger), "event", staticmethod(event))
        patcher.start()
        self.addCleanup(patcher.stop)
        return seen

    def test_old_backups_that_cannot_be_removed_never_fail_a_save(self) -> None:
        old = self._fill_rotation()
        seen = self._rotation_lines()
        # Any OSError, not only a refusal: a file server answers "busy" (R1).
        held = {old[0]: refused(old[0], HELD), old[1]: OSError(errno.EBUSY, "busy", old[1])}
        asked: list[str] = []

        def error(path, *_):
            if path.name.startswith("backup-") and path.suffix == ".sqlite3":
                asked.append(path.name)
                return held.get(path.name)
            return None

        with self._due(), self._refusing(Path, "unlink", error):
            self.assertEqual(self._save("Eins.")[0], 200)
            # Nothing newer goes in place of the one that stays.
            self.assertEqual(self._names()[:-1], old)
            self.assertEqual(asked, [old[0]])
            asked.clear()
            self.assertEqual(self._save("Zwei.")[0], 200)
            self.assertEqual(self._names()[:-2], old)
            self.assertEqual(sorted(asked), old[:2], "each is tried again")
            # Both stay, and the third goes all the same.
            self.assertEqual(self._save("Drei.")[0], 200)
            self.assertEqual(self._names()[:-3], [*old[:2], *old[3:]])
        self.assertEqual(self._body(), "Drei.")
        line = {
            "level": "warning",
            "world_id": self.world,
            "error_type": "PermissionError",
            "errno": errno.EACCES,
            "errno_name": "EACCES",
        }
        busy = {**line, "error_type": "OSError", "errno": errno.EBUSY, "errno_name": "EBUSY"}
        self.assertEqual(seen, [line, busy, busy], "one line per backup made, not per file")

        with self._due():
            self.assertEqual(self._save("Vier.")[0], 200)
        self.assertEqual(self._names()[:-4], old[4:])
        self.assertEqual(len(self._names()), restore.MAX_BACKUPS)
        self.assertEqual(len(seen), 3)

    def test_an_old_backup_that_stays_never_fails_a_restore_and_is_reported(self) -> None:
        old = self._fill_rotation()
        self.assertEqual(self._save("Danach.")[0], 200)
        seen = self._rotation_lines()

        def error(path, *_):
            return refused(path, HELD) if path.name == old[0] else None

        with self._refusing(Path, "unlink", error):
            status, answer, _ = self.server.json(
                "POST", "/api/backups/restore", {"worldId": self.world, "name": old[-1]}
            )
        self.assertEqual(status, 200, answer)
        self.assertEqual(self._body(), "Gesichert.")
        self.assertEqual(self._names()[:-1], old)
        self.assertEqual(
            [(line["world_id"], line["errno_name"]) for line in seen], [(self.world, "EACCES")]
        )

    def test_the_new_backup_is_complete_before_an_old_one_is_removed(self) -> None:
        old = self._fill_rotation()
        found: list[str] = []

        def look(path, *_):
            if path.name == old[0]:
                new = self._names()[-1]
                self.assertNotIn(new, old)
                found.append(restore.check_copy(self.backups / new).health)
            return None

        with self._due(), self._refusing(Path, "unlink", look):
            self.assertEqual(self._save("Eins.")[0], 200)
        self.assertEqual(found, ["ok"])

    @unittest.skipUnless(
        system.os_name() == "windows", "only Windows refuses to remove an open file"
    )
    def test_an_old_backup_windows_holds_open_never_fails_a_save(self) -> None:
        old = self._fill_rotation()
        seen = self._rotation_lines()
        with (self.backups / old[0]).open("rb"), self._due():
            self.assertEqual(self._save("Eins.")[0], 200)
        self.assertEqual(self._names()[:-1], old)
        self.assertEqual([line["errno_name"] for line in seen], ["EACCES"])
        with self._due():
            self.assertEqual(self._save("Zwei.")[0], 200)
        self.assertEqual(self._names()[:-2], old[2:])

    @unittest.skipUnless(
        system.os_name() == "windows", "only Windows refuses to remove such a file"
    )
    def test_a_read_only_old_backup_never_fails_a_save(self) -> None:
        old = self._fill_rotation()
        (self.backups / old[0]).chmod(stat.S_IREAD)
        self.addCleanup((self.backups / old[0]).chmod, stat.S_IWRITE)
        with self._due():
            self.assertEqual(self._save("Eins.")[0], 200)
        self.assertEqual(self._names()[:-1], old)

    @unittest.skipUnless(system.os_name() == "windows", "only Windows refuses to move an open file")
    def test_a_new_copy_windows_holds_open_is_locked_storage(self) -> None:
        real = restore.check_copy
        handles = []

        def hold(path):
            checked = real(path)
            handles.append(path.open("rb"))
            return checked

        try:
            with self._due(), patch.object(restore, "check_copy", hold):
                self._save_is_refused("storage.locked")
        finally:
            for handle in handles:
                handle.close()

    # ------------------------------------------------------------ What stays a 403

    def test_the_world_of_another_account_stays_forbidden(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            services = build_application_services(
                build_feature_availability(),
                build_observability(),
                config.SQLitePaths.from_data_directory(Path(directory)),
            )
            world = services.worlds.create("Hafen", "", "author")
            with self.assertRaises(PermissionError) as caught:
                services.worlds.open(world["id"], "someone-else")
        answer = http_errors.from_exception(caught.exception)
        self.assertEqual((answer.status, answer.code), (403, "request.forbidden"))


if __name__ == "__main__":
    unittest.main()
