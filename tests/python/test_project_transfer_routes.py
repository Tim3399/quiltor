from __future__ import annotations

import io
import tempfile
import threading
import unittest
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import Mock, patch

import _isolation  # noqa: F401

from quiltor.application.project_transfer import (
    MAX_ARCHIVE_BYTES,
    InvalidProjectArchive,
    ProjectArchiveLimitExceeded,
)
from quiltor.delivery.http import routes
from quiltor.delivery.http.routes import Request
from quiltor.delivery.http.routes.project_transfer import (
    export_project,
    import_project,
    preview_project,
)


class Handler:
    def __init__(self, body: bytes = b"") -> None:
        self.headers = {
            "Content-Type": "application/zip",
            "Content-Length": str(len(body)),
        }
        self.rfile = io.BytesIO(body)
        self.wfile = io.BytesIO()
        self.status = None
        self.response_headers = {}
        self.json = None

    def read_request_body(self, length: int) -> bytes:
        return self.rfile.read(length)

    def send_response(self, status: int) -> None:
        self.status = status

    def send_header(self, name: str, value: str) -> None:
        self.response_headers[name] = value

    def end_headers(self) -> None:
        pass

    def send_json(self, payload, code=200, headers=None) -> None:
        self.status = code
        self.json = payload

    def send_exception(self, error) -> None:
        raise error


class ProjectTransferRouteTests(unittest.TestCase):
    def setUp(self) -> None:
        self.service = Mock()
        self.app = SimpleNamespace(
            project_transfer=self.service, lock=threading.Lock(), worlds=None, syncable=True
        )
        self.session = SimpleNamespace(sub="alice")

    def test_preview_and_import_accept_raw_archives_for_the_session_owner(self):
        body = b"PK archive"
        self.service.preview.return_value = {"title": "Preview"}
        self.service.import_archive.return_value = {"id": "new-world"}

        preview_handler = Handler(body)
        preview_project(
            preview_handler,
            Request(path="/api/project-transfer/preview", session=self.session),
            self.app,
        )
        self.assertEqual(preview_handler.json, {"ok": True, "preview": {"title": "Preview"}})
        self.service.preview.assert_called_once_with(body)

        import_handler = Handler(body)
        import_project(
            import_handler,
            Request(path="/api/project-transfer/import", session=self.session),
            self.app,
        )
        self.assertEqual(import_handler.status, 201)
        self.assertEqual(import_handler.json, {"ok": True, "world": {"id": "new-world"}})
        # Without a key the import gets `None` as its third argument (T-431; before: two
        # arguments), and nothing is looked up.
        self.service.import_archive.assert_called_once_with(body, "alice", None)
        self.service.find_requested.assert_not_called()

    def test_import_hands_the_idempotency_key_on_and_ignores_one_of_the_wrong_shape(self):
        body = b"PK archive"
        self.service.import_archive.return_value = {"id": "new-world"}
        self.service.find_requested.return_value = None
        key = "0123abcd-4567-89ab-cdef-0123456789ab"
        for sent, passed in ((key, key), ("short", None), ("has spaces in it!", None), ("", None)):
            with self.subTest(sent=sent):
                self.service.import_archive.reset_mock()
                self.service.find_requested.reset_mock()
                handler = Handler(body)
                handler.headers["Idempotency-Key"] = sent
                import_project(
                    handler,
                    Request(path="/api/project-transfer/import", session=self.session),
                    self.app,
                )
                self.assertEqual(handler.status, 201)
                self.service.import_archive.assert_called_once_with(body, "alice", passed)
                if passed is None:
                    self.service.find_requested.assert_not_called()
                else:
                    self.service.find_requested.assert_called_once_with("alice", body, passed)

    def test_import_answers_with_the_world_an_earlier_call_made_and_makes_none(self):
        body = b"PK archive"
        self.service.find_requested.return_value = {"id": "earlier-world"}
        handler = Handler(body)
        handler.headers["Idempotency-Key"] = "0123abcd-4567-89ab-cdef-0123456789ab"
        import_project(
            handler,
            Request(path="/api/project-transfer/import", session=self.session),
            self.app,
        )
        self.assertEqual(
            (handler.status, handler.json), (201, {"ok": True, "world": {"id": "earlier-world"}})
        )
        self.service.import_archive.assert_not_called()

    def test_transfer_routes_are_registered_with_expected_methods(self):
        self.assertIn("/api/project-transfer/export", routes.GET)
        self.assertIn("/api/project-transfer/preview", routes.SAVE)
        self.assertIn("/api/project-transfer/import", routes.SAVE)

    def test_upload_boundary_rejects_bad_media_type_size_and_incomplete_body(self):
        invalid_media = Handler(b"archive")
        invalid_media.headers["Content-Type"] = "application/json"
        with self.assertRaises(InvalidProjectArchive):
            preview_project(
                invalid_media,
                Request(path="/api/project-transfer/preview", session=self.session),
                self.app,
            )

        too_large = Handler(b"archive")
        too_large.headers["Content-Length"] = str(MAX_ARCHIVE_BYTES + 1)
        with self.assertRaises(ProjectArchiveLimitExceeded):
            preview_project(
                too_large,
                Request(path="/api/project-transfer/preview", session=self.session),
                self.app,
            )

        incomplete = Handler(b"archive")
        incomplete.headers["Content-Length"] = str(len(b"archive") + 1)
        with self.assertRaises(InvalidProjectArchive):
            preview_project(
                incomplete,
                Request(path="/api/project-transfer/preview", session=self.session),
                self.app,
            )
        self.service.preview.assert_not_called()

    def test_export_is_owner_scoped_binary_zip_download(self):
        self.service.export.return_value = ("World", b"PK archive")
        handler = Handler()
        request = Request(
            path="/api/project-transfer/export",
            query={"world": ["world-id"]},
            session=self.session,
        )

        export_project(handler, request, self.app)

        self.service.export.assert_called_once_with("world-id", "alice")
        self.assertEqual(handler.status, 200)
        self.assertEqual(handler.response_headers["Content-Type"], "application/zip")
        self.assertEqual(handler.wfile.getvalue(), b"PK archive")


class ExportRefusalLoggingTests(unittest.TestCase):
    """Exporting a world of another account is a refusal, not a defect (T-545)."""

    WORLD = "0123456789abcdef0123456789abcdef"

    def setUp(self) -> None:
        from tests.python.test_example_world_preview import _Server

        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.server = _Server(Path(self.temp.name))
        self.addCleanup(self.server.close)

    @contextmanager
    def _events(self) -> Iterator[list[tuple[str, dict[str, Any]]]]:
        logger = self.server.application.observability.logger
        seen: list[tuple[str, dict[str, Any]]] = []
        original = logger.event

        def event(level: str, name: str, **fields: Any) -> None:
            seen.append((name, fields))
            original(level, name, **fields)

        with patch.object(type(logger), "event", staticmethod(event)):
            yield seen

    def _export(self) -> tuple[int, Any]:
        status, answer, _ = self.server.json(
            "GET", f"/api/project-transfer/export?world={self.WORLD}"
        )
        return status, answer

    def test_exporting_a_world_of_another_account_is_logged_as_an_error_only(self) -> None:
        from quiltor.infrastructure.persistence.adapters import worlds as adapter_module

        with (
            patch.object(
                adapter_module.world_catalog, "get_world_owner", return_value="someone-else"
            ),
            self._events() as seen,
        ):
            status, answer = self._export()
        self.assertEqual((status, answer["error"]["code"]), (403, "request.forbidden"))
        names = [name for name, _ in seen]
        self.assertNotIn("http.unhandled", names)
        errors = [fields for name, fields in seen if name == "http.error"]
        self.assertEqual(len(errors), 1, names)
        self.assertEqual((errors[0]["status"], errors[0]["code"]), (403, "request.forbidden"))

    def test_the_same_refusal_on_another_route_is_logged_as_an_error_only(self) -> None:
        """The dispatcher, not each route, takes Quiltor's own refusal for one (T-545)."""
        from quiltor.infrastructure.persistence.adapters import worlds as adapter_module

        with (
            patch.object(
                adapter_module.SQLiteWorldRepository,
                "list_trash",
                side_effect=PermissionError("This world belongs to a different account."),
            ),
            self._events() as seen,
        ):
            status, answer, _ = self.server.json("GET", "/api/worlds/trash")
        self.assertEqual((status, answer["error"]["code"]), (403, "request.forbidden"))
        names = [name for name, _ in seen]
        self.assertNotIn("http.unhandled", names)
        errors = [fields for name, fields in seen if name == "http.error"]
        self.assertEqual(len(errors), 1, names)
        self.assertEqual((errors[0]["status"], errors[0]["code"]), (403, "request.forbidden"))

    def test_a_defect_in_the_export_still_arrives_as_unhandled(self) -> None:
        from quiltor.infrastructure.persistence.adapters import worlds as adapter_module

        with (
            patch.object(
                adapter_module.world_catalog,
                "get_world_owner",
                side_effect=RuntimeError("broken export"),
            ),
            self._events() as seen,
        ):
            status, _answer = self._export()
        self.assertEqual(status, 500)
        self.assertIn("http.unhandled", [name for name, _ in seen])

    def test_a_refusal_of_the_operating_system_stays_a_failure(self) -> None:
        from quiltor.infrastructure.persistence.adapters import worlds as adapter_module

        with (
            patch.object(
                adapter_module.world_catalog,
                "get_world_owner",
                side_effect=PermissionError(13, "held by another program"),
            ),
            self._events() as seen,
        ):
            status, answer = self._export()
        self.assertEqual((status, answer["error"]["code"]), (503, "storage.read_only"))
        self.assertIn("http.unhandled", [name for name, _ in seen])


if __name__ == "__main__":
    unittest.main()
