"""Only a marked input error answers 400 `request.invalid`; a defect answers 500 (T-538)."""

from __future__ import annotations

import ast
import errno
import http.client
import json
import os
import sqlite3
import tempfile
import time
import unittest
from pathlib import Path
from typing import Any
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.application import InvalidWorldId, RequestInvalid
from quiltor.delivery.http import errors as http_errors
from quiltor.delivery.http.request_bodies import BodyNotAnObject
from quiltor.hosts.web import server as web
from quiltor.hosts.web.server import RequestBodyRejected
from quiltor.infrastructure.persistence.sqlite import restore, world_catalog
from quiltor.infrastructure.persistence.sqlite.schema import SCHEMA_VERSION
from tests.python.request_timeout import REQUEST_TIMEOUT
from tests.python.test_example_world_preview import _Server

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "src" / "quiltor"

# The boundary: what a route or the server itself raises or catches. Deeper code raises
# plenty of ValueErrors that are no input error; the boundary must not answer them as one.
BOUNDARY = (*sorted((SOURCE / "delivery" / "http").rglob("*.py")), SOURCE / "hosts/web/server.py")

# A bare ValueError or TypeError at the boundary, each with the reason it is no input error
# that a route answers as one. The key is (file below src/quiltor, function), the value the
# number of bare sites that function may hold and why: one more needs its own reason here.
ALLOWED = {
    ("hosts/web/server.py", "_dispatch_request"): (
        1,
        "urlparse says so of a target nobody can read; it answers request.invalid there",
    ),
    ("delivery/http/world_quota.py", "positive_env_int"): (
        1,
        "an environment variable, with a default",
    ),
    ("delivery/http/routes/backup.py", "preview_local_backup"): (
        1,
        "a stored version that cannot be read answers backup.preview_failed, its own code",
    ),
    ("delivery/http/routes/backup.py", "login_callback"): (
        1,
        "every failure of the callback answers the same page; the log keeps the reason",
    ),
    ("delivery/http/routes/documents.py", "_write"): (
        2,
        "decoding the client's document is a pure check of its input "
        "(document.invalid_wire), and an If-Match header parsed with a fallback",
    ),
    ("delivery/http/routes/manuscript_import.py", "_content"): (
        1,
        "one base64 decode of the body",
    ),
    ("delivery/http/routes/place_maps.py", "upload_place_map"): (
        1,
        "one base64 decode of the body",
    ),
    ("delivery/http/routes/project_transfer.py", "_read_archive"): (
        1,
        "one int() of the Content-Length header",
    ),
    ("hosts/web/server.py", "_origin_of"): (1, "one urlparse of a configured or sent origin"),
    ("hosts/web/server.py", "send_header"): (1, "one int() of the server's own header"),
    ("hosts/web/server.py", "_read_json_body"): (
        2,
        "one int() of the Content-Length header and one json.loads of the body, "
        "each raised as RequestBodyRejected",
    ),
    ("hosts/web/server.py", "_content_length"): (1, "one int() of the Content-Length header"),
    ("hosts/web/server.py", "login_client_address"): (
        2,
        "ip_address() of the peer and of the proxy's forwarded entry",
    ),
    ("hosts/web/server.py", "_holds"): (
        1,
        "parsedate_to_datetime() of If-Modified-Since: an unreadable date is no date, "
        "and the file is sent",
    ),
    ("hosts/web/server.py", "handle_auth_callback"): (
        1,
        "check_token_answer is a pure check of the provider's token answer, not of the "
        "request: a refused one redirects with authError=exchange, a defect stays 500",
    ),
}

BARE = {"ValueError", "TypeError"}


def _named(node: ast.expr | None) -> set[str]:
    if node is None:
        return set()
    items = node.elts if isinstance(node, ast.Tuple) else [node]
    return {item.id for item in items if isinstance(item, ast.Name)}


def bare_sites(path: Path) -> list[tuple[str, int, str]]:
    """(function, line, kind) of every bare ValueError or TypeError raised or caught."""

    found: list[tuple[str, int, str]] = []
    stack: list[str] = []

    class Visitor(ast.NodeVisitor):
        def visit_FunctionDef(self, node: ast.FunctionDef | ast.AsyncFunctionDef) -> None:
            stack.append(node.name)
            self.generic_visit(node)
            stack.pop()

        visit_AsyncFunctionDef = visit_FunctionDef

        def visit_ExceptHandler(self, node: ast.ExceptHandler) -> None:
            if _named(node.type) & BARE:
                found.append((stack[-1] if stack else "<module>", node.lineno, "except"))
            self.generic_visit(node)

        def visit_Raise(self, node: ast.Raise) -> None:
            raised = node.exc.func if isinstance(node.exc, ast.Call) else node.exc
            if isinstance(raised, ast.Name) and raised.id in BARE:
                found.append((stack[-1] if stack else "<module>", node.lineno, "raise"))

    Visitor().visit(ast.parse(path.read_text(encoding="utf-8")))
    return found


def boundary_sites() -> dict[tuple[str, str], list[str]]:
    """The bare sites of the boundary by (file, function), each one described."""

    found: dict[tuple[str, str], list[str]] = {}
    for path in BOUNDARY:
        name = path.relative_to(SOURCE).as_posix()
        for function, line, kind in bare_sites(path):
            found.setdefault((name, function), []).append(f"{name}:{line} {kind} in {function}()")
    return found


def over_the_count(
    sites: dict[tuple[str, str], list[str]], allowed: dict[tuple[str, str], tuple[int, str]]
) -> list[str]:
    """Every site of a function that holds more of them than are allowed there."""

    return [
        site
        for key, texts in sites.items()
        if len(texts) > allowed.get(key, (0, ""))[0]
        for site in texts
    ]


class BoundaryGuardTests(unittest.TestCase):
    def test_the_boundary_raises_and_catches_only_marked_input_errors(self) -> None:
        unmarked = over_the_count(boundary_sites(), ALLOWED)
        self.assertEqual(unmarked, [], "raise or catch RequestInvalid, or name the reason")

    def test_every_allowed_site_still_exists(self) -> None:
        sites = boundary_sites()
        gone = {
            key: f"{len(sites.get(key, []))} of {count} left"
            for key, (count, _) in ALLOWED.items()
            if len(sites.get(key, [])) < count
        }
        self.assertEqual(gone, {}, "an allowed site is gone: lower the count or drop it")

    def test_one_site_more_than_allowed_reports_the_whole_function(self) -> None:
        key = ("route.py", "route")
        sites: dict[tuple[str, str], list[str]] = {key: ["first", "second"]}
        self.assertEqual(over_the_count(sites, {key: (2, "reason")}), [])
        self.assertEqual(over_the_count(sites, {key: (1, "reason")}), ["first", "second"])

    def test_the_guard_sees_a_bare_catch_and_a_bare_raise(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "route.py"
            path.write_text(
                "def route():\n"
                "    try:\n"
                "        pass\n"
                "    except (OSError, ValueError):\n"
                "        raise TypeError('x')\n",
                encoding="utf-8",
            )
            self.assertEqual(bare_sites(path), [("route", 4, "except"), ("route", 5, "raise")])


class MappingTests(unittest.TestCase):
    def test_a_marked_input_error_is_400(self) -> None:
        for error in (
            RequestInvalid("x"),
            InvalidWorldId("x"),
            RequestBodyRejected("json"),
            BodyNotAnObject(),
        ):
            with self.subTest(type(error).__name__):
                response = http_errors.from_exception(error)
                self.assertEqual((response.status, response.code), (400, "request.invalid"))

    def test_a_plain_value_or_type_error_is_500(self) -> None:
        for error in (
            ValueError("x"),
            TypeError("x"),
            json.JSONDecodeError("x", "{", 1),
            UnicodeDecodeError("utf-8", b"\xff", 0, 1, "x"),
        ):
            with self.subTest(type(error).__name__):
                self.assertEqual(http_errors.from_exception(error).status, 500)

    def test_a_marked_error_is_still_a_value_error(self) -> None:
        # Callers that caught the plain ValueError before keep catching it.
        self.assertIsInstance(InvalidWorldId("x"), ValueError)
        self.assertIsInstance(RequestBodyRejected("json"), ValueError)


class LiveTests(unittest.TestCase):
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
        self.application = self.server.application
        status, answer, _ = self.server.json(
            "POST", "/api/worlds/create", {"title": "Welt", "backupUrl": ""}
        )
        self.assertEqual(status, 200, answer)
        self.world = answer["world"]["id"]

    def _unhandled(self) -> list[dict[str, Any]]:
        logger = self.application.observability.logger
        seen: list[dict[str, Any]] = []
        original = logger.event

        def event(level: str, name: str, **fields: Any) -> None:
            if name == "http.unhandled":
                seen.append(fields)
            original(level, name, **fields)

        # On this logger, not its class: a class patch that outlives the test (two of them
        # stopped out of order) sent every later logger of the run into this test's stream.
        patcher = patch.object(logger, "event", event)
        patcher.start()
        self.addCleanup(patcher.stop)
        return seen

    def _raw_post(self, path: str, body: bytes) -> tuple[int, bytes]:
        # json.dumps cannot write what this sends: it refuses the same long integers.
        connection = http.client.HTTPConnection(
            "127.0.0.1", self.server.port, timeout=REQUEST_TIMEOUT
        )
        try:
            connection.request("POST", path, body, {"Content-Type": "application/json"})
            response = connection.getresponse()
            return response.status, response.read()
        finally:
            connection.close()

    def _code(self, method: str, path: str, body: object = None) -> tuple[int, str | None]:
        status, answer, _ = self.server.json(method, path, body)
        return status, ((answer or {}).get("error") or {}).get("code")

    def test_a_defect_in_the_depth_is_500_with_one_line(self) -> None:
        # F-538-1, one case per kind of route: one that lets it rise, one that catches every
        # exception and passes it on, and the world lookup every world route goes through.
        worlds = type(self.application.application.worlds)
        backups = type(self.application.application.backups)
        cases = (
            # N1: a local restore no longer turns every exception into "restore failed".
            (
                patch.object(backups, "restore_local", side_effect=KeyError("defect")),
                (
                    "POST",
                    "/api/backups/restore",
                    {"worldId": self.world, "name": "backup-1.sqlite3"},
                ),
            ),
            (
                patch.object(worlds, "delete", side_effect=ValueError("defect")),
                ("POST", "/api/worlds/delete", {"id": self.world}),
            ),
            (
                patch.object(worlds, "create", side_effect=ValueError("defect")),
                ("POST", "/api/worlds/create", {"title": "Zweite", "backupUrl": ""}),
            ),
            (
                patch.object(
                    type(self.application), "resolve_world", side_effect=ValueError("defect")
                ),
                ("GET", f"/api/manuscript?world={self.world}", None),
            ),
        )
        for patcher, request in cases:
            seen = self._unhandled()
            with self.subTest(request[1]), patcher:
                status, code = self._code(*request)
                self.assertEqual((status, code), (500, "application.internal_error"))
                self.assertEqual(len(seen), 1, seen)

    def _odd_backups(self) -> tuple[Path, Path]:
        """F-538-10: files in the backup folder that are no Quiltor backup, as the critic built them."""
        paths = self.application.application.worlds.paths_for(self.world).documents
        restore.backup_if_due(force=True, db_path=paths.database, backups_dir=paths.backups)
        real = sorted(paths.backups.glob("backup-*.sqlite3"))[0]

        def make(name: str, statements: list[str]) -> None:
            db = sqlite3.connect(paths.backups / name)
            with db:
                for statement in statements:
                    db.execute(statement)
            db.close()

        meta = "CREATE TABLE meta (key TEXT PRIMARY KEY, value)"
        make("backup-nometa.sqlite3", ["CREATE TABLE t (x)"])
        for name, version in (
            ("backup-versiontext.sqlite3", "'abc'"),
            ("backup-versionnull.sqlite3", "NULL"),
            ("backup-oddtables.sqlite3", f"'{SCHEMA_VERSION}'"),
            ("backup-oldodd.sqlite3", "'1'"),
        ):
            make(
                name,
                [
                    meta,
                    f"INSERT INTO meta VALUES ('schema_version', {version})",
                    "CREATE TABLE chapters (x)",
                ],
            )
        make(
            "backup-metaonly.sqlite3",
            [meta, f"INSERT INTO meta VALUES ('schema_version', '{SCHEMA_VERSION}')"],
        )
        (paths.backups / "backup-headeronly.sqlite3").write_bytes(b"SQLite format 3\x00")
        (paths.backups / "backup-headergarbage.sqlite3").write_bytes(
            b"SQLite format 3\x00" + b"\x07" * 5000
        )
        whole = real.read_bytes()
        (paths.backups / "backup-cut.sqlite3").write_bytes(whole[: len(whole) // 2])
        (paths.backups / "backup-empty.sqlite3").write_bytes(b"")
        (paths.backups / "backup-text.sqlite3").write_bytes(b"not a database at all, just text")
        (paths.backups / "backup-folder.sqlite3").mkdir()
        return paths.backups, real

    def _restore_answers_unusable(self, name: str) -> None:
        seen = self._unhandled()
        status, code = self._code(
            "POST", "/api/backups/restore", {"worldId": self.world, "name": name}
        )
        self.assertEqual((status, code), (400, "backup.restore_failed"))
        self.assertEqual(seen, [])

    def test_a_backup_that_is_no_quiltor_backup_is_unusable_not_a_defect(self) -> None:
        _, real = self._odd_backups()
        for name in (
            # F-538-10: these gave 500 with an unhandled line.
            "backup-nometa.sqlite3",
            "backup-versiontext.sqlite3",
            "backup-versionnull.sqlite3",
            "backup-oddtables.sqlite3",
            "backup-oldodd.sqlite3",
            "backup-folder.sqlite3",
            "backup-\x00.sqlite3",
            # The controls from the review, 400 before and after.
            "backup-headeronly.sqlite3",
            "backup-headergarbage.sqlite3",
            "backup-cut.sqlite3",
            "backup-empty.sqlite3",
            "backup-text.sqlite3",
            "backup-metaonly.sqlite3",
            "backup-fehlt.sqlite3",
            "backup-" + "a" * 186 + ".sqlite3",
        ):
            with self.subTest(name=name):
                self._restore_answers_unusable(name)
        status, _ = self._code(
            "POST", "/api/backups/restore", {"worldId": self.world, "name": real.name}
        )
        self.assertEqual(status, 200)

    def test_a_disk_failure_at_a_restore_keeps_its_storage_code(self) -> None:
        # F-538-13: the disk is not the backup's fault; it rises with its storage code.
        paths = self.application.application.worlds.paths_for(self.world).documents
        restore.backup_if_due(force=True, db_path=paths.database, backups_dir=paths.backups)
        real = sorted(paths.backups.glob("backup-*.sqlite3"))[0]

        def sqlite_error(code: int) -> sqlite3.Error:
            error = sqlite3.OperationalError("disk")
            error.sqlite_errorcode = code  # type: ignore[attr-defined]
            return error

        for label, fault, expected in (
            ("ENOSPC", OSError(errno.ENOSPC, "x"), (503, "storage.full")),
            ("EACCES", PermissionError(errno.EACCES, "x"), (503, "storage.read_only")),
            ("SQLITE_FULL", sqlite_error(sqlite3.SQLITE_FULL), (503, "storage.full")),
            # An I/O error is the disk's state, retried like a full one (D-674, T-547).
            (
                "SQLITE_IOERR",
                sqlite_error(sqlite3.SQLITE_IOERR_READ),
                (503, "storage.unavailable"),
            ),
            # A short read is a file cut off: the file's fault, not the disk's.
            (
                "SQLITE_IOERR_SHORT_READ",
                sqlite_error(sqlite3.SQLITE_IOERR_SHORT_READ),
                (400, "backup.restore_failed"),
            ),
        ):
            with self.subTest(label), patch.object(restore, "immutable_uri", side_effect=fault):
                answer = self._code(
                    "POST", "/api/backups/restore", {"worldId": self.world, "name": real.name}
                )
                self.assertEqual(answer, expected)

    def test_a_disk_failure_at_a_preview_is_the_disk_not_the_backup(self) -> None:
        # T-547: the preview said "may be damaged" for every disk failure, 400 for good.
        paths = self.application.application.worlds.paths_for(self.world).documents
        restore.backup_if_due(force=True, db_path=paths.database, backups_dir=paths.backups)
        real = sorted(paths.backups.glob("backup-*.sqlite3"))[0]
        io_error = sqlite3.OperationalError("disk")
        io_error.sqlite_errorcode = sqlite3.SQLITE_IOERR_READ  # type: ignore[attr-defined]
        for label, fault, expected in (
            ("SQLITE_IOERR", io_error, (503, "storage.unavailable")),
            ("ENOSPC", OSError(errno.ENOSPC, "x"), (503, "storage.full")),
            ("ValueError", ValueError("x"), (400, "backup.preview_failed")),
        ):
            with self.subTest(label), patch.object(restore, "immutable_uri", side_effect=fault):
                answer = self._code(
                    "GET", f"/api/backups/preview?world={self.world}&name={real.name}"
                )
                self.assertEqual(answer, expected)

    @unittest.skipUnless(os.name == "nt", "a Win32 code needs a real Windows call")
    def test_a_restore_from_a_share_that_is_gone_is_the_disk(self) -> None:
        # F-538-15: open() names no Win32 code, so a lost share looked like a missing file.
        # Measured on a real share that is not there; the folder of the world is untouched.
        gone = Path(r"\\quiltor-t547.invalid\share")
        original = restore.staged_backup

        def from_the_share(name, _source_dir):
            return original(name, gone)

        name = "backup-2026-01-01_00-00-00.sqlite3"
        with patch.object(restore, "staged_backup", from_the_share):
            for method, path, body in (
                ("POST", "/api/backups/restore", {"worldId": self.world, "name": name}),
                ("GET", f"/api/backups/preview?world={self.world}&name={name}", None),
            ):
                with self.subTest(path.split("?")[0]):
                    self.assertEqual(self._code(method, path, body), (503, "storage.unavailable"))
        # A share that is there with a file that is not: the author's choice, 400 as before.
        self._restore_answers_unusable(name)

    def test_an_unusable_backup_logs_its_cause_by_number(self) -> None:
        logger = self.application.observability.logger
        fields: list[dict[str, Any]] = []
        original = logger.event

        def event(level: str, name: str, **kw: Any) -> None:
            if name == "backup.local_restore_failed":
                fields.append(kw)
            original(level, name, **kw)

        with patch.object(logger, "event", event):
            self._restore_answers_unusable("backup-fehlt.sqlite3")
        self.assertEqual(fields[-1].get("errno"), errno.ENOENT)

    @unittest.skipUnless(os.name == "nt", "names only Windows refuses")
    def test_a_name_windows_refuses_is_unusable_not_a_defect(self) -> None:
        for mark in '*?"|<':
            with self.subTest(mark=mark):
                self._restore_answers_unusable(f"backup-{mark}.sqlite3")

    def test_a_refusal_after_the_answer_sends_no_second_one(self) -> None:
        # F-545-1: Quiltor's own refusal raised once the answer is out is no second answer.
        send = web.Handler.send_json
        sent: list[int] = []

        def late(handler: Any, payload: Any, status: int = 200, **kw: Any) -> None:
            sent.append(status)
            send(handler, payload, status, **kw)
            if len(sent) == 1:
                raise PermissionError("own")

        seen = self._unhandled()
        with patch.object(web.Handler, "send_json", late):
            self.server.json("GET", "/api/worlds/trash")
            # The client has its answer before the handler ends: wait for the line.
            deadline = time.monotonic() + 5
            while not seen and time.monotonic() < deadline:
                time.sleep(0.01)
            time.sleep(0.1)
        self.assertEqual(sent, [200])
        self.assertEqual(len(seen), 1, seen)

    def test_each_input_error_is_400_with_its_code(self) -> None:
        long_title = "x" * 101
        for request, expected in (
            (("POST", "/api/worlds/create", {"title": long_title}), "request.invalid"),
            (
                ("POST", "/api/worlds/create", {"title": "W", "backupUrl": "ftp://x"}),
                "request.invalid",
            ),
            (("POST", "/api/worlds/delete", {"id": "nicht-hex"}), "request.invalid"),
            # Only a world in the trash may be removed for good ("Only trashed worlds...").
            (("POST", "/api/worlds/purge", {"id": self.world}), "request.invalid"),
            (("GET", "/api/manuscript?world=nicht-hex", None), "request.invalid"),
            # N1: a backup that is no backup, or not there, is still the author's choice.
            (
                ("POST", "/api/backups/restore", {"worldId": self.world, "name": "../x"}),
                "backup.restore_failed",
            ),
            (
                (
                    "POST",
                    "/api/backups/restore",
                    {"worldId": self.world, "name": "backup-fehlt.sqlite3"},
                ),
                "backup.restore_failed",
            ),
            (("GET", "/api/backups/damaged?world=nicht-hex", None), "request.invalid"),
            # F-538-3: a message that is no text failed with a 500.
            (("POST", "/api/backup", {"worldId": self.world, "message": 5}), "request.invalid"),
            (
                ("POST", "/api/writing-assistance/check", {"text": "a", "customWords": "x"}),
                "request.invalid",
            ),
            (
                ("POST", "/api/writing-assistance/check", {"text": "a", "groupsOff": "x"}),
                "request.invalid",
            ),
            (
                ("POST", "/api/writing-assistance/style", {"text": "a", "groupsOff": "x"}),
                "request.invalid",
            ),
            (
                ("POST", "/api/writing-assistance/style", {"text": "a", "thresholds": []}),
                "request.invalid",
            ),
            (
                ("POST", "/api/writing-assistance/style", {"language": "de-DE", "text": ""}),
                "request.invalid",
            ),
            # F-538-8: what the grammar check itself refuses is the request, not the server.
            (
                ("POST", "/api/writing-assistance/check", {"language": "de-DE", "text": ""}),
                "request.invalid",
            ),
            (
                ("POST", "/api/writing-assistance/check", {"language": "xx", "text": "Satz."}),
                "request.invalid",
            ),
            (
                (
                    "POST",
                    "/api/writing-assistance/check",
                    {"language": "de-DE", "text": "a" * 200_001},
                ),
                "request.invalid",
            ),
            (
                (
                    "GET",
                    f"/api/history/chapter-text?world={self.world}&chapter=%C2%B2&title=x",
                    None,
                ),
                "history.request_invalid",
            ),
        ):
            with self.subTest(request[1], body=request[2]):
                self.assertEqual(self._code(*request), (400, expected))

    def test_a_preview_id_too_long_for_a_file_name_is_simply_not_discarded(self) -> None:
        # F-538-3: like any id of the wrong form, not a 500 from the file system.
        status, answer, _ = self.server.json(
            "POST", "/api/worlds/discard-preview", {"id": "1" * 400}
        )
        self.assertEqual((status, answer), (200, {"ok": True, "discarded": False}))

    def test_a_number_too_long_for_python_is_an_invalid_body(self) -> None:
        # json.loads raises a plain ValueError past 4300 digits, not a JSONDecodeError.
        seen = self._unhandled()
        body = '{"id": ' + "1" * 5000 + "}"
        for path in (
            "/api/worlds/discard-preview",
            "/api/worlds/open-example",
            "/api/worlds/delete",
            f"/api/manuscript-export/preview?world={self.world}",
        ):
            with self.subTest(path):
                status, answer = self._raw_post(path, body.encode("utf-8"))
                self.assertEqual(status, 400, answer)
        self.assertEqual(seen, [])

    def test_a_preview_that_cannot_be_read_stays_and_is_not_a_defect(self) -> None:
        # T-522: a world that cannot say whether it is a preview stays; since T-538 the plain
        # ValueError for it answered 500.
        seen = self._unhandled()
        unreadable = sqlite3.DatabaseError("file is not a database")
        with patch.object(world_catalog, "_preview_created_at", side_effect=unreadable):
            status, answer, _ = self.server.json(
                "POST", "/api/worlds/discard-preview", {"id": self.world}
            )
        self.assertEqual((status, answer), (200, {"ok": True, "discarded": False}))
        self.assertEqual(seen, [])


if __name__ == "__main__":
    unittest.main()
