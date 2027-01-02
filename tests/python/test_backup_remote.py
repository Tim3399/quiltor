"""The upload protocol, exercised end to end: src/quiltor/infrastructure/backup/remote.py talking to
the reference endpoint in services/backup-server/ over a real socket.

Testing the two against each other is the point. Either alone could drift into a
private interpretation of the protocol and still pass; together they pin the thing
a self-hoster actually has to reimplement.
"""

import errno
import hashlib
import http.server
import io
import json
import os
import socket
import sqlite3
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from email.message import Message
from pathlib import Path
from typing import ClassVar
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.application.backups import BackupAuthorization, BackupGatewayError
from quiltor.application.backups.errors import BackupServerFailed
from quiltor.application.synchronization import SyncGatewayFailure
from quiltor.infrastructure.backup import SnapshotStore, remote
from quiltor.infrastructure.backup.adapters import HttpRemoteBackupGateway
from tests.python.fake_issuer import FakeIssuer
from tests.python.module_loader import load_module_from_path
from tests.python.narrowing import described_files
from tests.python.request_timeout import REQUEST_TIMEOUT

REFERENCE_SERVER = Path(__file__).resolve().parents[2] / "services" / "backup-server" / "server.py"

TOKEN = "test-token"
# The account is the token's subject now, not a name the client picks. Keeping
# the old value as the sub means these tests still assert about the same
# directory -- what changed is who decides it.
ACCOUNT = "tester"
SCOPE = "quiltor.backup"


def _load_reference_server(root: Path, issuer_url: str):
    """Imported by path: services/backup-server is deliberately independent, since
    product modules may not depend on the deployed service implementation."""
    os.environ["QUILTOR_BACKUP_ROOT"] = str(root)
    module = load_module_from_path("quiltor_backup_reference", REFERENCE_SERVER)
    # Reassigned after import, the same way ROOT always was: the module reads its
    # configuration once, so a test points it somewhere instead of arranging the
    # environment before the import.
    module.ROOT = root
    module.ISSUER = issuer_url
    module.CLIENT_ID = "quiltor-backup"
    module.CLIENT_SECRET = "shhh"
    module.REQUIRED_SCOPE = SCOPE
    module.PUBLIC_URL = "https://backup.example.test"
    module.ALLOW_INSECURE_LOOPBACK = True
    module.TRUSTED_ENDPOINT_ORIGINS = ()
    module._discovery.clear()
    module._tokens.clear()
    return module


class BackupProtocolTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        # As in production: SQLitePaths.from_data_directory calls .resolve() before the
        # data directory reaches anywhere -- a resolved path has, by definition, no linked
        # component left. Without .resolve() the test hands the backup contract something
        # the application never hands it, and trips on macOS over /var/folders, where /var
        # is a symlink to /private/var.
        self.root = Path(self.temp.name).resolve()
        self.served = self.root / "served"
        self.issuer = FakeIssuer().start()
        self.issuer.issue(TOKEN, sub=ACCOUNT)
        self.reference = _load_reference_server(self.served, self.issuer.url)

        self.httpd = self.reference.Server(("127.0.0.1", 0), self.reference.Handler)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(
            target=self.httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
        )
        self.thread.start()
        self.endpoint = f"http://127.0.0.1:{self.port}"

        self.store = SnapshotStore(
            self.root / "history",
            HttpRemoteBackupGateway(self.endpoint, self._allowed_capabilities()),
        )

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)
        self.issuer.stop()
        self.temp.cleanup()

    def _world(self, world_id="world-a", endpoint=None):
        database = self.root / f"{world_id}.sqlite3"
        manuscripts = self.root / "manuscripts" / world_id
        profiles = self.root / "profiles" / world_id
        manuscripts.mkdir(parents=True)
        profiles.mkdir(parents=True)
        sqlite3.connect(database).close()
        return self.store.context(
            world_id,
            self.endpoint if endpoint is None else endpoint,
            database,
            manuscripts,
            profiles,
        )

    def _stored(self, world="world-a", kind="blobs"):
        directory = self.served / ACCOUNT / world / kind
        return sorted(p.name for p in directory.iterdir()) if directory.exists() else []

    @staticmethod
    def _authorization(ctx, token: str = TOKEN) -> BackupAuthorization:
        return BackupAuthorization(ctx.endpoint_url, token)

    @staticmethod
    def _allowed_capabilities():
        capabilities = MagicMock()
        capabilities.is_available.return_value = True
        return capabilities

    def test_commit_with_push_uploads_blobs_and_the_manifest(self):
        ctx = self._world()
        (ctx.manuscripts / "01 - Kapitel.md").write_text("# Kapitel\n\nText.\n", encoding="utf-8")
        result = self.store.commit(
            ctx, "Erster Stand", push=True, authorization=self._authorization(ctx)
        )

        self.assertTrue(result["ok"], result.get("grund"))
        self.assertIn("Snapshot uploaded to the backup endpoint.", result["log"])

        entry = self.store.entries(ctx)[-1]
        self.assertIsNotNone(result["status"]["lastSuccessfulTransfer"])
        self.assertEqual(result["status"]["transferredSnapshotId"], entry["id"])
        self.assertEqual(
            set(self._stored()),
            {record["sha256"] for record in described_files(entry).values()},
        )
        self.assertEqual(self._stored(kind="snapshots"), [f"{entry['id']}.json"])

    def _pushed(self) -> tuple:
        ctx = self._world()
        (ctx.manuscripts / "01 - Kapitel.md").write_text("Text.\n", encoding="utf-8")
        self.store.commit(ctx, "Stand", push=True, authorization=self._authorization(ctx))
        return ctx, self.store.entries(ctx)[-1]["id"]

    def test_the_label_of_a_pushed_version_is_kept_and_written_once(self):
        ctx, snapshot_id = self._pushed()
        authorization = self._authorization(ctx)
        # "Stand" says itself that a person typed it, so the push sent nothing (D-814).
        self.assertEqual([], self._stored(kind="labels"))
        remote.put_label(ctx, snapshot_id, "manual", authorization)
        remote.put_label(ctx, snapshot_id, "automatic", authorization)
        self.assertEqual("manual", remote.label(ctx, snapshot_id, authorization))
        self.assertEqual([f"{snapshot_id}.json"], self._stored(kind="labels"))
        self.assertEqual([f"{snapshot_id}.json"], self._stored(kind="snapshots"))

    def test_a_pushed_name_that_reads_generated_takes_its_label_along(self):
        ctx = self._world()
        (ctx.manuscripts / "01 - Kapitel.md").write_text("Text.\n", encoding="utf-8")
        authorization = self._authorization(ctx)
        self.store.commit(ctx, "Cloud sync", push=True, authorization=authorization)
        snapshot_id = self.store.entries(ctx)[-1]["id"]
        self.assertEqual("manual", remote.label(ctx, snapshot_id, authorization))

    def test_a_label_needs_its_snapshot_and_a_plain_word(self):
        ctx, snapshot_id = self._pushed()
        authorization = self._authorization(ctx)
        for name, kind, code in (
            ("0" * 64, "manual", "sync.label_unknown_version"),
            (snapshot_id, "Not A Word", "sync.label_refused"),
            (snapshot_id, "", "sync.label_refused"),
        ):
            with self.subTest(name=name[:4], kind=kind):
                with self.assertRaises(SyncGatewayFailure) as refused:
                    remote.put_label(ctx, name, kind, authorization)
                self.assertEqual(code, refused.exception.code)
        self.assertEqual("", remote.label(ctx, "0" * 64, authorization))
        self.assertEqual([], self._stored(kind="labels"))

    def _raw_label(self, ctx, method, name, body=None):
        request = urllib.request.Request(
            f"{ctx.endpoint_url}/v1/worlds/{ctx.root.name}/labels{name}",
            data=body,
            method=method,
            headers={"Authorization": f"Bearer {self._authorization(ctx).bearer_token}"},
        )
        try:
            with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT) as answer:
                return answer.status
        except urllib.error.HTTPError as refused:
            refused.close()
            return refused.code

    def test_a_label_of_another_shape_is_refused(self):
        ctx, snapshot_id = self._pushed()
        kept = self._stored(kind="labels")
        for reason, body in (
            ("another id", {"id": "0" * 64, "kind": "manual"}),
            ("a further field", {"id": snapshot_id, "kind": "manual", "note": "x"}),
            ("over 1 KiB", {"id": snapshot_id, "kind": "manual"}),
        ):
            with self.subTest(reason=reason):
                padding = b" " * 1100 if reason == "over 1 KiB" else b""
                raw = json.dumps(body).encode() + padding
                status = self._raw_label(ctx, "PUT", f"/{snapshot_id}", raw)
                self.assertIn(status, (400, 413))
        self.assertEqual(kept, self._stored(kind="labels"))
        self.assertEqual(404, self._raw_label(ctx, "GET", ""))

    def test_a_damaged_stored_label_is_answered_not_crashed_on(self):
        ctx, snapshot_id = self._pushed()
        authorization = self._authorization(ctx)
        remote.put_label(ctx, snapshot_id, "manual", authorization)
        stored = self.served / ACCOUNT / ctx.root.name / "labels" / f"{snapshot_id}.json"
        stored.write_text("[]", encoding="utf-8")
        body = json.dumps({"id": snapshot_id, "kind": "manual"}).encode()
        self.assertEqual(500, self._raw_label(ctx, "PUT", f"/{snapshot_id}", body))
        self.assertEqual(500, self._raw_label(ctx, "GET", f"/{snapshot_id}"))
        stored.write_text('{"id', encoding="utf-8")
        self.assertEqual(500, self._raw_label(ctx, "PUT", f"/{snapshot_id}", body))
        self.assertEqual(500, self._raw_label(ctx, "GET", f"/{snapshot_id}"))

    def test_an_answer_about_another_version_is_not_taken(self):
        ctx, snapshot_id = self._pushed()
        other = json.dumps({"id": "0" * 64, "kind": "manual"}).encode()
        with (
            patch.object(remote, "_request", return_value=other),
            self.assertRaises(RuntimeError),
        ):
            remote.label(ctx, snapshot_id, self._authorization(ctx))

    def test_an_endpoint_from_before_labels_takes_the_version_all_the_same(self):
        route = self.reference.Handler._route

        def without_labels(handler):
            found = route(handler)
            return None if found and found[1] == "labels" else found

        with patch.object(self.reference.Handler, "_route", without_labels):
            # A name that reads generated, typed by a person: the push sends its label.
            ctx = self._world()
            (ctx.manuscripts / "01 - Kapitel.md").write_text("Text.\n", encoding="utf-8")
            authorization = self._authorization(ctx)
            self.store.commit(ctx, "Cloud sync", push=True, authorization=authorization)
            snapshot_id = self.store.entries(ctx)[-1]["id"]
            self.assertEqual("", remote.label(ctx, snapshot_id, authorization))
            gateway = HttpRemoteBackupGateway(self.endpoint, self._allowed_capabilities())
            with self.assertRaises(BackupServerFailed) as refused:
                gateway.put_label(ctx, snapshot_id, "manual", authorization)
            self.assertEqual(404, refused.exception.status)
            self.assertEqual(
                [snapshot_id], [e["id"] for e in remote.snapshots(ctx, self._authorization(ctx))]
            )
        self.assertEqual([], self._stored(kind="labels"))
        self.assertEqual(snapshot_id, self.store.status(ctx)["transferredSnapshotId"])

    def test_uploaded_snapshots_are_readable_back(self):
        ctx = self._world()
        chapter = ctx.manuscripts / "01 - Kapitel.md"
        chapter.write_text("Der Sturm.\n", encoding="utf-8")
        self.store.commit(ctx, "Erster Stand", push=True, authorization=self._authorization(ctx))

        manifests = remote.snapshots(ctx, self._authorization(ctx))
        self.assertEqual(len(manifests), 1)
        self.assertEqual(manifests[0]["message"], "Erster Stand")
        digest = described_files(manifests[0])["manuscripts/01 - Kapitel.md"]["sha256"]
        self.assertEqual(
            remote.fetch_blob(ctx, digest, self._authorization(ctx)),
            chapter.read_bytes(),
        )

    def test_unchanged_blobs_are_not_re_uploaded(self):
        """A second backup must not re-send a multi-megabyte database that has not
        changed -- that is the difference between a usable backup over a slow link
        and an unusable one."""
        ctx = self._world()
        (ctx.manuscripts / "01 - Eins.md").write_text("unveraendert\n", encoding="utf-8")
        (ctx.manuscripts / "02 - Zwei.md").write_text("erste fassung\n", encoding="utf-8")
        self.store.commit(ctx, "eins", push=True, authorization=self._authorization(ctx))

        (ctx.manuscripts / "02 - Zwei.md").write_text("zweite fassung\n", encoding="utf-8")
        with patch.object(remote, "_request", wraps=remote._request) as spy:
            self.store.commit(ctx, "zwei", push=True, authorization=self._authorization(ctx))
        uploaded = [
            call.args[2]
            for call in spy.call_args_list
            if call.args[0] == "PUT" and "/blobs/" in call.args[2]
        ]

        unchanged = described_files(self.store.entries(ctx)[0])["manuscripts/01 - Eins.md"][
            "sha256"
        ]
        self.assertFalse(
            [path for path in uploaded if unchanged in path],
            "an unchanged file was uploaded a second time",
        )

    def test_a_wrong_token_is_rejected(self):
        ctx = self._world()
        (ctx.manuscripts / "01 - Kapitel.md").write_text("Text.\n", encoding="utf-8")
        with self.assertRaises(BackupGatewayError) as caught:
            self.store.commit(
                ctx,
                "eins",
                push=True,
                authorization=self._authorization(ctx, "wrong"),
            )
        self.assertEqual(
            caught.exception.params,
            {"operation": "upload", "snapshotCreated": True},
        )
        self.assertEqual(self._stored(), [])

    def test_an_unreachable_endpoint_reports_clearly_and_keeps_local_history(self):
        ctx = self._world(endpoint="http://127.0.0.1:1")
        (ctx.manuscripts / "01 - Kapitel.md").write_text("Text.\n", encoding="utf-8")
        with self.assertRaises(BackupGatewayError) as caught:
            self.store.commit(
                ctx,
                "eins",
                push=True,
                authorization=BackupAuthorization(ctx.endpoint_url, TOKEN),
            )

        self.assertEqual(caught.exception.code, "backup.gateway_failed")
        self.assertEqual(
            len(self.store.history(ctx)), 1, "local history must survive a failed upload"
        )

    def test_a_blocked_connection_never_passes_for_a_refused_file(self):
        # What a firewall does on Linux and macOS: no WinError tells it from a refused file, so
        # no PermissionError may leave these calls (T-518). urllib wraps only the connecting.
        def blocked(*_arguments, **_options):
            raise PermissionError(errno.EPERM, "Operation not permitted")

        own = threading.get_ident()
        read = socket.SocketIO.readinto
        seen = {"headers": 0}

        def read_headers_only(stream, buffer):
            if threading.get_ident() != own:
                return read(stream, buffer)
            # The status line and the headers arrive; the body is what cannot be read.
            if seen["headers"]:
                blocked()
            seen["headers"] = 1
            head = f"HTTP/1.1 {seen['status']} X\r\nContent-Length: 9\r\n\r\n".encode()
            buffer[: len(head)] = head
            return len(head)

        authorization = BackupAuthorization(self.endpoint, TOKEN)
        calls = (
            (
                "bytes",
                lambda: remote._request("GET", self.endpoint, "/x", None, "", 5, authorization),
            ),
            (
                "json",
                lambda: remote._sync_json_request("GET", self.endpoint, "/x", authorization),
            ),
        )
        for name, call in calls:
            with (
                self.subTest(name, phase="connect"),
                patch.object(socket, "create_connection", blocked),
                self.assertRaises(SyncGatewayFailure),
            ):
                call()
            for status in (200, 503):
                seen.update(headers=0, status=status)
                with (
                    self.subTest(name, phase="body", status=status),
                    patch.object(socket.SocketIO, "readinto", read_headers_only),
                    self.assertRaises(SyncGatewayFailure) as caught,
                ):
                    call()
                self.assertIsInstance(caught.exception.__cause__, PermissionError)

    def test_the_server_refuses_content_that_does_not_match_its_digest(self):
        """Content addressing is only a guarantee if the server enforces it."""
        ctx = self._world()
        fake = "0" * 64
        with self.assertRaises(RuntimeError) as caught:
            remote._request(
                "PUT",
                self.endpoint,
                f"/v1/worlds/world-a/blobs/{fake}",
                b"not the content that hashes to zeros",
                "application/octet-stream",
                10,
                self._authorization(ctx),
            )
        self.assertIn("400", str(caught.exception))

    def test_redirects_never_replay_authorization_to_another_origin(self):
        received: list[str] = []

        class Destination(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                received.append(self.headers.get("Authorization", ""))
                self.send_response(200)
                self.end_headers()

            def log_message(self, format, *_args):
                pass

        destination = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Destination)
        destination_thread = threading.Thread(
            target=destination.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
        )
        destination_thread.start()
        destination_url = f"http://127.0.0.1:{destination.server_address[1]}"

        class Redirect(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(302)
                self.send_header("Location", f"{destination_url}/stolen")
                self.end_headers()

            def log_message(self, format, *_args):
                pass

        redirect = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Redirect)
        redirect_thread = threading.Thread(
            target=redirect.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
        )
        redirect_thread.start()
        redirect_url = f"http://127.0.0.1:{redirect.server_address[1]}"
        try:
            with self.assertRaises(RuntimeError):
                remote._request(
                    "GET",
                    redirect_url,
                    "/redirect",
                    None,
                    "",
                    10,
                    BackupAuthorization(redirect_url, "never-forward"),
                )
            self.assertEqual(received, [])
        finally:
            redirect.shutdown()
            redirect.server_close()
            redirect_thread.join(timeout=5)
            destination.shutdown()
            destination.server_close()
            destination_thread.join(timeout=5)

    def test_the_server_refuses_a_manifest_whose_blobs_are_missing(self):
        """Keeps the store consistent: a manifest is a promise its content can be
        retrieved, so it may only land after the blobs it names."""
        ctx = self._world()
        from quiltor.application.backup_manifest import manifest_identifier

        body = {
            "format": 1,
            "encryption": "none",
            "created": "2026-01-01T00:00:00",
            "world": "world-a",
            "title": "Missing",
            "message": "Missing",
            "parent": "",
            "files": {"world.sqlite3": "a" * 64},
        }
        snapshot_id = manifest_identifier(body, 1)
        manifest = json.dumps({**body, "id": snapshot_id}).encode()
        with self.assertRaises(RuntimeError) as caught:
            remote._request(
                "PUT",
                self.endpoint,
                f"/v1/worlds/world-a/snapshots/{snapshot_id}",
                manifest,
                "application/json",
                10,
                self._authorization(ctx),
            )
        self.assertIn("400", str(caught.exception))

    def test_worlds_are_stored_separately_at_the_endpoint(self):
        for world_id, text in (("world-a", "Welt A.\n"), ("world-b", "Welt B.\n")):
            ctx = self._world(world_id)
            (ctx.manuscripts / "01 - Kapitel.md").write_text(text, encoding="utf-8")
            self.store.commit(ctx, world_id, push=True, authorization=self._authorization(ctx))
        self.assertEqual(len(self._stored("world-a", "snapshots")), 1)
        self.assertEqual(len(self._stored("world-b", "snapshots")), 1)

    # ------------------------------------------------------------- identity
    #
    # The endpoint derives the account from the token instead of being told it.
    # These pin that it really does, because the whole ownership story rests on
    # it: a client that could name its own account could name someone else's.

    def _raw(self, method: str, path: str, token: str | None = None, body: bytes | None = None):
        """One request without going through remote.py, so the HTTP details
        (status, WWW-Authenticate) can be asserted directly."""
        request = urllib.request.Request(f"{self.endpoint}{path}", data=body, method=method)
        if token is not None:
            request.add_header("Authorization", f"Bearer {token}")
        if body is not None:
            request.add_header("Content-Type", "application/octet-stream")
        try:
            with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT) as response:
                return response.status, dict(response.headers), response.read()
        except urllib.error.HTTPError as error:
            return error.code, dict(error.headers), error.read()

    def test_a_request_without_a_token_is_refused_and_points_at_the_metadata(self):
        status, headers, _ = self._raw("GET", "/v1/worlds")
        self.assertEqual(status, 401)
        self.assertIn("resource_metadata", headers.get("WWW-Authenticate", ""))
        self.assertIn("/.well-known/oauth-protected-resource", headers["WWW-Authenticate"])

    def test_a_token_without_the_required_scope_is_forbidden_not_unauthorized(self):
        """403, not 401, and the difference is a diagnosis: logging in again
        cannot help, so telling the client to would misdescribe the problem."""
        self.issuer.issue("scopeless", sub="someone-else", scopes="openid profile")
        status, _, body = self._raw("GET", "/v1/worlds", token="scopeless")
        self.assertEqual(status, 403)
        self.assertIn("scope", json.loads(body)["error"])

    def test_the_metadata_document_names_the_issuer_without_a_token(self):
        status, _, body = self._raw("GET", "/.well-known/oauth-protected-resource")
        self.assertEqual(status, 200)
        document = json.loads(body)
        self.assertEqual(document["authorization_servers"], [self.issuer.url])
        self.assertIn(SCOPE, document["scopes_supported"])

    def test_two_subjects_cannot_see_or_overwrite_each_others_worlds(self):
        ctx = self._world()
        (ctx.manuscripts / "01 - Kapitel.md").write_text("Geheim.\n", encoding="utf-8")
        self.store.commit(ctx, "eins", push=True, authorization=self._authorization(ctx))

        self.issuer.issue("other-token", sub="somebody-else")
        status, _, body = self._raw("GET", "/v1/worlds", token="other-token")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["worlds"], [], "another account saw these worlds")

        _, _, manifests = self._raw("GET", "/v1/worlds/world-a/snapshots", token="other-token")
        self.assertEqual(
            json.loads(manifests)["snapshots"], [], "another account read this world's manifests"
        )

        # ...and writing under the same world id lands in the other account's own
        # tree, not in this one.
        payload = b"fremd"
        digest = hashlib.sha256(payload).hexdigest()
        self._raw("PUT", f"/v1/worlds/world-a/blobs/{digest}", token="other-token", body=payload)
        self.assertNotIn(digest, self._stored())

    def test_the_verdict_on_a_token_is_cached_and_expires(self):
        self._raw("GET", "/v1/worlds", token=TOKEN)
        after_first = self.issuer.introspections
        self._raw("GET", "/v1/worlds", token=TOKEN)
        self.assertEqual(
            self.issuer.introspections,
            after_first,
            "the endpoint asked the issuer again inside the cache window",
        )

        self.reference.TOKEN_TTL = 0.0
        self.reference._tokens.clear()
        self._raw("GET", "/v1/worlds", token=TOKEN)
        self._raw("GET", "/v1/worlds", token=TOKEN)
        self.assertGreater(
            self.issuer.introspections,
            after_first + 1,
            "an expired cache entry must be re-checked, or revocation never lands",
        )

    def test_oidc_configuration_rejects_remote_plain_http(self):
        with (
            patch.object(self.reference, "ISSUER", "http://identity.example.test"),
            self.assertRaisesRegex(ValueError, "HTTPS"),
        ):
            self.reference.validate_configuration()

    def test_discovery_must_match_the_configured_issuer_and_trusted_origin(self):
        issuer = "https://identity.example.test/realms/quiltor"
        self.reference.ISSUER = issuer
        self.reference.ALLOW_INSECURE_LOOPBACK = False
        self.reference._discovery.clear()
        with (
            patch.object(
                self.reference,
                "_get_json",
                return_value={
                    "issuer": "https://different.example.test/realms/quiltor",
                    "introspection_endpoint": f"{issuer}/introspect",
                },
            ),
            self.assertRaisesRegex(ValueError, "does not match"),
        ):
            self.reference.discover()

        self.reference._discovery.clear()
        with (
            patch.object(
                self.reference,
                "_get_json",
                return_value={
                    "issuer": issuer,
                    "introspection_endpoint": "https://tokens.example.test/introspect",
                },
            ),
            self.assertRaisesRegex(ValueError, "trusted OIDC origin"),
        ):
            self.reference.discover()


class RefusalBodyTests(unittest.TestCase):
    """What a refusal of the server becomes, by the body it carries."""

    ENDPOINT = "https://backup.example.test"
    HEAD: ClassVar[dict[str, object]] = {"generation": 3, "snapshotId": "a" * 64}

    def failure(self, call, status, body):
        refusal = urllib.error.HTTPError(self.ENDPOINT, status, "no", Message(), io.BytesIO(body))
        opener = MagicMock()
        opener.open.side_effect = refusal
        authorization = BackupAuthorization(endpoint=self.ENDPOINT, bearer_token=TOKEN)
        with (
            patch.object(remote.urllib.request, "build_opener", return_value=opener),
            self.assertRaises((SyncGatewayFailure, remote.BackupServerAnswer)) as caught,
        ):
            call(authorization)
        error = caught.exception
        if isinstance(error, SyncGatewayFailure):
            return error.code, error.status, error.head
        return type(error).__name__

    def test_a_refusal_keeps_its_code_and_head_or_falls_back(self):
        empty = b'{"code":"sync.conflict","pad":""}'
        # Valid JSON, one byte over the limit: only the size rule refuses it.
        too_large = empty[:-2] + b"x" * (remote.MAX_METADATA_BYTES + 1 - len(empty)) + empty[-2:]
        named = json.dumps({"code": "sync.conflict", "head": self.HEAD}).encode()
        nested = json.dumps(
            {"error": {"code": "sync.conflict", "params": {"head": self.HEAD}}}
        ).encode()
        conflict = ("sync.conflict", 409, self.HEAD)
        unavailable = ("sync.unavailable", 409, None)
        for label, status, body, blob, document in (
            ("code", 409, named, conflict, conflict),
            ("nested code", 409, nested, "BackupServerAnswer", conflict),
            ("no JSON", 409, b"<html>", "BackupServerAnswer", unavailable),
            ("a list", 409, b"[]", "BackupServerAnswer", unavailable),
            ("too large", 409, too_large, "BackupServerAnswer", unavailable),
            (
                "no sign-in",
                401,
                b"",
                "BackupServerRefusedSignIn",
                ("auth.unauthenticated", 401, None),
            ),
        ):
            with self.subTest(body=label, request="blob"):
                answer = self.failure(
                    lambda login: remote._request("GET", self.ENDPOINT, "/x", None, "", 5, login),
                    status,
                    body,
                )
                self.assertEqual(answer, blob)
            with self.subTest(body=label, request="document"):
                answer = self.failure(
                    lambda login: remote._sync_json_request("GET", self.ENDPOINT, "/x", login),
                    status,
                    body,
                )
                self.assertEqual(answer, document)


class BlobLimitTests(unittest.TestCase):
    def test_a_file_has_the_time_and_the_size_of_a_blob_not_of_a_list(self):
        endpoint = "https://backup.example.test"
        login = BackupAuthorization(endpoint=endpoint, bearer_token="secret")
        context = MagicMock(endpoint_url=endpoint)
        opener = MagicMock()
        opener.open.return_value.__enter__.return_value = io.BytesIO(b"a database")
        with (
            patch.object(remote, "MAX_LIST_BYTES", 4),
            patch.object(remote.urllib.request, "build_opener", return_value=opener),
        ):
            self.assertEqual(remote.fetch_blob(context, "a" * 64, login), b"a database")
        self.assertEqual(opener.open.call_args.kwargs, {"timeout": remote.TIMEOUT_BLOB})


class ResponseIntegerLimitTests(unittest.TestCase):
    """The largest integer JSON readers hold exactly is the last one a server may answer with."""

    LARGEST = 9_007_199_254_740_991

    def test_an_account_beyond_the_safe_integers_is_refused(self):
        def read_account(**changes):
            answer = {
                "accountId": ACCOUNT,
                "access": "read-write",
                "usedBytes": 0,
                "limitBytes": None,
                "deleteAfter": None,
            }
            with patch.object(remote, "_sync_json_request", return_value=answer | changes):
                return remote.account("https://backup.example.test", MagicMock())

        for key in ("usedBytes", "limitBytes"):
            with self.subTest(key=key):
                self.assertEqual(read_account(**{key: self.LARGEST})[key], self.LARGEST)
                with self.assertRaises(SyncGatewayFailure):
                    read_account(**{key: self.LARGEST + 1})

    def test_an_access_that_is_no_word_is_an_invalid_answer(self):
        answer = {"accountId": ACCOUNT, "usedBytes": 0, "limitBytes": None, "deleteAfter": None}
        for access in ([], {}, ["read-write"], None, "owner"):
            with (
                self.subTest(access=access),
                patch.object(
                    remote, "_sync_json_request", return_value=answer | {"access": access}
                ),
                self.assertRaises(SyncGatewayFailure) as caught,
            ):
                remote.account("https://backup.example.test", MagicMock())
            self.assertEqual(caught.exception.code, "sync.invalid_response")

    def test_a_generation_beyond_the_safe_integers_is_refused(self):
        def read_generation(generation):
            answer = {"generation": generation, "snapshotId": "a" * 64}
            context = MagicMock(endpoint_url="https://backup.example.test")
            with patch.object(remote, "_sync_json_request", return_value=answer):
                return remote.sync_head(context, MagicMock())["generation"]

        self.assertEqual(read_generation(self.LARGEST), self.LARGEST)
        with self.assertRaises(SyncGatewayFailure):
            read_generation(self.LARGEST + 1)


if __name__ == "__main__":
    unittest.main()
