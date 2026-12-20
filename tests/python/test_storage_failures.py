"""Real SQLite storage errors preserve content and produce actionable HTTP failures."""

from __future__ import annotations

import ast
import errno
import json
import os
import sqlite3
import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path
from typing import Any, cast
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.delivery.http.errors import for_status, from_exception
from quiltor.infrastructure.persistence.sqlite import manuscript, revisions, schema

SOURCES = Path(__file__).resolve().parents[2] / "src" / "quiltor"
CONTRACTS = (
    Path(__file__).resolve().parents[2]
    / "contracts"
    / "fixtures"
    / "application-api"
    / "structured-error"
)


def state(body: str) -> dict:
    return {"chapters": [{"id": "chapter", "title": "Anfang", "body": body, "note": ""}]}


# On Windows errno.ESTALE is WSAESTALE (10070), a socket code: no file reports it (F-547-7).
FILE_ESTALE = () if errno.ESTALE >= 10000 else (errno.ESTALE,)


# The errno CPython derives on Windows from each Win32 code the tests use (PC/errmap.h).
WIN32_ERRNO = {
    **dict.fromkeys((3, 53, 67), errno.ENOENT),
    **dict.fromkeys((5, 21, 32, 10013), errno.EACCES),
    **dict.fromkeys((55, 59, 64, 121, 1117, 1167), errno.EINVAL),
    10024: errno.EMFILE,
}


def win32_error(winerror: int, message: str, path: str | None) -> OSError:
    """A Win32 failure as a failed call builds it, on every platform.

    On Windows this is CPython's own constructor. Elsewhere it ignores `winerror`, so the
    error is built from the errno Windows would derive (which also picks the subclass) and
    `winerror` is set by hand; the product reads both.
    """

    if os.name == "nt":
        return OSError(None, message, path, winerror)
    error = OSError(WIN32_ERRNO[winerror], message, path)
    cast(Any, error).winerror = winerror
    return error


class StorageFailureTests(unittest.TestCase):
    def test_real_storage_failures_keep_the_saved_revision_and_allow_retry(self):
        for failure in ("read_only", "full", "locked"):
            with self.subTest(failure=failure), tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "world.sqlite3"
                schema.initialize(path)
                revisions.save_with_revision("manuscript", state("Gesicherter Text."), 0, path)
                before = manuscript.load(path)
                draft = state("Neuer ungesicherter Text. " * 100_000)
                blocker = None
                if failure == "locked":
                    blocker = sqlite3.connect(path)
                    blocker.execute("BEGIN IMMEDIATE")

                @contextmanager
                def restricted_connection(database_path, *, failure=failure):
                    uri = (
                        f"{database_path.resolve().as_uri()}?mode=ro"
                        if failure == "read_only"
                        else str(database_path)
                    )
                    connection = sqlite3.connect(uri, uri=failure == "read_only", timeout=0.01)
                    connection.row_factory = sqlite3.Row
                    try:
                        if failure == "full":
                            page_count = connection.execute("PRAGMA page_count").fetchone()[0]
                            connection.execute(f"PRAGMA max_page_count={page_count}")
                        with connection:
                            yield connection
                    finally:
                        connection.close()

                try:
                    with (
                        patch.object(revisions, "connection", restricted_connection),
                        self.assertRaises(sqlite3.OperationalError) as caught,
                    ):
                        revisions.save_with_revision("manuscript", draft, 1, path)
                finally:
                    if blocker is not None:
                        blocker.rollback()
                        blocker.close()

                error = from_exception(caught.exception)
                self.assertEqual(error.code, f"storage.{failure}")
                self.assertEqual(error.status, 503)
                self.assertTrue(error.retryable)
                self.assertFalse(error.payload()["ok"])
                self.assertNotIn(str(path), str(error.payload()))
                self.assertEqual(manuscript.load(path), before)
                self.assertEqual(revisions.revision("manuscript", db_path=path), 1)
                self.assertEqual(revisions.save_with_revision("manuscript", draft, 1, path), 2)
                self.assertEqual(
                    manuscript.load(path)["chapters"][0]["body"], draft["chapters"][0]["body"]
                )

    def test_filesystem_failures_are_not_misrepresented_as_authentication_errors(self):
        for number, code in (
            (errno.ENOSPC, "storage.full"),
            (errno.EROFS, "storage.read_only"),
            (errno.EBUSY, "storage.locked"),
        ):
            with self.subTest(number=number):
                error = from_exception(OSError(number, "private filesystem detail"))
                self.assertEqual(error.code, code)
                self.assertEqual(error.status, 503)
                self.assertNotIn("private", str(error.payload()))
        self.assertEqual(from_exception(PermissionError("different owner")).status, 403)

    def _refusal(self, number: int, winerror: int | None = None) -> PermissionError:
        error = PermissionError(number, "private filesystem detail", "/private/world")
        if winerror is not None:
            cast(Any, error).winerror = winerror
        return error

    def test_what_the_system_refuses_is_storage_and_never_forbidden(self):
        for error, code in (
            (self._refusal(errno.EACCES), "storage.read_only"),
            (self._refusal(errno.EPERM), "storage.read_only"),
            (self._refusal(errno.EACCES, 5), "storage.read_only"),
            (self._refusal(errno.EACCES, 32), "storage.locked"),
            (self._refusal(errno.EACCES, 33), "storage.locked"),
        ):
            with self.subTest(errno=error.errno, winerror=getattr(error, "winerror", None)):
                answer = from_exception(error)
                self.assertEqual((answer.status, answer.code), (503, code))
                self.assertTrue(answer.retryable)
                self.assertEqual(answer.log_fields["errno"], error.errno)
                self.assertNotIn("private", str(answer))

    def test_a_network_failure_is_no_storage_failure(self):
        reset = ConnectionResetError(errno.ECONNRESET, "reset")
        cast(Any, reset).winerror = 10054
        for error in (self._refusal(errno.EACCES, 10013), reset):
            with self.subTest(type(error).__name__):
                answer = from_exception(error)
                self.assertEqual((answer.status, answer.code), (500, "application.internal_error"))
                self.assertEqual(answer.log_fields, for_status(500).log_fields)

    def test_a_missing_file_and_a_timeout_keep_their_answers(self):
        self.assertEqual(from_exception(FileNotFoundError(errno.ENOENT, "x")).status, 404)
        self.assertEqual(from_exception(TimeoutError(errno.ETIMEDOUT, "x")).status, 504)

    def _unavailable(self, error: Exception) -> None:
        answer = from_exception(error)
        self.assertEqual((answer.status, answer.code), (503, "storage.unavailable"))
        self.assertTrue(answer.retryable)
        self.assertNotIn("private", str(answer.payload()))

    def _sqlite(self, code: int) -> sqlite3.Error:
        error = sqlite3.OperationalError("private")
        cast(Any, error).sqlite_errorcode = code
        return error

    def test_a_disk_that_cannot_be_reached_is_unavailable(self):
        # D-674: a state of the disk a retry can outlast, never "internal error".
        for number in (errno.EIO, *FILE_ESTALE, errno.EMFILE, errno.ENFILE):
            with self.subTest(errno=errno.errorcode[number]):
                self._unavailable(OSError(number, "private", "/private/world"))
        for code in (
            sqlite3.SQLITE_IOERR,
            sqlite3.SQLITE_IOERR_READ,
            sqlite3.SQLITE_IOERR_WRITE,
            sqlite3.SQLITE_IOERR_FSYNC,
            sqlite3.SQLITE_CANTOPEN,
        ):
            with self.subTest(sqlite=code):
                self._unavailable(self._sqlite(code))

    def test_a_drive_windows_reports_gone_is_unavailable(self):
        # Whatever errno CPython derives (EACCES, ENOENT, EINVAL): the Win32 code decides.
        for winerror in (21, 53, 55, 59, 64, 67, 121, 1117, 1167):
            with self.subTest(winerror=winerror):
                self._unavailable(win32_error(winerror, "private", "/private/world"))

    def test_a_socket_code_is_no_disk(self):
        # F-547-7: WSAEMFILE arrives as EMFILE, WSAESTALE as errno.ESTALE on Windows.
        for error in (win32_error(10024, "x", None), OSError(10070, "x")):
            with self.subTest(errno=error.errno):
                answer = from_exception(error)
                self.assertEqual((answer.status, answer.code), (500, "application.internal_error"))
                self.assertEqual(answer.log_fields, {})

    def test_a_short_read_and_running_out_of_memory_stay_defects(self):
        for error in (self._sqlite(sqlite3.SQLITE_IOERR_SHORT_READ), MemoryError()):
            with self.subTest(type(error).__name__):
                answer = from_exception(error)
                self.assertEqual((answer.status, answer.code), (500, "application.internal_error"))

    def test_other_win32_codes_keep_their_answers(self):
        # A refusal, a held file, a missing path and a firewall are no lost drive.
        for winerror, expected in (
            (5, (503, "storage.read_only")),
            (32, (503, "storage.locked")),
            (3, (404, "request.not_found")),
            (10013, (500, "application.internal_error")),
        ):
            with self.subTest(winerror=winerror):
                answer = from_exception(win32_error(winerror, "private", "/private/world"))
                self.assertEqual((answer.status, answer.code), expected)

    def test_the_answer_matches_the_contract_fixture(self):
        fixture = json.loads(
            (CONTRACTS / "storage-unavailable.v1.json").read_text(encoding="utf-8")
        )
        self.assertEqual(from_exception(OSError(errno.EIO, "x")).payload()["error"], fixture)

    @unittest.skipUnless(os.name == "nt", "only Windows derives an errno from a Win32 code")
    def test_the_win32_table_matches_what_windows_derives(self):
        # The POSIX build of win32_error stands for this constructor only while the table holds.
        for winerror, number in WIN32_ERRNO.items():
            with self.subTest(winerror=winerror):
                real = OSError(None, "x", None, winerror)
                built = OSError(number, "x", None)
                self.assertEqual((real.errno, type(real)), (number, type(built)))

    @unittest.skipUnless(os.name == "nt", "a Win32 code needs a real Windows call")
    def test_a_share_windows_cannot_reach_is_unavailable(self):
        # Measured, not built: a stat of a share that is not there. open() names no code.
        for path, winerror in (
            (r"\\quiltor-t547.invalid\share\world.sqlite3", 53),
            (r"\\localhost\quiltor-t547-no-share\world.sqlite3", 67),
        ):
            with self.subTest(winerror=winerror):
                with self.assertRaises(OSError) as raised:
                    os.stat(path)
                self.assertEqual(getattr(raised.exception, "winerror", None), winerror)
                self._unavailable(raised.exception)

    def test_every_refusal_of_our_own_carries_a_text_only(self):
        # The errno is all that tells the two apart: one of ours with an errno would be a 503.
        found = 0
        for path in SOURCES.rglob("*.py"):
            for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
                if not isinstance(node, ast.Raise) or not isinstance(node.exc, ast.Call):
                    continue
                if getattr(node.exc.func, "id", "") != "PermissionError":
                    continue
                found += 1
                self.assertEqual(len(node.exc.args), 1, f"{path.name}:{node.lineno}")
        self.assertGreater(found, 0)


if __name__ == "__main__":
    unittest.main()
