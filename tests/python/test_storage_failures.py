"""Real SQLite storage errors preserve content and produce actionable HTTP failures."""

from __future__ import annotations

import ast
import errno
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


def state(body: str) -> dict:
    return {"chapters": [{"id": "chapter", "title": "Anfang", "body": body, "note": ""}]}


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
