"""Cloud synchronization routes over the real threaded web server."""

from __future__ import annotations

import errno
import http.client
import http.server
import json
import os
import socket
import struct
import tempfile
import threading
import unittest
from pathlib import Path
from typing import ClassVar, cast
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.application.backups import BackupAuthorization
from quiltor.bootstrap import build_identity, build_web_application
from quiltor.hosts.web import server
from quiltor.infrastructure.backup import remote
from quiltor.infrastructure.identity.runtime import StdlibIdentityGateway
from quiltor.infrastructure.platform import system
from quiltor.infrastructure.platform.ports import AppDirectories
from quiltor.modules.identity.service import SESSION_COOKIE, LocalIdentity
from tests.python.request_timeout import REQUEST_TIMEOUT


def _directories(root: Path) -> AppDirectories:
    return AppDirectories(
        data=root,
        config=root / "config",
        cache=root / "cache",
        models=root / "models",
        logs=root / "logs",
        temp=root / "temp",
    )


def _application(root: Path, *, hosted: bool = False):
    identity = (
        build_identity(
            True,
            issuer="https://identity.example.test/realms/quiltor",
            client_id="quiltor-test",
            client_secret="secret",
        )
        if hosted
        else build_identity(False)
    )
    inference = MagicMock(identity="test-inference")
    inference.status.return_value = {
        "available": False,
        "mode": "local",
        "reason": "test",
    }
    return build_web_application(
        identity=identity,
        ensure_assistant_installed=False,
        inference=inference,
        app_directories=_directories(root),
    )


def _configured_status(**extra) -> dict:
    return {
        "ok": True,
        "configured": True,
        "endpoint": "https://cloud.example.test",
        "mode": "manual",
        "state": "synced",
        "localFingerprint": "a" * 64,
        "baseGeneration": 7,
        "remote": {"generation": 7, "snapshotId": "remote-snapshot-7"},
        "lastSyncedAt": "2026-09-19T12:00:00Z",
        "account": {
            "accountId": "account-1",
            "access": "read-write",
            "usedBytes": 128,
            "limitBytes": 1024,
            "deleteAfter": None,
        },
        **extra,
    }


class _LiveSyncServer(unittest.TestCase):
    hosted = False

    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.environment = patch.dict(
            os.environ,
            {
                "QUILTOR_BACKUP_TOKEN": "test-cloud-token",
                "QUILTOR_HOST": "127.0.0.1",
                "QUILTOR_PUBLIC_URL": "https://quiltor.example.test" if self.hosted else "",
            },
        )
        self.environment.start()
        self.application = _application(Path(self.temp.name), hosted=self.hosted)
        self.application.prepare()
        self.httpd = server.Server(("127.0.0.1", 0), server.Handler, self.application)
        self.port = self.httpd.server_address[1]
        self.server_thread = threading.Thread(
            target=self.httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
        )
        self.server_thread.start()

    def tearDown(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.server_thread.join(timeout=5)
        self.assertFalse(self.server_thread.is_alive(), "the test server did not stop")
        cast(StdlibIdentityGateway, self.application.identity.auth).clear()
        self.application.close()
        self.environment.stop()
        self.temp.cleanup()

    def request(
        self,
        method: str,
        path: str,
        *,
        body: object | None = None,
        headers: dict[str, str] | None = None,
        cookies: dict[str, str] | None = None,
    ) -> tuple[int, dict, bytes]:
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=REQUEST_TIMEOUT)
        selected_headers = dict(headers or {})
        if cookies:
            selected_headers["Cookie"] = "; ".join(
                f"{name}={value}" for name, value in cookies.items()
            )
        payload = json.dumps(body).encode("utf-8") if body is not None else None
        if payload is not None:
            selected_headers.setdefault("Content-Type", "application/json")
        connection.request(method, path, body=payload, headers=selected_headers)
        response = connection.getresponse()
        raw = response.read()
        result = response.status, dict(response.getheaders()), raw
        connection.close()
        return result

    def json_request(self, method: str, path: str, **kwargs) -> tuple[int, dict]:
        status, _, raw = self.request(method, path, **kwargs)
        return status, json.loads(raw)

    def create_world(self, *, backup_url: str = "") -> str:
        status, payload = self.json_request(
            "POST",
            "/api/worlds/create",
            body={"title": "Cloud route test", "backupUrl": backup_url},
        )
        self.assertEqual(status, 200, payload)
        return payload["world"]["id"]


class CloudSyncRouteTests(_LiveSyncServer):
    def test_slow_remote_status_does_not_block_an_independent_manuscript_save(self) -> None:
        world_id = self.create_world(backup_url="https://cloud.example.test")
        remote_entered = threading.Event()
        release_remote = threading.Event()
        cloud_done = threading.Event()
        save_done = threading.Event()
        results: dict[str, tuple[int, dict, bytes]] = {}
        failures: list[BaseException] = []

        def slow_account(_endpoint, _authorization):
            remote_entered.set()
            if not release_remote.wait(timeout=REQUEST_TIMEOUT):
                raise TimeoutError("the test never released the remote account request")
            return {
                "accountId": "account-1",
                "access": "read-write",
                "usedBytes": 0,
                "limitBytes": None,
                "deleteAfter": None,
            }

        def request_in_thread(
            name: str,
            done: threading.Event,
            method: str,
            path: str,
            **kwargs,
        ) -> None:
            try:
                results[name] = self.request(method, path, **kwargs)
            except BaseException as exc:
                failures.append(exc)
            finally:
                done.set()

        remote = self.application.application.synchronization._remote
        with (
            patch.object(
                type(self.application),
                "backup_authorization",
                return_value=MagicMock(endpoint="https://cloud.example.test"),
            ),
            patch.object(remote, "account", side_effect=slow_account),
            patch.object(
                remote,
                "sync_head",
                return_value={"generation": 0, "snapshotId": None},
            ),
        ):
            cloud_thread = threading.Thread(
                target=request_in_thread,
                args=("cloud", cloud_done, "GET", f"/api/sync?world={world_id}"),
                daemon=True,
            )
            save_thread = threading.Thread(
                target=request_in_thread,
                args=("save", save_done, "PUT", f"/api/manuscript?world={world_id}"),
                kwargs={
                    "body": {
                        "contract": "quiltor.manuscript",
                        "version": 1,
                        "revision": 0,
                        "payload": {
                            "chapters": [
                                {
                                    "id": "chapter-1",
                                    "title": "Während der Störung",
                                    "body": "Dieser lokale Text muss sofort gespeichert werden.",
                                    "note": "",
                                }
                            ]
                        },
                    },
                    "headers": {"If-Match": '"0"'},
                },
                daemon=True,
            )
            cloud_thread.start()
            try:
                self.assertTrue(
                    remote_entered.wait(timeout=5),
                    "the synchronization request never reached controlled remote I/O",
                )
                self.assertFalse(cloud_done.is_set(), "the controlled remote request did not wait")
                save_thread.start()
                saved_before_remote_release = save_done.wait(timeout=5)
            finally:
                release_remote.set()
                cloud_thread.join(timeout=5)
                if save_thread.ident is not None:
                    save_thread.join(timeout=5)

        self.assertTrue(
            saved_before_remote_release,
            "a cloud outage held the application lock and blocked a local manuscript save",
        )
        self.assertFalse(cloud_thread.is_alive(), "the cloud request thread leaked")
        self.assertFalse(save_thread.is_alive(), "the manuscript request thread leaked")
        self.assertEqual(failures, [])
        self.assertEqual(results["save"][0], 200, results["save"][2])
        self.assertEqual(results["cloud"][0], 200, results["cloud"][2])
        cloud_payload = json.loads(results["cloud"][2])
        self.assertEqual(cloud_payload["account"]["accountId"], "account-1")

        status, manuscript = self.json_request("GET", f"/api/manuscript?world={world_id}")
        self.assertEqual(status, 200, manuscript)
        self.assertEqual(
            manuscript["payload"]["chapters"][0]["body"],
            "Dieser lokale Text muss sofort gespeichert werden.",
        )

    def test_unconfigured_status_has_an_explicit_local_only_shape(self) -> None:
        world_id = self.create_world()

        status, payload = self.json_request("GET", f"/api/sync?world={world_id}")

        self.assertEqual(status, 200, payload)
        self.assertEqual(
            payload,
            {
                "ok": True,
                "configured": False,
                "endpoint": "",
                "mode": "manual",
                "state": "unconfigured",
                "localFingerprint": payload["localFingerprint"],
                "baseGeneration": None,
                "remote": {"generation": 0, "snapshotId": None},
                "lastSyncedAt": None,
            },
        )
        self.assertRegex(payload["localFingerprint"], r"^[a-f0-9]{64}$")
        self.assertNotIn("account", payload)

    def test_sync_post_rejects_missing_world_and_invalid_actions(self) -> None:
        world_id = self.create_world(backup_url="https://cloud.example.test")

        missing_status, missing = self.json_request("POST", "/api/sync", body={"action": "sync"})
        unknown_status, unknown = self.json_request(
            "POST",
            "/api/sync",
            body={"worldId": "0" * 32, "action": "sync"},
        )
        with patch.object(
            type(self.application),
            "backup_authorization",
            return_value=MagicMock(endpoint="https://cloud.example.test"),
        ):
            invalid_status, invalid = self.json_request(
                "POST",
                "/api/sync",
                body={"worldId": world_id, "action": "merge"},
            )

        self.assertEqual(missing_status, 400, missing)
        self.assertEqual(missing["error"]["code"], "request.invalid")
        self.assertEqual(unknown_status, 404, unknown)
        self.assertEqual(invalid_status, 400, invalid)
        self.assertEqual(invalid["error"]["code"], "sync.request_invalid")

    def test_successful_remote_pull_wraps_status_and_preserves_action_warnings(self) -> None:
        world_id = self.create_world(backup_url="https://cloud.example.test")
        backend_result = _configured_status(
            reloadRequired=True,
            localSnapshotId="local-safety-snapshot",
            warnings=["sync.state_not_saved"],
        )
        synchronization = self.application.application.synchronization

        with (
            patch.object(
                type(self.application),
                "backup_authorization",
                return_value=MagicMock(endpoint="https://cloud.example.test"),
            ),
            patch.object(
                synchronization, "synchronize", return_value=backend_result
            ) as synchronize,
        ):
            status, payload = self.json_request(
                "POST",
                "/api/sync",
                body={
                    "worldId": world_id,
                    "action": "use-remote",
                    "expectedGeneration": 7,
                    "expectedLocalFingerprint": "b" * 64,
                },
            )

        self.assertEqual(status, 200, payload)
        expected_status = dict(backend_result)
        for action_field in ("reloadRequired", "localSnapshotId", "warnings"):
            expected_status.pop(action_field)
        self.assertEqual(
            payload,
            {
                "ok": True,
                "status": expected_status,
                "reloadRequired": True,
                "localSnapshotId": "local-safety-snapshot",
                "warnings": ["sync.state_not_saved"],
            },
        )
        args, kwargs = synchronize.call_args
        self.assertEqual(args[0].root.name, world_id)
        self.assertEqual(args[1], cast(LocalIdentity, self.application.identity).master_sub)
        self.assertEqual(args[3], "use-remote")
        self.assertEqual(kwargs["expected_generation"], 7)
        self.assertEqual(kwargs["expected_local_fingerprint"], "b" * 64)

    def test_successful_local_push_wraps_status_without_reload(self) -> None:
        world_id = self.create_world(backup_url="https://cloud.example.test")
        backend_result = _configured_status(
            reloadRequired=False,
            localSnapshotId="local-uploaded-snapshot",
        )
        synchronization = self.application.application.synchronization

        with (
            patch.object(
                type(self.application),
                "backup_authorization",
                return_value=MagicMock(endpoint="https://cloud.example.test"),
            ),
            patch.object(
                synchronization, "synchronize", return_value=backend_result
            ) as synchronize,
        ):
            status, payload = self.json_request(
                "POST",
                "/api/sync",
                body={
                    "worldId": world_id,
                    "action": "keep-local",
                    "expectedGeneration": 7,
                    "expectedLocalFingerprint": "a" * 64,
                },
            )

        self.assertEqual(status, 200, payload)
        expected_status = dict(backend_result)
        expected_status.pop("reloadRequired")
        expected_status.pop("localSnapshotId")
        self.assertEqual(
            payload,
            {
                "ok": True,
                "status": expected_status,
                "reloadRequired": False,
                "localSnapshotId": "local-uploaded-snapshot",
            },
        )
        args, kwargs = synchronize.call_args
        self.assertEqual(args[0].root.name, world_id)
        self.assertEqual(args[1], cast(LocalIdentity, self.application.identity).master_sub)
        self.assertEqual(args[3], "keep-local")
        self.assertEqual(kwargs["expected_generation"], 7)
        self.assertEqual(kwargs["expected_local_fingerprint"], "a" * 64)


class CloudSyncRefusalTests(_LiveSyncServer):
    def test_only_a_missing_authorization_is_answered_as_one(self) -> None:
        world_id = self.create_world(backup_url="https://cloud.example.test")
        refused = PermissionError(errno.EACCES, "Permission denied", "private.sqlite3")
        unauthorized = (403, "sync.authorization_unavailable")
        for method, path, name, body in (
            ("GET", f"/api/sync?world={world_id}", "status", None),
            ("GET", f"/api/sync/preview?world={world_id}", "preview", None),
            ("POST", "/api/sync", "synchronize", {"worldId": world_id, "action": "upload"}),
        ):
            for error, expected in (
                (PermissionError("not authorized"), unauthorized),
                (RuntimeError("not configured safely"), unauthorized),
                (refused, (503, "storage.read_only")),
            ):
                with (
                    self.subTest(name, error=repr(error)),
                    patch.object(
                        type(self.application), "backup_authorization", return_value=MagicMock()
                    ),
                    patch.object(
                        type(self.application.application.synchronization), name, side_effect=error
                    ) as called,
                ):
                    status, answer = self.json_request(method, path, body=body)
                    called.assert_called_once()
                    self.assertEqual((status, answer["error"]["code"]), expected)
                    self.assertNotIn("private", str(answer))


class _BrokenCloud:
    """A cloud that breaks off while answering: at the account, or only after account and head."""

    def __init__(self, how: str, status: int, *, at_account: bool = False) -> None:
        self.how, self.status, self.at_account = how, status, at_account
        self.release = threading.Event()
        self.listener = socket.create_server(("127.0.0.1", 0))
        self.url = f"http://127.0.0.1:{self.listener.getsockname()[1]}"
        threading.Thread(target=self._accept, daemon=True).start()

    def close(self) -> None:
        self.release.set()
        self.listener.close()

    def _accept(self) -> None:
        while True:
            try:
                connection, _ = self.listener.accept()
            except OSError:
                return
            threading.Thread(target=self._answer, args=(connection,), daemon=True).start()

    def _answer(self, connection: socket.socket) -> None:
        with connection:
            path = connection.recv(65536).decode("latin-1").split()[1]
            whole = {
                "/v1/account": {
                    "accountId": "account-1",
                    "access": "read-write",
                    "usedBytes": 0,
                    "limitBytes": None,
                    "deleteAfter": None,
                },
                "sync": {"generation": 1, "snapshotId": "a" * 64},
            }.get(path if path == "/v1/account" else path.rsplit("/", 1)[-1])
            head = "HTTP/1.1 {} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n"
            if whole is not None and not self.at_account:
                body = json.dumps(whole)
                connection.sendall((head.format(200, len(body)) + body).encode())
                return
            if self.how == "cuts off":
                # Chunked, and closed in the middle of a chunk: http.client raises IncompleteRead,
                # which is no OSError (F-518-4).
                chunked = "HTTP/1.1 {} X\r\nContent-Type: application/json\r\n"
                chunked += "Transfer-Encoding: chunked\r\n\r\n64\r\n{{"
                connection.sendall(chunked.format(self.status).encode())
                return
            connection.sendall((head.format(self.status, 100) + "{").encode())
            if self.how == "stalls":
                self.release.wait(REQUEST_TIMEOUT)
                return
            # Closing with no time to linger sends a reset instead of an end.
            linger = struct.pack("hh" if system.os_name() == "windows" else "ii", 1, 0)
            connection.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, linger)


class CloudConnectionTests(_LiveSyncServer):
    """A connection that fails is a gateway failure the author may repeat (F-518-2)."""

    def setUp(self) -> None:
        super().setUp()
        signed_in = patch.object(
            type(self.application),
            "backup_authorization",
            # The signature of WebApplication.backup_authorization, retry_now included (T-523).
            lambda _self, endpoint, _session, *, retry_now=False: BackupAuthorization(
                endpoint, "token"
            ),
        )
        signed_in.start()
        self.addCleanup(signed_in.stop)

    def _failures(self) -> list[str]:
        logger = self.application.observability.logger
        seen: list[str] = []
        original = logger.event

        def event(level: str, name: str, **fields) -> None:
            if name in {"storage.failed", "http.unhandled"}:
                seen.append(name)
            original(level, name, **fields)

        patcher = patch.object(type(logger), "event", staticmethod(event))
        patcher.start()
        self.addCleanup(patcher.stop)
        return seen

    def _every_route(self, endpoint: str) -> None:
        world_id = self.create_world(backup_url=endpoint)
        backups = type(self.application.application.backups)
        with (
            patch.object(remote, "TIMEOUT_METADATA", 0.5),
            patch.object(backups, "default_endpoint", return_value=endpoint),
        ):
            for method, path, body in (
                ("GET", f"/api/sync/preview?world={world_id}", None),
                ("GET", "/api/backup/remote", None),
                ("POST", "/api/backup/restore", {"worldId": world_id}),
            ):
                with self.subTest(path.split("?")[0]):
                    status, answer = self.json_request(method, path, body=body)
                    self.assertEqual((status, answer["error"]["code"]), (502, "sync.unavailable"))
                    self.assertTrue(answer["error"]["retryable"])

    def test_a_cloud_that_stalls_or_resets_while_answering_is_unavailable(self) -> None:
        seen = self._failures()
        for how in ("stalls", "resets", "cuts off"):
            for status in (200, 500):
                with self.subTest(how, status=status):
                    cloud = _BrokenCloud(how, status)
                    self.addCleanup(cloud.close)
                    self._every_route(cloud.url)
        self.assertEqual(seen, [], "no storage failed and nothing went unhandled")

    def test_a_cloud_that_breaks_off_at_the_account_is_unavailable(self) -> None:
        seen = self._failures()
        for how in ("stalls", "resets", "cuts off"):
            for status in (200, 500):
                cloud = _BrokenCloud(how, status, at_account=True)
                self.addCleanup(cloud.close)
                world_id = self.create_world(backup_url=cloud.url)
                with (
                    self.subTest(how, status=status),
                    patch.object(remote, "TIMEOUT_METADATA", 0.5),
                ):
                    code, answer = self.json_request("GET", f"/api/sync?world={world_id}")
                    self.assertEqual((code, answer["error"]["code"]), (502, "sync.unavailable"))
        self.assertEqual(seen, [])

    def test_a_cloud_that_cannot_be_reached_is_unavailable(self) -> None:
        seen = self._failures()
        with socket.create_server(("127.0.0.1", 0)) as closed:
            endpoint = f"http://127.0.0.1:{closed.getsockname()[1]}"
        self._every_route(endpoint)
        self.assertEqual(seen, [])

    def test_a_version_whose_upload_breaks_off_is_kept(self) -> None:
        cloud = _BrokenCloud("resets", 200)
        self.addCleanup(cloud.close)
        world_id = self.create_world(backup_url=cloud.url)
        status, answer = self.json_request(
            "POST", "/api/backup", body={"worldId": world_id, "message": "Stand", "push": True}
        )
        self.assertEqual((status, answer["error"]["code"]), (502, "backup.gateway_failed"))
        self.assertTrue(answer["error"]["params"]["snapshotCreated"])

    def _restore(self, world_id: str) -> tuple[int, dict]:
        return self.json_request("POST", "/api/backup/restore", body={"worldId": world_id})

    def test_a_defect_while_restoring_is_no_gateway_failure(self) -> None:
        # Only what the backup server does wrong is its fault (T-537). A defect in Quiltor
        # goes to the server's own handler, which logs it.
        world_id = self.create_world(backup_url="https://backup.example")
        backups = type(self.application.application.backups)
        for error, status in ((RuntimeError("defect"), 500), (TypeError("defect"), 400)):
            seen = self._failures()
            with (
                self.subTest(type(error).__name__),
                patch.object(backups, "default_endpoint", return_value="https://backup.example"),
                patch.object(backups, "restore_remote", side_effect=error),
            ):
                code, answer = self._restore(world_id)
                self.assertNotEqual(answer["error"]["code"], "backup.gateway_failed")
                # A TypeError still answers 400 request.invalid until T-538 narrows that.
                self.assertEqual(code, status, answer)
                self.assertEqual(seen, ["http.unhandled"])

    def test_a_backup_server_that_answers_wrongly_is_a_gateway_failure(self) -> None:
        # F-537-1: a refusal without a code of its own, an answer that is no JSON, of the wrong
        # shape, too large or cut off are the server's fault, never 500 or 400. A refused
        # sign-in asks for a new one (F-537-4); a sync route keeps its own codes.
        backups = type(self.application.application.backups)
        for mode in _WrongCloud.MODES:
            refused = mode == "http401_plain"
            backup = (
                (403, "backup.authorization_unavailable")
                if refused
                else (502, "backup.gateway_failed")
            )
            sync = (403, "sync.authorization_unavailable") if refused else (502, "sync.unavailable")
            seen = self._failures()
            cloud = _WrongCloud(mode)
            self.addCleanup(cloud.close)
            world_id = self.create_world(backup_url=cloud.url)
            with (
                self.subTest(mode),
                patch.object(remote, "TIMEOUT_METADATA", 2),
                patch.object(remote, "MAX_LIST_BYTES", 64),
                patch.object(backups, "default_endpoint", return_value=cloud.url),
            ):
                for method, path, body, expected in (
                    ("POST", "/api/backup/restore", {"worldId": world_id}, backup),
                    ("GET", "/api/backup/remote", None, backup),
                    ("GET", f"/api/sync/preview?world={world_id}", None, sync),
                ):
                    code, answer = self.json_request(method, path, body=body)
                    self.assertEqual((code, answer["error"]["code"]), expected, (path, answer))
                    self.assertEqual(answer["error"]["retryable"], not refused, path)
                self.assertEqual(seen, [], "nothing went unhandled")

    def test_a_defect_while_asking_the_backup_server_is_logged_as_one(self) -> None:
        # F-537-5: only the server's answers are its fault. A defect of ours while asking it
        # arrives as a defect, once, with its traceback.
        backups = type(self.application.application.backups)
        cloud = _WrongCloud("empty_list")
        self.addCleanup(cloud.close)
        world_id = self.create_world(backup_url=cloud.url)
        for name, error in (
            ("worlds", KeyError("defect")),
            ("snapshots", AttributeError("defect")),
        ):
            seen = self._failures()
            with (
                self.subTest(name),
                patch.object(backups, "default_endpoint", return_value=cloud.url),
                patch.object(remote, name, side_effect=error),
            ):
                path, body = (
                    ("/api/backup/remote", None)
                    if name == "worlds"
                    else ("/api/backup/restore", {"worldId": world_id})
                )
                code, answer = self.json_request("POST" if body else "GET", path, body=body)
                self.assertEqual(
                    (code, answer["error"]["code"]), (500, "application.internal_error"), answer
                )
                self.assertEqual(seen, ["http.unhandled"])

    def test_a_backup_server_without_a_version_is_not_found(self) -> None:
        backups = type(self.application.application.backups)
        cloud = _WrongCloud("empty_list")
        self.addCleanup(cloud.close)
        world_id = self.create_world(backup_url=cloud.url)
        with patch.object(backups, "default_endpoint", return_value=cloud.url):
            code, answer = self._restore(world_id)
        self.assertEqual((code, answer["error"]["code"]), (404, "backup.snapshot_not_found"))

    def test_local_storage_while_restoring_is_no_gateway_failure(self) -> None:
        # F-537-2: a full or read-only disk is answered as on every other route (T-518).
        world_id = self.create_world(backup_url="https://backup.example")
        backups = type(self.application.application.backups)
        for error, expected in (
            (OSError(errno.ENOSPC, "No space left on device"), (503, "storage.full")),
            (OSError(errno.EROFS, "Read-only file system"), (503, "storage.read_only")),
        ):
            with (
                self.subTest(errno=error.errno),
                patch.object(backups, "default_endpoint", return_value="https://backup.example"),
                patch.object(backups, "restore_remote", side_effect=error),
            ):
                code, answer = self._restore(world_id)
                self.assertEqual((code, answer["error"]["code"]), expected)

    def test_restoring_without_a_sign_in_is_refused(self) -> None:
        world_id = self.create_world(backup_url="https://backup.example")
        backups = type(self.application.application.backups)

        def unauthorized(_self, _endpoint, _session, *, retry_now=False):
            raise PermissionError("Backup endpoint has not been authorized.")

        with (
            patch.object(backups, "default_endpoint", return_value="https://backup.example"),
            patch.object(type(self.application), "backup_authorization", unauthorized),
        ):
            for method, path, body in (
                ("POST", "/api/backup/restore", {"worldId": world_id}),
                ("GET", "/api/backup/remote", None),
            ):
                with self.subTest(path):
                    code, answer = self.json_request(method, path, body=body)
                    self.assertEqual(
                        (code, answer["error"]["code"]), (403, "backup.authorization_unavailable")
                    )


class _WrongCloud:
    """A backup server that answers, but not as Quiltor expects (F-537-1)."""

    MODES: ClassVar[dict[str, tuple[int, bytes, int | None]]] = {
        "http500_plain": (500, b"oops", None),
        "http503_plain": (503, b"", None),
        "http404_plain": (404, b"", None),
        "http401_plain": (401, b'{"error":"nope"}', None),
        "html": (200, b"<html>captive portal</html>", None),
        "wrong_shape": (200, b'{"snapshots": "x"}', None),
        "bad_manifest": (200, b'{"snapshots": [{"id": 1}]}', None),
        "cut_off": (200, b"{", 1000),
        # Longer than the 64 bytes the test allows a list (MAX_LIST_BYTES).
        "too_large": (200, b'{"snapshots": []}' + b" " * 80, None),
    }

    def __init__(self, mode: str) -> None:
        status, body, length = {**self.MODES, "empty_list": (200, b'{"snapshots": []}', None)}[mode]

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                fine = {
                    "/v1/account": {
                        "accountId": "a",
                        "access": "read-write",
                        "usedBytes": 0,
                        "limitBytes": None,
                        "deleteAfter": None,
                    },
                    "sync": {"generation": 1, "snapshotId": "a" * 64},
                }.get("sync" if self.path.endswith("/sync") else self.path)
                if fine is not None:
                    # Account and sync head are fine and name a version, so a sync preview goes
                    # on to ask for the versions, where the server answers wrongly.
                    head = json.dumps(fine).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(head)))
                    self.end_headers()
                    self.wfile.write(head)
                    return
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(length or len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, format: str, *args: object) -> None:
                pass

        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def close(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)


class CloudSyncOwnershipRouteTests(_LiveSyncServer):
    hosted = True

    def test_sync_status_requires_a_session_and_world_ownership(self) -> None:
        world = self.application.application.worlds.create(
            "Alice's project", "https://cloud.example.test", "alice"
        )
        bob_session = self.application.identity.auth.create_session(
            "bob", "bob@example.test", "Bob"
        )

        anonymous_status, anonymous = self.json_request("GET", f"/api/sync?world={world['id']}")
        bob_status, bob = self.json_request(
            "GET",
            f"/api/sync?world={world['id']}",
            cookies={SESSION_COOKIE: bob_session},
        )

        self.assertEqual(anonymous_status, 401, anonymous)
        self.assertEqual(anonymous["error"]["code"], "auth.unauthenticated")
        self.assertIn(bob_status, {403, 404}, bob)


if __name__ == "__main__":
    unittest.main()
