"""The server's structured log: one access line per request, an error line per
failure, and a request id that ties both to the answer the user saw.

The lines are read from the process-wide `quiltor` logger through a handler of
this test's own, the way an operator reads stderr. Every request runs against a
real server.Server, so the hooks are pinned where they sit and not on a stand-in.
"""

import ast
import contextlib
import errno
import http.client
import io
import itertools
import json
import logging
import os
import re
import sqlite3
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from typing import Any, cast
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.application.documents.ports import RevisionConflict
from quiltor.application.errors import (
    ApplicationForbidden,
    ApplicationNotFound,
    ApplicationUnavailable,
)
from quiltor.bootstrap import build_identity, build_web_application
from quiltor.bootstrap.application import AssistantServices
from quiltor.delivery.http import errors as http_errors
from quiltor.delivery.http import routes as api_routes
from quiltor.hosts.web import server
from quiltor.infrastructure.observability import StdlibStructuredLogger
from quiltor.infrastructure.observability import schema as log_schema
from quiltor.infrastructure.platform.ports import AppDirectories
from tests.python.request_timeout import REQUEST_TIMEOUT

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "src" / "quiltor"
GENERATED_ID = re.compile(r"[a-z2-7]{16}")
UNKNOWN_WORLD = "0" * 32
CANARY = "CANARY-7f3a"

# On Windows errno.ESTALE is WSAESTALE (10070), a socket code: no file reports it (F-547-7).
FILE_ESTALE = () if errno.ESTALE >= 10000 else (errno.ESTALE,)


# The errno CPython derives on Windows from each Win32 code the tests use (PC/errmap.h).
WIN32_ERRNO = {
    **dict.fromkeys((3, 53, 67), errno.ENOENT),
    **dict.fromkeys((5, 21, 32, 10013), errno.EACCES),
    **dict.fromkeys((55, 59, 64, 121, 1117, 1167), errno.EINVAL),
    10024: errno.EMFILE,
    10053: errno.ECONNABORTED,
    10054: errno.ECONNRESET,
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


class _Capture(logging.Handler):
    def __init__(self) -> None:
        super().__init__(logging.DEBUG)
        self.lines: list[dict] = []

    def emit(self, record: logging.LogRecord) -> None:
        self.lines.append(
            {
                "event": record.getMessage(),
                "level": record.levelname.lower(),
                **getattr(record, "structured_fields", {}),
            }
        )


def _directories(root: Path) -> AppDirectories:
    return AppDirectories(
        data=root,
        config=root / "config",
        cache=root / "cache",
        models=root / "models",
        logs=root / "logs",
        temp=root / "temp",
    )


class _LiveServer(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        environment = patch.dict(
            os.environ, {"QUILTOR_HOST": "127.0.0.1", "QUILTOR_PUBLIC_URL": ""}
        )
        environment.start()
        self.addCleanup(environment.stop)
        with patch(
            "quiltor.bootstrap.web.build_assistant_services",
            return_value=AssistantServices(MagicMock(), MagicMock()),
        ):
            self.application = build_web_application(
                identity=build_identity(False),
                ensure_assistant_installed=False,
                app_directories=_directories(root),
            )
        self.application.prepare()
        # The logger is the process-wide `quiltor` one, so configuring it again
        # reaches the application's instance too: quiet stderr for the suite, the
        # capture below is what the tests read.
        StdlibStructuredLogger(stream=io.StringIO())
        self.addCleanup(StdlibStructuredLogger)
        self.capture = _Capture()
        quiltor_logger = logging.getLogger("quiltor")
        quiltor_logger.addHandler(self.capture)
        self.addCleanup(quiltor_logger.removeHandler, self.capture)

        # The access line is written after the answer has gone out -- its status and
        # size are only known then -- so a client can read a response before its line
        # exists. Each request below waits until the server has finished logging the
        # very id its answer carries; no sleeping, no guessing.
        self._logged_ids: list[str] = []
        self._logged = threading.Condition()
        original = server.Handler._log_request

        def traced(handler, context, *args, **kwargs):
            try:
                original(handler, context, *args, **kwargs)
            finally:
                with self._logged:
                    self._logged_ids.append(context.request_id)
                    self._logged.notify_all()

        tracing = patch.object(server.Handler, "_log_request", traced)
        tracing.start()
        self.addCleanup(tracing.stop)

        self.httpd = server.Server(("127.0.0.1", 0), server.Handler, self.application)
        self.port = self.httpd.server_address[1]
        thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        thread.start()

        def stop():
            self.httpd.shutdown()
            self.httpd.server_close()
            thread.join(timeout=5)
            self.application.close()
            self.temp.cleanup()

        self.addCleanup(stop)
        self.world_id = self._create_world()

    def request(self, method, path, body=None, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=REQUEST_TIMEOUT)
        hdrs = dict(headers or {})
        data = None
        if body is not None:
            data = body if isinstance(body, bytes) else json.dumps(body).encode("utf-8")
            hdrs.setdefault("Content-Type", "application/json")
        conn.request(method, path, body=data, headers=hdrs)
        response = conn.getresponse()
        raw = response.read()
        result = response.status, {k.lower(): v for k, v in response.getheaders()}, raw
        conn.close()
        request_id = result[1].get("x-request-id")
        if request_id:
            self.wait_logged(lambda ids: request_id in ids)
        return result

    def wait_logged(self, condition) -> None:
        with self._logged:
            reached = self._logged.wait_for(
                lambda: condition(self._logged_ids), timeout=REQUEST_TIMEOUT
            )
        self.assertTrue(reached, "the server never finished logging the request")

    def _create_world(self) -> str:
        status, _, raw = self.request(
            "POST", "/api/worlds/create", {"title": "Testwelt", "backupUrl": ""}
        )
        self.assertEqual(status, 200)
        return json.loads(raw)["world"]["id"]

    def lines(self, event: str) -> list[dict]:
        return [line for line in self.capture.lines if line["event"] == event]

    def only(self, event: str) -> dict:
        found = self.lines(event)
        self.assertEqual(len(found), 1, f"{event}: {found}")
        return found[0]

    def fresh(self) -> int:
        """Forget the lines so far; returns how many requests had been logged."""
        self.capture.lines.clear()
        with self._logged:
            return len(self._logged_ids)


class AccessLineTests(_LiveServer):
    def test_a_get_writes_one_access_line_under_the_id_of_its_answer(self):
        self.fresh()
        status, headers, _ = self.request("GET", f"/api/manuscript?world={self.world_id}")

        self.assertEqual(status, 200)
        line = self.only("http.access")
        self.assertEqual(line["level"], "info")
        self.assertEqual(line["method"], "GET")
        self.assertEqual(line["route"], "/api/manuscript")
        self.assertEqual(line["status"], 200)
        self.assertEqual(line["world_id"], self.world_id)
        self.assertEqual(line["sub"], "quiltor-internal:local-owner")
        self.assertGreater(line["bytes_out"], 0)
        self.assertEqual(line["bytes_in"], 0)
        self.assertIsInstance(line["duration_ms"], int)
        self.assertRegex(line["request_id"], GENERATED_ID)
        self.assertEqual(headers["x-request-id"], line["request_id"])
        self.assertEqual(self.lines("http.error"), [])

    def test_a_put_counts_the_bytes_it_received(self):
        status, _, raw = self.request("GET", f"/api/manuscript?world={self.world_id}")
        envelope = json.loads(raw)
        self.fresh()
        body = json.dumps(envelope).encode("utf-8")
        status, _, _ = self.request(
            "PUT",
            f"/api/manuscript?world={self.world_id}",
            body,
            {"If-Match": str(envelope.get("revision", ""))},
        )
        line = self.only("http.access")
        self.assertEqual(line["method"], "PUT")
        self.assertEqual(line["route"], "/api/manuscript")
        self.assertEqual(line["bytes_in"], len(body))
        self.assertEqual(line["status"], status)

    def test_a_request_id_from_a_proxy_is_kept(self):
        supplied = "3f2b8c1e-9a4d-4f6b-8e2a-7c5d1b0a9e33"
        self.fresh()
        _, headers, _ = self.request("GET", "/api/version", headers={"X-Request-Id": supplied})
        self.assertEqual(headers["x-request-id"], supplied)
        line = self.only("http.access")
        self.assertEqual(line["request_id"], supplied)
        self.assertNotIn("request_id_rejected", line)

    def test_an_implausible_request_id_is_replaced_and_never_written(self):
        for supplied in ("short", CANARY + "/" + "x" * 70, "has space-" + CANARY):
            with self.subTest(supplied=supplied):
                self.fresh()
                _, headers, _ = self.request(
                    "GET", "/api/version", headers={"X-Request-Id": supplied}
                )
                self.assertRegex(headers["x-request-id"], GENERATED_ID)
                line = self.only("http.access")
                self.assertTrue(line["request_id_rejected"])
                self.assertEqual(line["request_id"], headers["x-request-id"])
                self.assertNotIn(supplied, repr(self.capture.lines))

    def test_every_kind_of_answer_carries_the_request_id(self):
        token = cast(Any, self.application.identity).token  # the local identity's
        cases = {
            "json": ("GET", "/api/version", 200),
            "redirect": ("GET", f"/?token={token}", 302),
            "static file or its 404": ("GET", "/no-such-asset.js", None),
        }
        for name, (method, path, expected_status) in cases.items():
            with self.subTest(name):
                self.fresh()
                status, headers, _ = self.request(method, path)
                if expected_status is not None:
                    self.assertEqual(status, expected_status)
                self.assertRegex(headers.get("x-request-id", ""), GENERATED_ID)
                # The redirect and the asset are client_asset requests, whose access
                # line is DEBUG; the JSON answer's line shows the id is the logged one.
                if name == "json":
                    self.assertEqual(
                        self.only("http.access")["request_id"], headers["x-request-id"]
                    )

    def test_static_assets_log_their_access_only_at_debug(self):
        self.fresh()
        self.request("GET", "/no-such-asset.js")
        self.assertEqual(self.lines("http.access"), [])


class QuietRouteTests(_LiveServer):
    def _with_level(self, level: str):
        StdlibStructuredLogger(stream=io.StringIO(), level=level)

    # Routes that take a world, so a bad one gives an error line to check.
    WORLD_ROUTES = ("/api/assistant/progress", "/api/assistant/status")

    # Routes without a world.
    PLAIN_ROUTES = ("/api/capabilities", "/api/assistant/usage")

    def test_every_quiet_route_is_covered(self):
        self.assertEqual(
            log_schema.QUIET_ROUTES, frozenset({*self.WORLD_ROUTES, *self.PLAIN_ROUTES})
        )

    def test_capabilities_and_usage_polls_are_debug(self):
        for route in self.PLAIN_ROUTES:
            with self.subTest(route=route):
                self._with_level("INFO")
                self.fresh()
                status, _, _ = self.request("GET", route)
                self.assertEqual(status, 200)
                self.assertEqual(self.lines("http.access"), [])

                self._with_level("DEBUG")
                self.fresh()
                self.request("GET", route)
                line = self.only("http.access")
                self.assertEqual(line["level"], "debug")
                self.assertEqual(line["route"], route)

    def test_polled_routes_are_debug_and_their_errors_are_not(self):
        for route in self.WORLD_ROUTES:
            with self.subTest(route=route):
                self._with_level("INFO")
                self.fresh()
                self.request("GET", f"{route}?world={self.world_id}")
                self.assertEqual(self.lines("http.access"), [])

                self._with_level("DEBUG")
                self.fresh()
                self.request("GET", f"{route}?world={self.world_id}")
                line = self.only("http.access")
                self.assertEqual(line["level"], "debug")
                self.assertEqual(line["route"], route)

                self._with_level("INFO")
                self.fresh()
                status, _, _ = self.request("GET", f"{route}?world=not-a-world")
                self.assertEqual(status, 400)
                self.assertEqual(self.only("http.error")["route"], route)


class ErrorLineTests(_LiveServer):
    def _error(self, status: int, code: str) -> dict:
        line = self.only("http.error")
        self.assertEqual(line["status"], status)
        self.assertEqual(line["code"], code)
        self.assertEqual(line["level"], "error" if status >= 500 else "warning")
        self.assertEqual(self.only("http.access")["request_id"], line["request_id"])
        return line

    def test_the_error_body_names_the_request_id_and_nothing_else_changes(self):
        self.fresh()
        status, headers, raw = self.request("GET", "/api/no-such-route")
        self.assertEqual(status, 404)
        body = json.loads(raw)
        request_id = body["error"].pop("requestId")
        self.assertEqual(request_id, headers["x-request-id"])
        self.assertEqual(body, http_errors.for_status(404, code="route_not_found").payload())
        self.assertEqual(self._error(404, "route_not_found")["route"], "unmatched_api")

    def test_a_success_body_carries_no_request_id(self):
        _, _, raw = self.request("GET", f"/api/manuscript?world={self.world_id}")
        self.assertNotIn(b"requestId", raw)

    def test_a_request_without_a_session_is_a_logged_401(self):
        self.fresh()
        with patch.object(self.application.identity, "resolve", return_value=None):
            status, _, raw = self.request("GET", f"/api/manuscript?world={self.world_id}")
        self.assertEqual(status, 401)
        line = self._error(401, "auth.unauthenticated")
        self.assertEqual(json.loads(raw)["error"]["requestId"], line["request_id"])
        self.assertNotIn("sub", line)
        self.assertNotIn("world_id", line)

    def test_the_foreign_origin_403_is_logged_with_its_code(self):
        self.fresh()
        status, _, raw = self.request(
            "GET", "/api/version", headers={"Origin": "https://evil.example"}
        )
        self.assertEqual(status, 403)
        line = self._error(403, "request.untrusted_origin")
        self.assertEqual(json.loads(raw)["error"]["requestId"], line["request_id"])

    def test_a_coded_refusal_outside_the_api_is_logged_with_its_code(self):
        """A page path logs http.error only when its answer carries a code; the
        foreign-origin 403 on POST / is the one such answer."""
        self.fresh()
        status, _, _ = self.request("POST", "/", b"", headers={"Origin": "https://evil.example"})
        self.assertEqual(status, 403)
        # Its access line is DEBUG, like every page path; the error line is not.
        line = self.only("http.error")
        self.assertEqual(line["status"], 403)
        self.assertEqual(line["code"], "request.untrusted_origin")
        self.assertEqual(line["level"], "warning")
        self.assertEqual(line["route"], "client_asset")

    def test_an_error_claimed_with_a_success_status_is_logged_as_the_500_it_becomes(self):
        def claims_success(handler, request, app):
            handler.send_json({"ok": False}, 200)

        self.fresh()
        with patch.dict(
            api_routes.GET, {"/api/test-claims-success": api_routes.Registration(claims_success)}
        ):
            status, _, raw = self.request("GET", "/api/test-claims-success")
        self.assertEqual(status, 500)
        self.assertEqual(json.loads(raw)["error"]["code"], "application.invalid_error_status")
        self._error(500, "application.invalid_error_status")

    def test_an_invalid_document_is_logged_with_its_code(self):
        self.fresh()
        status, _, raw = self.request(
            "PUT", f"/api/manuscript?world={self.world_id}", {"wire": "broken"}
        )
        self.assertEqual(status, 400)
        code = json.loads(raw)["error"]["code"]
        self.assertEqual(code, "document.invalid_wire")
        line = self._error(400, code)
        self.assertEqual(line["world_id"], self.world_id)


class WorldResolutionTests(_LiveServer):
    def test_each_refusal_names_its_reason(self):
        cases = (
            ("invalid", "not-a-world", 400, None),
            ("not_found", UNKNOWN_WORLD, 404, UNKNOWN_WORLD),
        )
        for reason, world, status, logged_world in cases:
            with self.subTest(reason=reason):
                self.fresh()
                answered, _, _ = self.request("GET", f"/api/manuscript?world={world}")
                self.assertEqual(answered, status)
                line = self.only("world.resolve_failed")
                self.assertEqual(line["reason"], reason)
                self.assertEqual(line.get("world_id"), logged_world)
                self.assertEqual(line.get("world_id_invalid"), None if logged_world else True)
                self.assertNotIn(world if logged_world is None else "\0", repr(self.capture.lines))

        with self.subTest(reason="forbidden"):
            self.fresh()
            with patch.object(
                type(self.application), "resolve_world", side_effect=PermissionError("not yours")
            ):
                answered, _, _ = self.request("GET", f"/api/manuscript?world={self.world_id}")
            self.assertEqual(answered, 403)
            self.assertEqual(self.only("world.resolve_failed")["reason"], "forbidden")

        with self.subTest(reason="storage"):
            self.fresh()
            with patch.object(
                type(self.application),
                "resolve_world",
                side_effect=PermissionError(errno.EACCES, "denied"),
            ):
                answered, _, _ = self.request("GET", f"/api/manuscript?world={self.world_id}")
            self.assertEqual(answered, 503)
            self.assertEqual(self.only("world.resolve_failed")["reason"], "storage")

        # F-547-6: a share that is gone names itself by its Win32 code, whatever the type
        # CPython gives it (53 and 67 a FileNotFoundError, 64 a plain OSError).
        for winerror in (53, 67, 64):
            with self.subTest(reason="storage", winerror=winerror):
                self.fresh()
                with patch.object(
                    type(self.application),
                    "resolve_world",
                    side_effect=win32_error(winerror, "gone", None),
                ):
                    answered, _, raw = self.request("GET", f"/api/manuscript?world={self.world_id}")
                self.assertEqual(answered, 503)
                self.assertEqual(json.loads(raw)["error"]["code"], "storage.unavailable")
                self.assertEqual(self.only("world.resolve_failed")["reason"], "storage")
                self.assertEqual(self.lines("http.unhandled"), [])

    def test_a_world_the_request_only_names_is_not_its_world(self):
        self.fresh()
        status, _, _ = self.request("GET", f"/api/manuscript?world={UNKNOWN_WORLD}")
        self.assertEqual(status, 404)
        self.assertNotIn("world_id", self.only("http.error"))
        self.assertNotIn("world_id", self.only("http.access"))

    def test_a_world_from_the_body_is_the_one_logged(self):
        self.fresh()
        self.request(
            "POST",
            f"/api/assistant/jobs?world={UNKNOWN_WORLD}",
            {"worldId": self.world_id, "kind": "unknown"},
        )
        self.assertEqual(self.lines("world.resolve_failed"), [])
        self.assertEqual(self.only("http.access")["world_id"], self.world_id)


class UnhandledTests(_LiveServer):
    def _expected_failure(self, raised: Exception, status: int, code: str) -> None:
        def refuses(handler, request, app):
            raise raised

        self.fresh()
        with patch.dict(api_routes.GET, {"/api/test-refuses": api_routes.Registration(refuses)}):
            answered, _, raw = self.request("GET", "/api/test-refuses")
        self.assertEqual(answered, status)
        self.assertEqual(self.lines("http.unhandled"), [])
        line = self.only("http.error")
        self.assertEqual(line["status"], status)
        self.assertEqual(line["code"], code)
        self.assertEqual(line["level"], "warning")
        self.assertEqual(json.loads(raw)["error"]["requestId"], line["request_id"])

    def test_a_revision_conflict_is_an_answer_not_an_unhandled_failure(self):
        self._expected_failure(
            RevisionConflict("manuscript", 0, 1), 409, "document.revision_conflict"
        )

    def test_a_route_refusing_with_not_found_or_forbidden_is_not_unhandled(self):
        cases = (
            (ApplicationNotFound("missing"), 404, "application.not_found"),
            (ApplicationForbidden("not yours"), 403, "application.forbidden"),
        )
        for raised, status, code in cases:
            with self.subTest(code=code):
                self._expected_failure(raised, status, code)

    def test_an_unavailable_application_keeps_its_traceback_and_cause(self):
        """A 5xx application error wraps a failure; it stays http.unhandled."""

        def unavailable(handler, request, app):
            try:
                raise OSError("disk gone")
            except OSError as cause:
                raise ApplicationUnavailable(CANARY) from cause

        self.fresh()
        with patch.dict(api_routes.GET, {"/api/test-down": api_routes.Registration(unavailable)}):
            status, _, _ = self.request("GET", "/api/test-down")
        self.assertEqual(status, 503)
        line = self.only("http.unhandled")
        self.assertEqual(line["error_type"], "ApplicationUnavailable")
        self.assertEqual(line["message"], "application.unavailable")
        self.assertIn("in unavailable", line["traceback"])
        self.assertIn("OSError: disk gone", line["traceback"])
        self.assertTrue(
            line["traceback"].endswith("ApplicationUnavailable: application.unavailable")
        )
        self.assertNotIn(CANARY, repr(self.capture.lines))

    def test_a_failing_route_is_logged_with_frames_but_not_its_text(self):
        def fails(handler, request, app):
            raise KeyError(CANARY)

        self.fresh()
        with patch.dict(api_routes.GET, {"/api/test-fails": api_routes.Registration(fails)}):
            status, _, raw = self.request("GET", "/api/test-fails")
        self.assertEqual(status, 500)
        line = self.only("http.unhandled")
        self.assertEqual(line["level"], "error")
        self.assertEqual(line["error_type"], "KeyError")
        self.assertEqual(line["route"], "/api/test-fails")
        self.assertIn("in fails", line["traceback"])
        self.assertTrue(line["traceback"].endswith("KeyError"))
        self.assertNotIn(CANARY, repr(self.capture.lines))
        self.assertEqual(json.loads(raw)["error"]["requestId"], line["request_id"])
        self.assertEqual(self.only("http.error")["code"], "application.internal_error")

    def test_a_failure_after_the_answer_began_is_logged_once(self):
        def fails_late(handler, request, app):
            handler.send_response(200)
            handler.send_header("Content-Length", "10")
            handler.end_headers()
            raise RuntimeError(CANARY)

        logged_before = self.fresh()
        with patch.dict(
            api_routes.GET, {"/api/test-fails-late": api_routes.Registration(fails_late)}
        ):
            # The body never comes; how the client notices depends on the platform.
            with contextlib.suppress(http.client.HTTPException, OSError):
                self.request("GET", "/api/test-fails-late")
            # The client may give up before it sees the id, so wait for the count.
            self.wait_logged(lambda ids: len(ids) > logged_before)
        unhandled = self.only("http.unhandled")
        self.assertEqual(unhandled["status"], 200)
        self.assertNotIn(CANARY, repr(self.capture.lines))

    def _write_fails(self, raised: Exception, *, began: bool, caught: bool = False) -> None:
        """A route whose answer cannot be written: `raised` comes out of the socket.

        `caught`: the route catches it itself and hands it to send_exception, as the
        routes that guard their own reading and writing do (F-R2-4-1).
        """

        def writes(handler, request, app):
            try:
                if began:
                    handler.send_response(200)
                    handler.send_header("Content-Length", "10")
                    handler.end_headers()
                raise raised
            except Exception as exc:
                if not caught:
                    raise
                handler.send_exception(exc)

        logged_before = self.fresh()
        with patch.dict(api_routes.GET, {"/api/test-writes": api_routes.Registration(writes)}):
            with contextlib.suppress(http.client.HTTPException, OSError):
                self.request("GET", "/api/test-writes")
            self.wait_logged(lambda ids: len(ids) > logged_before)

    def client_gone_errors(self) -> list[Exception]:
        return [
            BrokenPipeError(errno.EPIPE, CANARY),
            ConnectionResetError(errno.ECONNRESET, CANARY),
            ConnectionAbortedError(errno.ECONNABORTED, CANARY),
            win32_error(10053, CANARY, None),
            win32_error(10054, CANARY, None),
        ]

    def test_a_browser_that_walked_away_is_no_unhandled_failure(self):
        """D-F-R2-4: a cancelled upload whose answer meets a closed socket."""
        for caught in (False, True):
            for began in (False, True):
                for raised in self.client_gone_errors():
                    with self.subTest(caught=caught, began=began, error=repr(raised)):
                        self._write_fails(raised, began=began, caught=caught)
                        self.assertEqual(self.lines("http.unhandled"), [])
                        self.assertEqual(self.lines("storage.failed"), [])
                        errors = [line for line in self.capture.lines if line["level"] == "error"]
                        self.assertEqual(errors, [])

    def test_a_browser_that_walked_away_counts_alike_caught_or_not(self):
        """F-R2-4-3: a route that catches the error itself counts no success."""
        metrics = self.application.observability.metrics
        counted: list[dict[str, str]] = []

        def increment(name: str, value: int = 1, **labels: str) -> None:
            if name == "http_requests_total" and labels.get("route") == "/api/test-writes":
                counted.append(labels)

        for caught, began in itertools.product((False, True), repeat=2):
            for raised in self.client_gone_errors():
                with self.subTest(caught=caught, began=began, error=repr(raised)):
                    counted.clear()
                    with patch.object(metrics, "increment", side_effect=increment):
                        self._write_fails(raised, began=began, caught=caught)
                    self.assertEqual(len(counted), 1, counted)
                    self.assertEqual(counted[0]["outcome"], "failure")
                    self.assertEqual(counted[0]["error_type"], type(raised).__name__)
                    self.assertNotIn("status", counted[0])
                    self.assertEqual(self.only("http.access")["status"], 200 if began else 0)

    def test_another_write_failure_stays_unhandled(self):
        for caught, began in itertools.product((False, True), repeat=2):
            with self.subTest(caught=caught, began=began):
                self._write_fails(ValueError(CANARY), began=began, caught=caught)  # closed file
                line = self.only("http.unhandled")
                self.assertEqual(line["level"], "error")
                self.assertEqual(line["error_type"], "ValueError")

    def test_handle_error_skips_a_browser_that_walked_away(self):
        for raised in self.client_gone_errors():
            with self.subTest(error=repr(raised)):
                self.fresh()
                try:
                    raise raised
                except OSError:
                    self.httpd.handle_error(cast(Any, None), ("127.0.0.1", 0))
                self.assertEqual(self.lines("http.unhandled"), [])

    def test_handle_error_writes_a_structured_line_instead_of_a_plain_traceback(self):
        self.fresh()
        stderr = io.StringIO()
        try:
            raise ValueError(CANARY)
        except ValueError:
            with patch.object(sys, "stderr", stderr):
                self.httpd.handle_error(cast(Any, None), ("127.0.0.1", 0))
        line = self.only("http.unhandled")
        self.assertEqual(line["error_type"], "ValueError")
        self.assertIn("Traceback", line["traceback"])
        self.assertNotIn(CANARY, repr(self.capture.lines))
        self.assertEqual(stderr.getvalue(), "")


class StorageFailureTests(_LiveServer):
    """A storage failure answers with a stable code and logs the raw one behind it."""

    def fail_with(self, error: Exception):
        def fails(handler, request, app):
            raise error

        self.fresh()
        with patch.dict(api_routes.GET, {"/api/test-storage": api_routes.Registration(fails)}):
            status, _, raw = self.request("GET", "/api/test-storage")
        return status, json.loads(raw)

    def sqlite_error(self, code: int, name: str) -> sqlite3.OperationalError:
        error = sqlite3.OperationalError(f"{CANARY} /private/{CANARY}.db")
        error.sqlite_errorcode = code
        error.sqlite_errorname = name
        return error

    def assert_body_unchanged(self, body: dict, expected: http_errors.HttpError, line: dict):
        wanted = expected.payload()
        wanted["error"]["requestId"] = line["request_id"]
        self.assertEqual(body, wanted)

    def test_each_sqlite_failure_is_logged_with_its_raw_code(self):
        cases = [
            (sqlite3.SQLITE_FULL, "SQLITE_FULL", "storage.full"),
            (sqlite3.SQLITE_READONLY, "SQLITE_READONLY", "storage.read_only"),
            (sqlite3.SQLITE_BUSY, "SQLITE_BUSY", "storage.locked"),
            (sqlite3.SQLITE_READONLY_DBMOVED, "SQLITE_READONLY_DBMOVED", "storage.read_only"),
        ]
        for raw_code, name, code in cases:
            with self.subTest(name):
                status, body = self.fail_with(self.sqlite_error(raw_code, name))
                line = self.only("storage.failed")
                self.assertEqual(status, 503)
                self.assertEqual(line["level"], "error")
                self.assertEqual(line["code"], code)
                self.assertEqual(line["sqlite_code"], raw_code)
                self.assertEqual(line["sqlite_name"], name)
                self.assertNotIn("errno", line)
                self.assert_body_unchanged(body, http_errors.for_status(503, code=code), line)
                self.assertNotIn("sqlite", json.dumps(body))

    def test_a_full_disk_is_logged_with_its_errno(self):
        status, body = self.fail_with(OSError(errno.ENOSPC, f"{CANARY}", f"/private/{CANARY}"))
        line = self.only("storage.failed")
        self.assertEqual(status, 503)
        self.assertEqual(line["code"], "storage.full")
        self.assertEqual(line["errno"], errno.ENOSPC)
        self.assertEqual(line["errno_name"], "ENOSPC")
        self.assertNotIn("sqlite_code", line)
        self.assert_body_unchanged(body, http_errors.for_status(503, code="storage.full"), line)

    def test_an_unclassified_sqlite_failure_is_a_500_with_its_code(self):
        status, body = self.fail_with(self.sqlite_error(sqlite3.SQLITE_CORRUPT, "SQLITE_CORRUPT"))
        line = self.only("storage.failed")
        self.assertEqual(status, 500)
        self.assertEqual((line["code"], line["sqlite_code"]), ("application.internal_error", 11))
        self.assert_body_unchanged(body, http_errors.for_status(500), line)

    def test_the_line_carries_neither_a_path_nor_the_exception_text(self):
        self.fail_with(self.sqlite_error(sqlite3.SQLITE_FULL, "SQLITE_FULL"))
        self.fail_with(OSError(errno.ENOSPC, CANARY, f"/private/{CANARY}"))
        self.assertNotIn(CANARY, repr(self.capture.lines))
        self.assertNotIn("/private", repr(self.capture.lines))
        allowed = log_schema.EVENTS["storage.failed"] | {"event", "level"}
        for line in self.lines("storage.failed"):
            self.assertLessEqual(line.keys(), allowed)

    def test_failures_that_are_not_storage_failures_write_no_line(self):
        for error in (
            PermissionError("denied"),
            FileNotFoundError(errno.ENOENT, "x"),
        ):
            with self.subTest(type(error).__name__):
                self.fail_with(error)
                self.assertEqual(self.lines("storage.failed"), [])

    def test_a_file_the_system_refuses_is_logged_without_its_path(self):
        status, body = self.fail_with(
            PermissionError(errno.EACCES, CANARY, f"/private/{CANARY}.sqlite3")
        )
        line = self.only("storage.failed")
        self.assertEqual(status, 503)
        self.assertEqual((line["code"], line["errno_name"]), ("storage.read_only", "EACCES"))
        self.assert_body_unchanged(body, http_errors.for_status(503, code=line["code"]), line)
        self.assertNotIn(CANARY, repr(self.capture.lines))
        self.assertNotIn("/private", repr(self.capture.lines))

    def test_a_blocked_connection_writes_no_storage_line(self):
        blocked = PermissionError(errno.EACCES, "blocked")
        cast(Any, blocked).winerror = 10013
        status, _ = self.fail_with(blocked)
        self.assertEqual(status, 500)
        self.assertEqual(self.lines("storage.failed"), [])

    def unreachable(self, error: Exception) -> dict:
        """The disk is gone for now: 503, retryable, its cause logged, no defect (T-547)."""

        status, body = self.fail_with(error)
        line = self.only("storage.failed")
        self.assertEqual(status, 503)
        self.assertEqual(body["error"]["code"], "storage.unavailable")
        self.assertIs(body["error"]["retryable"], True)
        self.assertEqual(line["code"], "storage.unavailable")
        self.assertEqual(self.lines("http.unhandled"), [])
        self.assertNotIn(CANARY, repr(self.capture.lines))
        return line

    def test_a_disk_that_cannot_be_reached_is_no_defect(self):
        for number in (errno.EIO, *FILE_ESTALE, errno.EMFILE, errno.ENFILE):
            with self.subTest(errno.errorcode[number]):
                line = self.unreachable(OSError(number, CANARY, f"/private/{CANARY}"))
                self.assertEqual(line["errno"], number)
        for raw_code, name in (
            (sqlite3.SQLITE_IOERR, "SQLITE_IOERR"),
            (sqlite3.SQLITE_IOERR_READ, "SQLITE_IOERR_READ"),
            (sqlite3.SQLITE_IOERR_WRITE, "SQLITE_IOERR_WRITE"),
        ):
            with self.subTest(name):
                line = self.unreachable(self.sqlite_error(raw_code, name))
                self.assertEqual(line["sqlite_code"], raw_code)

    def test_a_drive_windows_reports_gone_is_no_defect(self):
        for winerror in (21, 53, 55, 59, 64, 67, 121, 1117, 1167):
            with self.subTest(winerror=winerror):
                # CPython's own constructor for a Win32 failure, as a failed call builds it.
                line = self.unreachable(win32_error(winerror, CANARY, f"/private/{CANARY}"))
                self.assertIn("errno", line)

    def test_the_other_storage_states_are_no_defect_either(self):
        # D-674: a full, read-only or held disk reaching the dispatcher is no defect.
        for error in (
            OSError(errno.ENOSPC, CANARY),
            OSError(errno.EROFS, CANARY),
            OSError(errno.EBUSY, CANARY),
            self.sqlite_error(sqlite3.SQLITE_FULL, "SQLITE_FULL"),
            self.sqlite_error(sqlite3.SQLITE_BUSY, "SQLITE_BUSY"),
        ):
            with self.subTest(repr(error)):
                status, _ = self.fail_with(error)
                self.assertEqual(status, 503)
                self.assertEqual(self.lines("http.unhandled"), [])
                self.only("storage.failed")

    def test_a_refusal_and_a_file_sqlite_cannot_open_keep_their_defect_line(self):
        # T-545: what the system refuses stays a failure. CANTOPEN may be a wrong path.
        for error, code in (
            (PermissionError(errno.EACCES, CANARY, f"/private/{CANARY}"), "storage.read_only"),
            (self.sqlite_error(sqlite3.SQLITE_CANTOPEN, "SQLITE_CANTOPEN"), "storage.unavailable"),
        ):
            with self.subTest(code):
                status, body = self.fail_with(error)
                self.assertEqual((status, body["error"]["code"]), (503, code))
                self.assertEqual(len(self.lines("http.unhandled")), 1)

    def test_a_socket_code_stays_a_defect(self):
        # F-547-7: a Winsock code says nothing about a disk.
        for error in (win32_error(10024, CANARY, None), OSError(10070, CANARY)):
            with self.subTest(errno=error.errno):
                status, body = self.fail_with(error)
                self.assertEqual(
                    (status, body["error"]["code"]), (500, "application.internal_error")
                )
                self.assertEqual(len(self.lines("http.unhandled")), 1)
                self.assertEqual(self.lines("storage.failed"), [])

    def test_a_short_read_and_a_defect_stay_a_500_with_one_unhandled_line(self):
        for error in (
            self.sqlite_error(sqlite3.SQLITE_IOERR_SHORT_READ, "SQLITE_IOERR_SHORT_READ"),
            RuntimeError(CANARY),
            MemoryError(),
        ):
            with self.subTest(type(error).__name__):
                status, body = self.fail_with(error)
                self.assertEqual(
                    (status, body["error"]["code"]), (500, "application.internal_error")
                )
                self.assertEqual(len(self.lines("http.unhandled")), 1)

    def test_the_log_fields_never_reach_the_response_payload(self):
        error = http_errors.from_exception(self.sqlite_error(sqlite3.SQLITE_FULL, "SQLITE_FULL"))
        self.assertEqual(error.log_fields["sqlite_code"], sqlite3.SQLITE_FULL)
        self.assertEqual(
            error.payload(), http_errors.for_status(503, code="storage.full").payload()
        )
        self.assertEqual(error, http_errors.for_status(503, code="storage.full"))


class LoggerTests(unittest.TestCase):
    def setUp(self):
        self.stream = io.StringIO()
        self.logger = StdlibStructuredLogger("quiltor.test.schema", self.stream)

    def written(self) -> dict:
        return json.loads(self.stream.getvalue().splitlines()[-1])

    def test_a_registered_event_writes_only_its_fields(self):
        self.logger.event("info", "http.access", route="/api/version", body=CANARY)
        line = self.written()
        self.assertEqual(line["route"], "/api/version")
        self.assertEqual(line["dropped_fields"], ["body"])
        self.assertNotIn(CANARY, self.stream.getvalue())

    def test_a_value_breaking_its_rule_is_replaced(self):
        self.logger.event("info", "http.access", world_id=CANARY, sub="a b", status="200")
        line = self.written()
        self.assertEqual(line["world_id"], log_schema.INVALID)
        self.assertEqual(line["sub"], log_schema.INVALID)
        self.assertEqual(line["status"], log_schema.INVALID)
        self.logger.event("warning", "http.error", code="Not A Code")
        self.assertEqual(self.written()["code"], "invalid_code")

    def test_legacy_events_keep_their_lines(self):
        self.logger.event("warning", "place_map.upload_rejected", error_code="x.y")
        line = self.written()
        self.assertEqual(line["error_code"], "x.y")
        self.assertNotIn("dropped_fields", line)

    def test_a_line_inside_a_request_carries_its_id(self):
        context = log_schema.RequestContext("abcdefgh12", "GET", "/api/version")
        with log_schema.request_scope(context):
            self.logger.event("warning", "persistence.operation_failed", operation="save")
        self.assertEqual(self.written()["request_id"], "abcdefgh12")
        self.assertIsNone(log_schema.current_request.get())

    def test_without_configuration_there_is_one_stderr_stream_at_info(self):
        name = "quiltor.test.default"
        logger = logging.getLogger(name)
        StdlibStructuredLogger(name)
        StdlibStructuredLogger(name)
        handlers = logger.handlers
        self.assertEqual(len(handlers), 1)
        handler = handlers[0]
        assert type(handler) is logging.StreamHandler
        self.assertIs(handler.stream, sys.stderr)
        self.assertEqual(logger.level, logging.INFO)

    def test_the_world_id_rule_is_the_catalogues_own(self):
        from quiltor.infrastructure.persistence.sqlite import world_catalog

        self.assertIs(log_schema.WORLD_ID_RE, world_catalog.WORLD_ID_RE)

    def test_request_ids(self):
        self.assertRegex(log_schema.new_request_id(), GENERATED_ID)
        self.assertEqual(log_schema.accept_request_id("a" * 32), ("a" * 32, False))
        for refused in ("a" * 7, "a" * 65, "abc\ndefgh", "abcdefgh!"):
            accepted, rejected = log_schema.accept_request_id(refused)
            self.assertTrue(rejected, refused)
            self.assertRegex(accepted, GENERATED_ID)


def _event_name_argument(call: ast.Call, position: int, keyword: str) -> ast.expr | None:
    if len(call.args) > position:
        return call.args[position]
    for given in call.keywords:
        if given.arg == keyword:
            return given.value
    return None


def _callee_name(call: ast.Call) -> str | None:
    if isinstance(call.func, ast.Attribute):
        return call.func.attr
    if isinstance(call.func, ast.Name):
        return call.func.id
    return None


def _event_names_in_source() -> tuple[list[tuple[str, int, str]], list[str]]:
    """Every event name written under src/ as (file, line, name), plus the wrappers found.

    A name reaches `logger.event(level, name, ...)` either as a literal or through a
    function parameter, as `_observe_failure(app, event, exc)` and `log_rejection` do.
    Wrappers are found by fixpoint: a function that passes one of its parameters as the
    name to `.event(` or to another wrapper is a wrapper, and the literal handed to it
    at each call site is an event name too. A new wrapper is picked up without being listed.
    """
    trees = {
        path: ast.parse(path.read_text(encoding="utf-8")) for path in sorted(SOURCE.rglob("*.py"))
    }
    # wrapper name -> (positional index of the name parameter, its keyword)
    wrappers: dict[str, tuple[int, str]] = {}
    changed = True
    while changed:
        changed = False
        for tree in trees.values():
            for func in ast.walk(tree):
                if not isinstance(func, ast.FunctionDef | ast.AsyncFunctionDef):
                    continue
                if func.name in wrappers:
                    continue
                params = [a.arg for a in func.args.posonlyargs + func.args.args]
                if params[:1] in (["self"], ["cls"]):
                    params = params[1:]
                params += [a.arg for a in func.args.kwonlyargs]
                for call in ast.walk(func):
                    if not isinstance(call, ast.Call):
                        continue
                    callee = _callee_name(call)
                    if callee == "event":
                        argument = _event_name_argument(call, 1, "name")
                    elif callee in wrappers:
                        argument = _event_name_argument(call, *wrappers[callee])
                    else:
                        continue
                    if isinstance(argument, ast.Name) and argument.id in params:
                        wrappers[func.name] = (params.index(argument.id), argument.id)
                        changed = True
                        break
    found: list[tuple[str, int, str]] = []
    for path, tree in trees.items():
        relative = path.relative_to(ROOT).as_posix()
        for call in ast.walk(tree):
            if not isinstance(call, ast.Call):
                continue
            callee = _callee_name(call)
            if callee == "event":
                argument = _event_name_argument(call, 1, "name")
            elif callee in wrappers:
                argument = _event_name_argument(call, *wrappers[callee])
            else:
                continue
            if isinstance(argument, ast.Constant) and isinstance(argument.value, str):
                found.append((relative, call.lineno, argument.value))
    return found, sorted(wrappers)


class EventRegistryTests(unittest.TestCase):
    def test_every_event_literal_is_registered(self):
        known = log_schema.EVENTS.keys() | log_schema.LEGACY_EVENTS
        found, _ = _event_names_in_source()
        unregistered = [f"{file}:{line}: {name}" for file, line, name in found if name not in known]
        self.assertEqual(unregistered, [], "register these in observability/schema.py")

    def test_names_passed_through_a_parameter_are_checked_too(self):
        found, wrappers = _event_names_in_source()
        self.assertIn("_observe_failure", wrappers)
        self.assertIn("log_rejection", wrappers)
        passed_on = {name for file, _, name in found if file.endswith("routes/backup.py")}
        self.assertIn("backup.preview_failed", passed_on)
        self.assertIn("backup.login_callback_failed", passed_on)
        self.assertGreater(len(passed_on), 5)


if __name__ == "__main__":
    unittest.main()
