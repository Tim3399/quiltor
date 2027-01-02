"""T-71 P6: nothing an author wrote, and no secret a request carried, reaches the server log.

Every path that writes a line is driven with canary values -- one per category of the
plan's deny list (T-71 plan, section 3.1) -- and then the whole output is searched: the
stderr stream and the log file, byte for byte, not the parsed fields. A field rule that
masks a value as "<invalid>" would hide a leak from a test that reads fields, so most
canaries are shaped to pass those rules: letters and digits only.

Allowed on purpose (plan 3): the log file's own path in `logging.configured`, and the id
of a world that failed to resolve in `world.resolve_failed` -- it is a hex id the server
checked, and nothing else may carry it before the world is resolved.
"""

from __future__ import annotations

import contextlib
import dataclasses
import errno
import functools
import http.client
import io
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
from copy import deepcopy
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.application.backup_manifest import BackupContractError
from quiltor.application.backups import BackupGatewayError, BackupServerAnswer, CopyCheck
from quiltor.application.backups.errors import BackupSignOutFailed
from quiltor.application.synchronization.types import SavedSync
from quiltor.delivery.http import routes as api_routes
from quiltor.infrastructure.backup import adapters as backup_adapters
from quiltor.infrastructure.backup import periodic as periodic_module
from quiltor.infrastructure.backup import snapshots
from quiltor.infrastructure.backup.login import BackupLoginRuntime
from quiltor.infrastructure.backup.snapshots import SnapshotStore
from quiltor.infrastructure.identity.runtime import ProviderUnavailable
from quiltor.infrastructure.inference.anthropic_engine import AnthropicInferenceEngine
from quiltor.infrastructure.inference.usage_limits_file import UsageLimitsSource
from quiltor.infrastructure.observability import StdlibStructuredLogger
from quiltor.infrastructure.observability import schema as log_schema
from quiltor.infrastructure.persistence import map_image_keepers
from quiltor.infrastructure.persistence.assistant_usage import ledger_path
from quiltor.infrastructure.persistence.sqlite import restore as restore_module
from quiltor.infrastructure.persistence.sqlite.connection import connection
from quiltor.infrastructure.platform import system
from quiltor.infrastructure.platform.adapters.credentials import (
    RestrictedFileCredentialVault,
    WindowsDpapiCredentialVault,
)
from quiltor.infrastructure.platform.ports import ProcessLockTimeout
from quiltor.infrastructure.platform.process_presence import ALONE, start_lock
from tests.python.test_server_logging import _LiveServer

MAP_IMAGE = (
    Path(__file__).resolve().parents[2] / "distribution/assets/icons/icon.iconset/icon_128x128.png"
)

# One canary per category of plan 3.1, plus the request-borne values the brief names.
# Letters and digits only, so no field rule can turn them into "<invalid>" and hide them.
CANARIES = {
    "prose": "CNRYprose7f3a",  # 1: manuscript text
    "chapter_title": "CNRYtitle7f3a",  # 1: a title
    "world_name": "CNRYworld7f3a",  # 1: a world's name
    "storyboard": "CNRYboard7f3a",  # 1: storyboard content
    "body_key": "CNRYbodykey7f3a",  # 2: a key the sender chose
    "body_raw": "CNRYbodyraw7f3a",  # 2: a body that is no JSON
    "if_match": "CNRYifmatch7f3a",  # 2: a header the route reads
    "query_token": "CNRYtoken7f3a",  # 3: ?token=
    "query_render": "CNRYrender7f3a",  # 3: ?renderToken=
    "query_key": "CNRYqkey7f3a",  # 3: an unknown parameter's name
    "query_value": "CNRYqvalue7f3a",  # 3: an unknown parameter's value
    "query_world": "CNRYqworld7f3a",  # 3: ?world= that is no world id
    "path": "CNRYpath7f3a",  # 3: an unknown route's path
    "cookie_session": "CNRYcookie7f3a",  # 4: the session cookie
    "cookie_login": "CNRYlogin7f3a",  # 4: the login-state cookie
    "bearer": "CNRYbearer7f3a",  # 5: Authorization
    "oidc_token": "CNRYoidc7f3a",  # 5: tokens a session holds
    "api_key": "CNRYapikey7f3a",  # 6: QUILTOR_BACKUP_TOKEN
    "email": "CNRYemail7f3a",  # 7: the session's email
    "name": "CNRYname7f3a",  # 7: the session's name
    "file_path": "CNRYfile7f3a",  # 8: a path that carries a world's name
    "exception": "CNRYexc7f3a",  # an exception's own text
    "request_id": "CNRYrid7f3a",  # an implausible X-Request-Id
    "origin": "cnryorigin7f3a",  # a foreign Origin header
}
# A well-formed id of a world nobody has: the one value allowed in world.resolve_failed.
UNRESOLVED_WORLD = "c0ffee" * 5 + "ab"
ALLOWED_IN = {UNRESOLVED_WORLD: {"world.resolve_failed"}}

# Every event of plan 2.2 must have been written by the scenarios at least once, or a
# clean log would only prove that the path was never taken.
REQUIRED_EVENTS = frozenset(log_schema.EVENTS)

# The failures routes/backup.py reports through _observe_failure (T-72 found them
# unregistered, T-122 registered them). Each carries the exception's type and nothing else.
BACKUP_FAILURES = frozenset(
    {
        "backup.preview_failed",
        "backup.remote_worlds_failed",
        "backup.snapshot_failed",
        "backup.local_restore_request_invalid",
        "backup.local_restore_failed",
        "backup.login_start_failed",
        "backup.logout_failed",
        "backup.login_callback_rejected",
        "backup.login_callback_failed",
        "backup.damaged_sources_failed",
        "backup.damaged_restore_request_invalid",
        "backup.damaged_restore_failed",
    }
)


class _PrivacyServer(_LiveServer):
    def setUp(self):
        logs = tempfile.TemporaryDirectory()
        self.addCleanup(logs.cleanup)
        self.log_file = Path(logs.name) / "quiltor-server.log"
        self.stderr = io.StringIO()
        environment = patch.dict(
            os.environ,
            {
                "QUILTOR_LOG_FILE": str(self.log_file),
                "QUILTOR_LOG_LEVEL": "DEBUG",
                "QUILTOR_BACKUP_TOKEN": CANARIES["api_key"],
            },
        )
        environment.start()
        self.addCleanup(environment.stop)
        # The start-up line (logging.configured) goes to whatever stderr is then.
        with patch.object(sys, "stderr", self.stderr):
            super().setUp()
        # _LiveServer quietened the logger into a buffer of its own; point it back at
        # both outputs this test reads. The file keeps what start-up wrote to it.
        StdlibStructuredLogger(stream=self.stderr, level="DEBUG", file=self.log_file)

    # ---------- reading the output ----------

    def output(self) -> str:
        for handler in __import__("logging").getLogger("quiltor").handlers:
            handler.flush()
        return self.stderr.getvalue() + "\n" + self.log_file.read_text(encoding="utf-8")

    def assert_clean(self) -> None:
        text = self.output()
        hits = [name for name, value in CANARIES.items() if value in text]
        self.assertEqual(hits, [], f"canaries in the log: {hits}\n{self._lines_with(hits)}")
        for line in text.splitlines():
            for value, events in ALLOWED_IN.items():
                if value in line:
                    event = json.loads(line).get("event")
                    self.assertIn(event, events, f"{value} outside {events}: {line}")
        for line in self.parsed():
            if line.get("event") == "logging.configured" and "file" in line:
                self.assertEqual(line["file"], str(self.log_file))

    def _lines_with(self, names) -> str:
        values = [CANARIES[name] for name in names]
        return "\n".join(
            line for line in self.output().splitlines() if any(v in line for v in values)
        )

    def parsed(self) -> list[dict]:
        lines = []
        for raw in self.output().splitlines():
            if raw.strip():
                lines.append(json.loads(raw))
        return lines

    def events(self) -> set[str]:
        return {line["event"] for line in self.parsed()}

    # ---------- the scenarios ----------

    def manuscript_path(self, world: str | None = None) -> str:
        return f"/api/manuscript?world={world or self.world_id}"

    def envelope(self) -> dict:
        status, _, raw = self.request("GET", self.manuscript_path())
        self.assertEqual(status, 200)
        return json.loads(raw)

    def scenario_content(self):
        status, _, raw = self.request(
            "POST", "/api/worlds/create", {"title": CANARIES["world_name"], "backupUrl": ""}
        )
        self.assertEqual(status, 200)
        named_world = json.loads(raw)["world"]["id"]
        self.request("GET", f"/api/worlds?{CANARIES['query_key']}=1")
        envelope = self.envelope()
        chapter = envelope["payload"]["chapters"][0]
        chapter["title"] = CANARIES["chapter_title"]
        chapter["body"] = f"Der Morgen lag still. {CANARIES['prose']}"
        status, _, _ = self.request("PUT", self.manuscript_path(), envelope)
        self.assertEqual(status, 200)
        self.request("GET", self.manuscript_path(named_world))
        status, _, raw = self.request("GET", f"/api/storyboards?world={self.world_id}")
        boards = json.loads(raw)
        boards["payload"]["nodes"] = [
            {"id": CANARIES["storyboard"], "label": CANARIES["storyboard"]}
        ]
        self.request("PUT", f"/api/storyboards?world={self.world_id}", boards)

    def scenario_rejected_saves(self):
        envelope = self.envelope()
        foreign_key = deepcopy(envelope)
        foreign_key[CANARIES["body_key"]] = CANARIES["prose"]
        self.assertEqual(self.request("PUT", self.manuscript_path(), foreign_key)[0], 400)
        payload_key = deepcopy(envelope)
        payload_key["payload"][CANARIES["body_key"]] = [CANARIES["prose"]]
        payload_key["payload"]["hiddenElements"] = [{CANARIES["body_key"]: 1}]
        self.assertEqual(self.request("PUT", self.manuscript_path(), payload_key)[0], 400)
        raw_body = f'{{"{CANARIES["body_raw"]}": '.encode()
        self.assertEqual(self.request("PUT", self.manuscript_path(), raw_body)[0], 400)
        bad_match = {"If-Match": f'"{CANARIES["if_match"]}"'}
        self.assertEqual(self.request("PUT", self.manuscript_path(), envelope, bad_match)[0], 400)
        mismatch = {"If-Match": f'"{envelope["revision"] + 7}"'}
        self.assertEqual(self.request("PUT", self.manuscript_path(), envelope, mismatch)[0], 400)
        stale = deepcopy(envelope)
        self.assertEqual(self.request("PUT", self.manuscript_path(), envelope)[0], 200)
        self.assertEqual(self.request("PUT", self.manuscript_path(), stale)[0], 409)

    def scenario_query_and_headers(self):
        query = (
            f"&token={CANARIES['query_token']}&renderToken={CANARIES['query_render']}"
            f"&{CANARIES['query_key']}={CANARIES['query_value']}"
        )
        headers = {
            "Cookie": (
                f"quiltor_session={CANARIES['cookie_session']}; "
                f"quiltor_login_state={CANARIES['cookie_login']}"
            ),
            "Authorization": f"Bearer {CANARIES['bearer']}",
        }
        self.request("GET", self.manuscript_path() + query, headers=headers)
        self.request("GET", f"/api/{CANARIES['path']}?x={CANARIES['query_value']}")
        self.request("GET", f"/{CANARIES['path']}.js?{CANARIES['query_key']}=1")
        self.request(
            "GET", "/api/version", headers={"Origin": f"https://{CANARIES['origin']}.example"}
        )
        for request_id in (
            CANARIES["request_id"] + "x" * 64,
            f"{CANARIES['request_id']} spaced",
            CANARIES["request_id"][:5],
        ):
            self.request("GET", "/api/version", headers={"X-Request-Id": request_id})

    def scenario_sessions(self):
        identity = self.application.identity
        original = identity.resolve

        def with_personal_data(handler):
            session = original(handler)
            if session is None:
                return None
            return dataclasses.replace(
                session,
                email=f"{CANARIES['email']}@example.org",
                name=CANARIES["name"],
                refresh_token=CANARIES["oidc_token"],
                id_token=CANARIES["oidc_token"],
            )

        with patch.object(identity, "resolve", side_effect=with_personal_data):
            self.request("GET", self.manuscript_path())
            self.request("GET", self.manuscript_path(UNRESOLVED_WORLD))
        cookie = {"Cookie": f"quiltor_session={CANARIES['cookie_session']}"}
        with patch.object(identity, "resolve", return_value=None):
            self.assertEqual(self.request("GET", self.manuscript_path(), headers=cookie)[0], 401)

    def scenario_login_without_roles(self):
        """An OIDC login whose ID token carries no role claims (T-58 G0). The provider
        side is faked: only the callback's own logging is under test here."""
        identity = self.application.identity
        sub = "sub-0f3a"
        session = SimpleNamespace(session_id="login-session", sub=sub, roles=(), render_world=None)
        fake = MagicMock()
        fake.consume_pending_login.return_value = {
            "verifier": "v",
            "redirect_uri": "http://127.0.0.1/auth/callback",
            "nonce": "n",
        }
        fake.exchange_code.return_value = {"id_token": CANARIES["oidc_token"]}
        fake.verify_id_token.return_value = {
            "sub": sub,
            "email": f"{CANARIES['email']}@example.org",
            "name": CANARIES["name"],
        }
        fake.create_session.return_value = session.session_id
        fake.get_session.return_value = session
        fake.store_session_tokens.return_value = session
        fake.session_ttl = 60
        state = "state0f3a"
        with (
            patch.object(identity, "multi_user", True),
            patch.object(identity, "auth", fake),
        ):
            status = self.request(
                "GET",
                f"/auth/callback?code=c&state={state}",
                headers={"Cookie": f"quiltor_login_state={state}"},
            )[0]
        self.assertEqual(status, 302)
        hints = [line for line in self.parsed() if line["event"] == "identity.login_without_roles"]
        self.assertTrue(hints)
        for line in hints:
            self.assertEqual(line["sub"], sub)
            self.assertIs(line["roles_claim_present"], False)

    def scenario_login_unavailable(self):
        """/login while the identity provider is away (T-253). The provider's own text
        and everything the request carried must stay out of the one line this writes."""
        identity = self.application.identity
        fake = MagicMock()
        fake.get_session.return_value.render_world = None
        fake.start_login.side_effect = ProviderUnavailable(
            f"https://{CANARIES['exception']}.example said no"
        )
        with (
            patch.object(identity, "multi_user", True),
            patch.object(identity, "auth", fake),
        ):
            status, _, body = self.request(
                "GET",
                f"/login?ui_locales={CANARIES['query_value']}&{CANARIES['query_key']}=1",
                headers={
                    "Accept-Language": CANARIES["prose"],
                    "Cookie": f"quiltor_login_state={CANARIES['cookie_login']}",
                },
            )
        self.assertEqual(status, 503)
        self.assertNotIn(CANARIES["exception"], body.decode("utf-8"))
        lines = [line for line in self.parsed() if line["event"] == "identity.login_unavailable"]
        self.assertTrue(lines)
        for line in lines:
            self.assertEqual(line["error_type"], "ProviderUnavailable")
            self.assertEqual(line["level"], "warning")
            self.assertLessEqual(
                set(line) - {"event", "level", "timestamp"}, {"request_id", "error_type"}
            )

    def scenario_worlds(self):
        self.assertEqual(self.request("GET", self.manuscript_path(CANARIES["query_world"]))[0], 400)
        self.assertEqual(self.request("GET", self.manuscript_path(UNRESOLVED_WORLD))[0], 404)
        # Another account's world, and one whose file the system refuses (T-518).
        for error, status in (
            (PermissionError(CANARIES["exception"]), 403),
            (PermissionError(errno.EACCES, CANARIES["exception"], CANARIES["file_path"]), 503),
        ):
            with patch.object(type(self.application), "resolve_world", side_effect=error):
                self.assertEqual(self.request("GET", self.manuscript_path())[0], status)
        self.request(
            "POST", "/api/assistant/jobs", {"worldId": CANARIES["query_world"], "kind": "x"}
        )
        worlds = type(self.application.application.worlds)
        with patch.object(
            worlds, "delete", side_effect=OSError(errno.EBUSY, CANARIES["exception"])
        ):
            self.assertEqual(
                self.request("POST", "/api/worlds/delete", {"id": self.world_id})[0], 503
            )

    def _failing_route(self, path: str, error_or_route):
        route = error_or_route
        if isinstance(error_or_route, BaseException):

            def route(handler, request, app):
                raise error_or_route

        return patch.dict(api_routes.GET, {path: api_routes.Registration(route)})

    def scenario_unhandled(self):
        with self._failing_route("/api/test-key", KeyError(CANARIES["exception"])):
            self.assertEqual(self.request("GET", "/api/test-key")[0], 500)
        chained = RuntimeError("plain")
        chained.__cause__ = ValueError(CANARIES["exception"])
        with self._failing_route("/api/test-chain", chained):
            self.request("GET", "/api/test-chain")

        def fails_late(handler, request, app):
            handler.send_response(200)
            handler.send_header("Content-Length", "10")
            handler.end_headers()
            raise RuntimeError(CANARIES["exception"])

        logged = self.fresh()
        with self._failing_route("/api/test-late", fails_late):
            with contextlib.suppress(http.client.HTTPException, OSError):
                self.request("GET", "/api/test-late")
            self.wait_logged(lambda ids: len(ids) > logged)
        try:
            raise ValueError(CANARIES["exception"])
        except ValueError:
            with patch.object(sys, "stderr", io.StringIO()):
                self.httpd.handle_error(cast(Any, None), ("127.0.0.1", 0))

    def scenario_storage(self):
        disk = OSError(errno.ENOSPC, CANARIES["exception"], CANARIES["file_path"])
        broken = OSError(errno.EIO, CANARIES["exception"], CANARIES["file_path"])
        quiet = sqlite3.OperationalError("database or disk is full")
        quiet.sqlite_errorcode = sqlite3.SQLITE_FULL
        quiet.sqlite_errorname = "SQLITE_FULL"
        for index, error in enumerate((disk, broken, quiet)):
            path = f"/api/test-storage-{index}"
            with self._failing_route(path, error):
                self.assertIn(self.request("GET", path)[0], {500, 503})

    def scenario_sqlite_text(self):
        # A failure that stays a defect, so it writes http.unhandled: a full disk no longer
        # does (T-547, D-674).
        broken = sqlite3.DatabaseError(f"{CANARIES['exception']} {CANARIES['file_path']}.db")
        broken.sqlite_errorcode = sqlite3.SQLITE_CORRUPT
        broken.sqlite_errorname = "SQLITE_CORRUPT"
        with self._failing_route("/api/test-sqlite-text", broken):
            self.assertEqual(self.request("GET", "/api/test-sqlite-text")[0], 500)

    def scenario_operator_only(self):
        # A hosted server refuses an install and a device sync; each line names the
        # route, not the body.
        self.application.operation_profile = "hosted"
        try:
            status, _, _ = self.request(
                "POST", "/api/writing-assistance/grammar/install", {"x": CANARIES["prose"]}
            )
            self.assertEqual(status, 403)
            status, _, _ = self.request("POST", "/api/sync", {"x": CANARIES["prose"]})
            self.assertEqual(status, 403)
        finally:
            self.application.operation_profile = "local"

    def scenario_backup(self):
        # Every backup failure path, with the author's text and a world-named path in the
        # exception and in the request. The backup service's methods are stubbed on its class,
        # because the services are a frozen dataclass.
        text, path = CANARIES["exception"], CANARIES["file_path"]
        complete_login = MagicMock(side_effect=ValueError(f"{text} {path}"))
        stubs = {
            "default_endpoint": MagicMock(return_value="https://backup.example"),
            "preview_local": MagicMock(side_effect=OSError(errno.EACCES, text, path)),
            "list_remote_worlds": MagicMock(
                side_effect=BackupGatewayError(
                    f"{text} {path}", params={"operation": "list_remote_worlds"}
                )
            ),
            "commit": MagicMock(side_effect=BackupGatewayError(params={"operation": "upload"})),
            "restore_remote": MagicMock(
                side_effect=BackupGatewayError(
                    f"{text} {path}", params={"operation": "restore_remote"}
                )
            ),
            "restore_local": MagicMock(side_effect=OSError(errno.ENOENT, text, path)),
            "end_login": MagicMock(side_effect=BackupSignOutFailed(f"{text} {path}")),
            "begin_login": MagicMock(side_effect=RuntimeError(f"{text} {path}")),
            "complete_login": complete_login,
        }
        service = type(self.application.application.backups)
        world = self.world_id
        with (
            patch.multiple(service, **stubs),
            patch.object(type(self.application), "backup_authorization", return_value=None),
        ):
            self.request("GET", f"/api/backups/preview?world={world}&name={path}")
            self.request("GET", "/api/backup/remote")
            self.request("POST", "/api/backup", {"worldId": world, "message": CANARIES["prose"]})
            self.request("POST", "/api/backups/restore", f'{{"{CANARIES["body_raw"]}": '.encode())
            self.request("POST", "/api/backups/restore", {"worldId": world, "name": path})
            self.request("POST", f"/api/backup/login?world={world}", {})
            self.request("POST", f"/api/backup/logout?world={world}", {})
            self.request("GET", f"/backup/callback?code={CANARIES['oidc_token']}&state={path}")
            complete_login.side_effect = RuntimeError(f"{text} {path}")
            self.request("GET", f"/backup/callback?code={CANARIES['oidc_token']}&state={path}")
        # The damaged-world recovery routes (T-439-2): a source listing that fails, a body
        # that is not JSON and a restore that fails, each with the author's text in it.
        damaged = type(self.application.application.damaged_worlds)
        damaged_stubs = {
            "sources": MagicMock(side_effect=BackupGatewayError(params={"operation": "list"})),
            # A version that fails its check, carrying the author's text (F-537-7: a defect
            # would go to the server's own handler instead).
            "restore": MagicMock(
                side_effect=BackupContractError("backup_restore_failed", f"{text} {path}")
            ),
        }
        with patch.multiple(damaged, **damaged_stubs):
            self.request("GET", f"/api/backups/damaged?world={world}")
            self.request(
                "POST", "/api/backups/damaged/restore", f'{{"{CANARIES["body_raw"]}": '.encode()
            )
            self.request(
                "POST",
                "/api/backups/damaged/restore",
                {"worldId": world, "source": "local", "ref": path},
            )
        # A listing whose history was left out (D-CI-49612601438-1), with a title in it.
        skipped = {"ok": True, "title": text, "versions": [], "historyAvailable": False}
        with patch.object(damaged, "sources", MagicMock(return_value={**skipped, "local": []})):
            self.request("GET", f"/api/backups/damaged?world={world}")

    def scenario_start_lock(self) -> None:
        """Another start on the data folder holds the start lock too long (T-437)."""
        data = self.application.data_directory
        impatient = functools.partial(start_lock, seconds=0.05)
        with (
            start_lock(data),
            patch("quiltor.bootstrap.web.start_lock", impatient),
            # The sweep would run over the real system temp (F-473-2).
            patch("quiltor.bootstrap.web.start_restore_sweep"),
            self.application.starting(),
        ):
            pass

    def scenario_process_locks(self) -> None:
        """Another process holds a world (T-536), and a folder where locks do not work."""
        held = MagicMock(side_effect=ProcessLockTimeout())
        with patch.object(self.application.world_lifecycle, "_across", held):
            self.assertEqual(
                self.request("POST", "/api/worlds/delete", {"id": self.world_id})[0], 503
            )
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        refused = OSError(errno.EROFS, CANARIES["exception"], CANARIES["file_path"])
        with patch.object(system.process_locks()._ranges, "open", side_effect=refused):
            with system.process_locks().hold(Path(folder.name) / "x.lock", 0, timeout=0) as state:
                self.assertEqual(state, "unavailable")

    def scenario_staging_sweep(self) -> None:
        """The sweep of a start fails with a path and the author's text in the error (T-435)."""
        app = self.application
        failure = OSError(errno.EACCES, CANARIES["exception"], CANARIES["file_path"])
        with (
            patch.object(app, "presence", MagicMock(state=ALONE)),
            patch("quiltor.bootstrap.web.sweep_orphaned_staging", side_effect=failure),
        ):
            app.sweep_staging()
            assert app.sweeping is not None
            app.sweeping.join(30)

    def scenario_assistant_limits(self) -> None:
        """The limits file is unset, read, broken and missing (T-584); the author's words and
        the file's values sit in it, only its path and field pointers may be written."""
        logger = self.application.observability.logger
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        path = Path(folder.name) / "limits.json"
        document = json.loads(
            (Path(__file__).resolve().parents[2] / "assistant-limits.example.json").read_text(
                encoding="utf-8"
            )
        )
        document["host"] = CANARIES["world_name"]
        document["prices"]["local"]["version"] = CANARIES["prose"]
        path.write_text(json.dumps(document), encoding="utf-8")
        UsageLimitsSource(None, logger)
        source = UsageLimitsSource(path, logger)
        document["userDefaults"]["dayMicro"] = -1
        document["accounts"] = {"sub-a": {"monthMicro": CANARIES["chapter_title"]}}
        path.write_text(json.dumps(document), encoding="utf-8")
        os.utime(path, ns=(1_700_000_000_000_000_000, 1_700_000_000_000_000_000))
        source.current()
        UsageLimitsSource(Path(folder.name) / "missing.json", logger)

    def scenario_claude_engine(self):
        # A refused setting, then what the provider refuses, its answer full of canaries
        # (T-712). No SDK and no call: only the mapping of an error answer.
        engine = AnthropicInferenceEngine(
            None,
            self.application.observability.logger,
            environ={
                "QUILTOR_AI_PROVIDER": "anthropic",
                "QUILTOR_AI_KEY": CANARIES["api_key"],
                "QUILTOR_AI_MODEL_NAME": CANARIES["name"],
            },
        )
        said = f"{CANARIES['api_key']} {CANARIES['prose']} credit balance is too low"
        for status in (401, 400):
            engine._failure(SimpleNamespace(status_code=status, body={"error": {"message": said}}))

    def scenario_backup_label(self):
        # Keeping a version whose label cannot be appended, with a world-named path and the
        # author's text in the exception (T-165).
        text, path = CANARIES["exception"], CANARIES["file_path"]
        with patch.object(
            SnapshotStore, "_append_label", side_effect=OSError(errno.ENOSPC, text, path)
        ):
            self.request("POST", "/api/backup", {"worldId": self.world_id, "message": ""})

    def scenario_backup_file_left_out(self):
        # A file of the author's own that no version takes, and a renaming that fails; the
        # names and the error carry canaries (N3-F4). The note makes sure a version is made.
        folder = self.application.data_directory / "manuscripts" / self.world_id
        folder.mkdir(parents=True, exist_ok=True)
        (folder / f"{CANARIES['prose']}\u2215.md").write_bytes(b"x")
        (folder / "neu.md").write_bytes(os.urandom(8).hex().encode())
        with patch.object(
            snapshots,
            "bring_over_refused",
            side_effect=OSError(errno.EACCES, CANARIES["exception"], CANARIES["file_path"]),
        ):
            self.request("POST", "/api/backup", {"worldId": self.world_id, "message": ""})

    def scenario_login_store(self):
        # A broken file of the backup logins is put aside for a new one: the composed runtime,
        # with the folder's name, the server and the token as canaries (D-639). No real DPAPI.
        folder = self.enterContext(tempfile.TemporaryDirectory())
        path = Path(folder) / CANARIES["file_path"].replace("/", "_").replace("\\", "_")
        path.write_bytes(CANARIES["exception"].encode())
        notify = self.application.observability.logger
        vault = WindowsDpapiCredentialVault(
            path, lambda: notify.event("warning", "backup.login_store_set_aside")
        )
        with patch.object(vault, "_protect", side_effect=lambda payload: payload):
            vault.write("service", CANARIES["file_path"], CANARIES["api_key"])

    def scenario_login_held(self):
        # Another process holds the backup logins (T-529): a sign-out is busy, a login is kept
        # but not stored yet. The server, a world-named folder and the tokens are canaries.
        folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        notify = self.application.observability.logger

        class Held:
            @contextlib.contextmanager
            def hold(self, *args, **kwargs):
                raise ProcessLockTimeout()
                yield

            def report_unavailable_to(self, report):
                pass

        runtime = BackupLoginRuntime(
            vault=RestrictedFileCredentialVault(folder / CANARIES["file_path"].replace("/", "_")),
            data_directory=folder,
            change_marker=folder / "changed",
            login_lock=folder / "backup-login.lock",
            process_locks=Held(),
            report=lambda event: notify.event("warning", event),
        )
        self.addCleanup(runtime.forget_cache)
        base = f"https://{CANARIES['file_path'].replace('/', '-')}.example"
        with contextlib.suppress(BackupGatewayError):
            runtime.sign_out(base)
        gateway = MagicMock()
        gateway.exchange_code.return_value = {
            "access_token": CANARIES["api_key"],
            "refresh_token": CANARIES["api_key"],
            "id_token": CANARIES["api_key"],
            "expires_in": 300,
        }
        gateway.verify_id_token.return_value = {"sub": "canary-sub", "email": CANARIES["email"]}
        pending = {
            "base_url": base,
            "redirect_uri": "http://127.0.0.1/callback",
            "issuer": f"https://{CANARIES['exception']}.example",
            "scope": "quiltor.backup",
            "verifier": "v",
            "nonce": "n",
        }
        with (
            patch.object(runtime, "consume_pending", return_value=pending),
            patch.object(runtime, "_gateway", return_value=gateway),
            patch.object(runtime, "_probe", return_value=("", "", None)),
        ):
            runtime.complete("code", "state", "http://127.0.0.1/callback")

    def scenario_backup_remote(self):
        # The gateway's own line when a call to the endpoint fails, with the author's text,
        # a world-named path and the token in the exception (T-123). It runs on the
        # server's logger; the capability check is stubbed, the request never leaves.
        text, path = CANARIES["exception"], CANARIES["file_path"]
        capabilities = MagicMock()
        capabilities.is_available.return_value = True
        gateway = backup_adapters.HttpRemoteBackupGateway(
            f"https://{path}.example",
            capabilities,
            structured_logger=self.application.observability.logger,
        )
        failure = BackupServerAnswer(f"{text} {path} {CANARIES['api_key']}")
        with patch.object(backup_adapters.remote, "worlds", side_effect=failure):
            # What the server does wrong leaves the gateway as a gateway failure (T-537).
            with self.assertRaises(BackupGatewayError):
                gateway.worlds(f"https://{path}.example", MagicMock())

    def scenario_assistant_claim(self):
        # The job queue fails under a worker (T-61): the line names the worker and the
        # exception's type, never its text, which can carry a path or a world's name.
        from quiltor.modules.assistant import jobs as assistant_jobs

        runner = assistant_jobs.AssistantJobRunner(
            MagicMock(),
            store_factory=MagicMock(),
            interaction_logger=MagicMock(),
            world_access=MagicMock(),
            structured_logger=self.application.observability.logger,
            metrics=MagicMock(),
        )
        failure = sqlite3.OperationalError(f"{CANARIES['exception']} {CANARIES['file_path']}.db")

        def claim():
            raise failure

        with patch.object(assistant_jobs, "CLAIM_RETRY_SECONDS", 0):
            self.assertIsNone(runner._claim(claim, "client"))

    def scenario_assistant_usage_fold(self):
        # Folding old usage rows fails at a start (T-584): the line names the exception's type,
        # never its text, which can carry the ledger's path.
        from quiltor.modules.assistant import jobs as assistant_jobs

        runner = assistant_jobs.AssistantJobRunner(
            MagicMock(),
            store_factory=MagicMock(),
            interaction_logger=MagicMock(),
            world_access=MagicMock(),
            structured_logger=self.application.observability.logger,
            metrics=MagicMock(),
        )
        meter = MagicMock()
        meter.fold_due.side_effect = sqlite3.OperationalError(
            f"{CANARIES['exception']} {CANARIES['file_path']}.sqlite3"
        )
        runner._fold(meter)

    def scenario_assistant_usage_ledger(self):
        # A ledger that is no database (T-584): the line names its path and the reason, never
        # what stands in the file.
        from quiltor.bootstrap.web import build_usage_meter

        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        ledger_path(Path(folder.name)).write_text(f"{CANARIES['prose']} " * 100, encoding="utf-8")
        build_usage_meter(Path(folder.name), MagicMock(), self.application.observability)

    def scenario_assistant_world_jobs_kept(self):
        # The queue fails while a world goes for good (T-705): the line names the world's id and
        # the exception's type, never its text.
        from quiltor.modules.assistant import jobs as assistant_jobs

        failure = sqlite3.OperationalError(f"{CANARIES['exception']} {CANARIES['file_path']}.db")
        runner = assistant_jobs.AssistantJobRunner(
            MagicMock(),
            store_factory=MagicMock(side_effect=failure),
            interaction_logger=MagicMock(),
            world_access=MagicMock(),
            structured_logger=self.application.observability.logger,
            metrics=MagicMock(),
        )
        runner.forget_world("someone", "a" * 32)
        # The daily prune meets the same queue: the line names the file and the type only.
        runner._next_prune = 0
        runner._prune_when_due()

    def scenario_assistant_prune(self):
        # The daily prune fails (T-705): the line names which file and the exception's type,
        # never its text.
        from quiltor.modules.assistant import jobs as assistant_jobs

        failure = sqlite3.OperationalError(f"{CANARIES['exception']} {CANARIES['file_path']}.db")
        store = MagicMock()
        store.prune.side_effect = failure
        runner = assistant_jobs.AssistantJobRunner(
            MagicMock(),
            store_factory=lambda: store,
            interaction_logger=MagicMock(),
            world_access=MagicMock(),
            structured_logger=self.application.observability.logger,
            metrics=MagicMock(),
        )
        runner._next_prune = 0
        runner._prune_when_due()

    def scenario_assistant_client_job_not_started(self):
        # The system has no thread left for a claimed client job (F-414-7): the line names the
        # exception's type, never its text.
        from quiltor.modules.assistant import jobs as assistant_jobs

        runner = assistant_jobs.AssistantJobRunner(
            MagicMock(),
            store_factory=MagicMock(),
            interaction_logger=MagicMock(),
            world_access=MagicMock(),
            structured_logger=self.application.observability.logger,
            metrics=MagicMock(),
        )
        self.assertTrue(runner._client_slots.acquire(timeout=0))
        failure = RuntimeError(f"{CANARIES['exception']} {CANARIES['file_path']}")
        with patch.object(runner, "_fail"), patch.object(assistant_jobs, "CLAIM_RETRY_SECONDS", 0):
            runner._not_started({"id": "a" * 32}, failure)

    def scenario_pdf(self):
        # A failed PDF render whose stderr quotes the render URL with its token and the
        # author's text, and the start-up warning of QUILTOR_PDF_SANDBOX=off. Only the
        # category and the exit code reach the log.
        from quiltor.infrastructure import pdf as pdf_package
        from quiltor.infrastructure.pdf import node_chromium

        stderr = (
            f"No usable sandbox! {CANARIES['exception']} {CANARIES['file_path']} "
            f"http://127.0.0.1/?renderToken={CANARIES['query_render']}"
        )

        def failing_run(argv, **kwargs):
            return subprocess.CompletedProcess(argv, 1, stdout="", stderr=stderr)

        renderer = node_chromium.renderer(Path("render.mjs"), Path("."))

        def render(url, timeout=90):
            with patch.object(node_chromium.subprocess, "run", failing_run):
                return renderer(url, timeout)

        original = self.application.render_pdf
        object.__setattr__(self.application, "render_pdf", render)
        try:
            self.request("POST", "/api/book.pdf", {"worldId": self.world_id})
        finally:
            object.__setattr__(self.application, "render_pdf", original)
        with patch.dict(os.environ, {"QUILTOR_PDF_SANDBOX": "off"}):
            pdf_package.warn_if_sandbox_disabled(self.application.observability.logger)

    def scenario_map_images(self) -> None:
        """A sweep that removes an image but cannot save the sync state, then one that fails,
        both with the author's text in the error (T-631)."""
        app = self.application
        status, _, raw = self.request(
            "POST", "/api/worlds/create", {"title": CANARIES["world_name"], "backupUrl": ""}
        )
        self.assertEqual(status, 200)
        world_id = json.loads(raw)["world"]["id"]
        location = app.application.worlds.paths_for(world_id).documents
        database = location.database
        app.application.place_maps.store(MAP_IMAGE.read_bytes(), database)
        long_ago = (datetime.now() - timedelta(days=40)).isoformat()
        with connection(database) as opened:
            opened.execute("UPDATE place_map_images SET created_at=?", (long_ago,))
            opened.execute(
                "INSERT OR REPLACE INTO meta(key,value) VALUES('map_images_watched_since',?)",
                (long_ago,),
            )
        sweeps = app.map_image_sweeps
        assert sweeps is not None
        failure = OSError(errno.EACCES, CANARIES["exception"], CANARIES["file_path"])
        sync = app.application.synchronization
        context = app.application.backups.context(
            world_id, "", location, title=CANARIES["world_name"]
        )
        in_step: SavedSync = {"baseFingerprint": sync.fingerprint(context)}
        sync._state.save(world_id, "https://backup.example.test", "account", in_step)
        context.root.mkdir(parents=True, exist_ok=True)
        note = context.root / map_image_keepers.NOTE_NAME
        note.write_text(CANARIES["exception"], encoding="utf-8")
        with patch.object(type(sync._state), "save", side_effect=failure):
            self.assertEqual(self.request("POST", "/api/worlds/open", {"id": world_id})[0], 200)
            sweeps.running[world_id].join(30)
        with patch.object(type(sweeps.sweep), "candidates", side_effect=failure):
            self.assertEqual(self.request("POST", "/api/worlds/open", {"id": world_id})[0], 200)

    def scenario_damaged_copy(self):
        # A copy that is damaged and one that cannot be checked, each with the author's text
        # and a world-named path in the error: the lines carry the reason and the codes only.
        text, path = CANARIES["exception"], CANARIES["file_path"]
        broken = sqlite3.DatabaseError(f"{text} {path}")
        broken.sqlite_errorcode = sqlite3.SQLITE_CORRUPT
        broken.sqlite_errorname = "SQLITE_CORRUPT"
        checks = [
            CopyCheck("damaged", "quick_check", broken),
            CopyCheck("unknown", "open", OSError(errno.EACCES, text, path)),
        ]
        for check in checks:
            with (
                patch.object(restore_module, "_due", return_value=True),
                patch.object(restore_module, "check_copy", return_value=check),
            ):
                self.request("PUT", self.manuscript_path(), self.envelope())

    def scenario_backup_rotation(self):
        # An old backup that cannot be removed: the line names the world, never the file.
        unlink = Path.unlink

        def refuse(path, missing_ok=False):
            if path.name == CANARIES["file_path"]:
                raise PermissionError(errno.EACCES, CANARIES["exception"], str(path))
            unlink(path, missing_ok=missing_ok)

        with (
            patch.object(restore_module, "_due", return_value=True),
            patch.object(
                restore_module, "expired_backups", return_value=[Path(CANARIES["file_path"])]
            ),
            patch.object(Path, "unlink", refuse),
        ):
            self.request("PUT", self.manuscript_path(), self.envelope())

    def scenario_periodic_versions(self):
        # An automatic version that fails before its save, and one that meets a synchronization
        # state it cannot read: the lines carry the error's type and the state's file name only.
        worker = self.application.periodic_versions
        assert worker is not None
        text, path = CANARIES["exception"], CANARIES["file_path"]
        broken = worker.sync_states.root / "broken.json"
        broken.parent.mkdir(parents=True, exist_ok=True)
        broken.write_text(text, encoding="utf-8")
        self.addCleanup(broken.unlink, missing_ok=True)
        with patch.object(periodic_module, "due", return_value=True):
            with patch.object(
                periodic_module, "stage", side_effect=OSError(errno.EACCES, text, path)
            ):
                self.request("PUT", self.manuscript_path(), self.envelope())
            self.request("PUT", self.manuscript_path(), self.envelope())
            self.assertTrue(worker.wait_idle())
        broken.unlink()

    def scenario_assistant_result_discarded(self):
        # An orderly end puts the running job back, so the result the model then returns is
        # dropped (T-453): the line names the job's id and nothing of the job's content.
        import threading
        import time

        from quiltor.infrastructure.persistence.assistant_jobs import AssistantJobStore
        from quiltor.modules.assistant import jobs as assistant_jobs

        class Hanging:
            def __init__(self):
                self.go, self.started = threading.Event(), threading.Event()

            def reload(self):
                pass

            def complete(self, *_args, **_kwargs):
                self.started.set()
                self.go.wait(20)
                return {
                    "message": CANARIES["prose"],
                    "citations": [],
                    "sources": [],
                    "proposals": [],
                }

        class Present:
            def exists(self, owner_sub, world_id):
                return True

            def revisions(self, owner_sub, world_id):
                return {}

            def revision(self, owner_sub, world_id):
                return 0

        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        path = Path(temp.name) / "jobs.sqlite3"
        model = Hanging()
        runner = assistant_jobs.AssistantJobRunner(
            model,
            store_factory=lambda: AssistantJobStore(path),
            interaction_logger=MagicMock(),
            world_access=Present(),
            structured_logger=self.application.observability.logger,
            metrics=MagicMock(),
        )
        runner.runner = "a" * 32
        runner.start()
        runner.store.submit(
            owner_sub=CANARIES["name"],
            world_id=CANARIES["world_name"],
            idempotency_key=CANARIES["body_key"],
            intent={"question": CANARIES["prose"]},
            execution={},
        )
        self.assertTrue(model.started.wait(10))
        runner.close(timeout=0.3)
        model.go.set()
        deadline = time.monotonic() + 20
        while "assistant.result_discarded" not in self.events() and time.monotonic() < deadline:
            time.sleep(0.05)

    SCENARIOS = (
        "scenario_content",
        "scenario_rejected_saves",
        "scenario_query_and_headers",
        "scenario_sessions",
        "scenario_login_without_roles",
        "scenario_login_unavailable",
        "scenario_worlds",
        "scenario_unhandled",
        "scenario_storage",
        "scenario_operator_only",
        "scenario_backup",
        "scenario_backup_remote",
        "scenario_assistant_claim",
        "scenario_assistant_world_jobs_kept",
        "scenario_assistant_prune",
        "scenario_assistant_client_job_not_started",
        "scenario_assistant_result_discarded",
        "scenario_backup_label",
        "scenario_backup_file_left_out",
        "scenario_login_store",
        "scenario_login_held",
        "scenario_pdf",
        "scenario_damaged_copy",
        "scenario_backup_rotation",
        "scenario_periodic_versions",
        "scenario_start_lock",
        "scenario_staging_sweep",
        "scenario_map_images",
        "scenario_process_locks",
        "scenario_claude_engine",
        "scenario_assistant_limits",
        "scenario_assistant_usage_fold",
        "scenario_assistant_usage_ledger",
    )


class ServerLogPrivacyTests(_PrivacyServer):
    def test_content_and_world_names_stay_out_of_the_log(self):
        self.scenario_content()
        self.assert_clean()

    def test_refused_saves_name_no_key_body_or_header_value(self):
        self.scenario_rejected_saves()
        self.assertTrue({"document.save_rejected", "document.save_conflict"} <= self.events())
        self.assert_clean()

    def test_queries_cookies_tokens_and_foreign_ids_stay_out_of_the_log(self):
        self.scenario_query_and_headers()
        self.assert_clean()

    def test_a_session_contributes_its_sub_and_nothing_else(self):
        self.scenario_sessions()
        self.assert_clean()

    def test_a_login_without_roles_logs_its_sub_but_no_email_name_or_token(self):
        self.scenario_login_without_roles()
        self.assert_clean()

    def test_an_unresolved_world_is_named_only_where_it_failed(self):
        self.scenario_worlds()
        self.assertIn("world.resolve_failed", self.events())
        self.assert_clean()

    def test_an_unhandled_failure_logs_frames_but_not_its_text(self):
        self.scenario_unhandled()
        self.assertIn("http.unhandled", self.events())
        self.assert_clean()

    def test_an_old_backup_that_stays_is_logged_without_its_name(self):
        self.scenario_backup_rotation()
        self.assertIn("backup.rotation_failed", self.events())
        self.assert_clean()

    def test_the_sweep_of_map_images_logs_numbers_and_types_only(self):
        self.scenario_map_images()
        self.assertLessEqual(
            {
                "storage.map_images_removed",
                "storage.map_images_kept",
                "storage.map_image_note_failed",
                "sync.baseline_not_saved",
            },
            self.events(),
        )
        self.assert_clean()

    def test_a_world_held_by_another_process_is_logged_without_a_traceback(self):
        self.scenario_process_locks()
        events = self.events()
        self.assertIn("world.command_held", events)
        self.assertIn("process_lock.unavailable", events)
        self.assertNotIn("http.unhandled", events)
        self.assert_clean()

    def test_a_storage_failure_logs_codes_but_no_path_or_text(self):
        self.scenario_storage()
        self.assertIn("storage.failed", self.events())
        self.assert_clean()

    # Found by this suite (D-T-71-P6): sqlite puts paths and quoted values into its
    # message, so http.unhandled speaks only the error name.
    def test_a_sqlite_failure_logs_its_code_but_not_its_text(self):
        self.scenario_sqlite_text()
        self.assert_clean()
        unhandled = [line for line in self.parsed() if line["event"] == "http.unhandled"]
        # Once on stderr, once in the file.
        self.assertEqual([line["message"] for line in unhandled], ["SQLITE_CORRUPT"] * 2)
        for line in unhandled:
            self.assertTrue(line["traceback"].endswith("DatabaseError: SQLITE_CORRUPT"))

    def test_backup_failures_log_the_error_type_and_nothing_else(self):
        self.scenario_backup()
        lines = [line for line in self.parsed() if line["event"] in BACKUP_FAILURES]
        self.assertEqual({line["event"] for line in lines}, set(BACKUP_FAILURES))
        for line in lines:
            allowed = {"request_id", "error_type"}
            if line["event"] == "backup.local_restore_failed":
                # Its cause by number only (F-538-13): an int, never text.
                allowed |= {"errno", "sqlite_code"}
                for number in ("errno", "sqlite_code"):
                    if number in line:
                        self.assertIs(type(line[number]), int, line)
            self.assertLessEqual(
                set(line) - {"event", "level", "timestamp"}, allowed, line["event"]
            )
        self.assert_clean()

    def test_an_unreachable_login_provider_logs_the_error_type_only(self):
        self.scenario_login_unavailable()
        self.assert_clean()

    def test_a_backup_failure_drops_a_field_it_does_not_list(self):
        # The guard itself: a future caller that hands over more than the type gets it
        # filtered, because the name is registered (T-122).
        logger = self.application.observability.logger
        for name in sorted(BACKUP_FAILURES):
            logger.event("warning", name, error_type="OSError", path=CANARIES["file_path"])
        self.assert_clean()

    def test_a_failed_backup_request_logs_its_operation_and_error_type_only(self):
        self.scenario_backup_remote()
        lines = [line for line in self.parsed() if line["event"] == "backup.remote_request_failed"]
        self.assertTrue(lines)
        for line in lines:
            self.assertEqual(line["operation"], "worlds")
            self.assertEqual(line["error_type"], "BackupServerAnswer")
            self.assertLessEqual(
                set(line) - {"event", "level", "timestamp"},
                {"request_id", "operation", "error_type"},
            )
        self.assert_clean()

    def test_a_kept_version_without_its_label_still_succeeds_and_logs_the_type(self):
        self.scenario_backup_label()
        lines = [line for line in self.parsed() if line["event"] == "backup.label_failed"]
        self.assertTrue(lines)
        for line in lines:
            self.assertEqual(line["error_type"], "OSError")
            self.assertEqual(line["level"], "warning")
            self.assertLessEqual(
                set(line) - {"event", "level", "timestamp"}, {"request_id", "error_type"}
            )
        self.assert_clean()

    def test_a_login_store_put_aside_logs_the_event_and_nothing_about_it(self):
        self.scenario_login_store()
        lines = [line for line in self.parsed() if line["event"] == "backup.login_store_set_aside"]
        self.assertTrue(lines)
        for line in lines:
            self.assertEqual(line["level"], "warning")
            self.assertLessEqual(set(line) - {"event", "level", "timestamp"}, {"request_id"})
        self.assert_clean()

    def test_a_held_backup_login_logs_the_events_and_nothing_about_it(self):
        self.scenario_login_held()
        lines = [
            line
            for line in self.parsed()
            if line["event"] in {"backup.login_busy", "backup.login_not_stored_yet"}
        ]
        self.assertEqual(
            {line["event"] for line in lines},
            {"backup.login_busy", "backup.login_not_stored_yet"},
        )
        for line in lines:
            self.assertEqual(line["level"], "warning")
            self.assertLessEqual(set(line) - {"event", "level", "timestamp"}, {"request_id"})
        self.assert_clean()

    def test_a_failed_automatic_version_logs_the_type_and_a_file_name_only(self):
        self.scenario_periodic_versions()
        lines = {line["event"]: line for line in self.parsed()}
        self.assertEqual(lines["history.periodic_failed"]["error_type"], "PermissionError")
        self.assertEqual(lines["history.periodic_failed"]["world_id"], self.world_id)
        self.assertEqual(lines["history.sync_state_unreadable"]["file"], "broken.json")
        self.assert_clean()

    def test_a_failed_backup_request_drops_a_field_it_does_not_list(self):
        # The guard itself: a future caller that hands over the endpoint gets it filtered.
        self.application.observability.logger.event(
            "warning",
            "backup.remote_request_failed",
            operation="worlds",
            error_type="OSError",
            endpoint=f"https://{CANARIES['file_path']}.example",
        )
        self.assert_clean()

    def test_every_event_is_written_and_none_carries_a_canary(self):
        for name in self.SCENARIOS:
            with self.subTest(name):
                getattr(self, name)()
        self.assertEqual(REQUIRED_EVENTS - self.events(), set())
        self.assertIn("logging.configured", self.log_file.read_text(encoding="utf-8"))
        for line in self.parsed():
            allowed = log_schema.EVENTS.get(line["event"])
            if allowed is not None:
                self.assertLessEqual(
                    set(line) - {"event", "level", "timestamp"}, allowed, line["event"]
                )
        self.assert_clean()
