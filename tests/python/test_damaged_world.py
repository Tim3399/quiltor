"""A damaged world never costs the author its good backups (T-439, D-338).

Measured on 10dd659a: every save made a backup of the damaged world first, and after forty of
them not one good backup was left -- silently, when the save itself worked.
"""

from __future__ import annotations

import contextlib
import dataclasses
import errno
import http.client
import json
import os
import shutil
import sqlite3
import subprocess
import tempfile
import threading
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.application import InvalidDocumentWireV1, decode_document_v1
from quiltor.application.backup_manifest import BackupContractError
from quiltor.application.backups import BackupServerRefusedSignIn, CopyCheck
from quiltor.application.backups.remote_stock import RemoteVersions
from quiltor.application.document_wire_v1 import DocumentKind
from quiltor.application.errors import WorldDamaged
from quiltor.application.synchronization import SyncGatewayFailure
from quiltor.delivery.http import errors as http_errors
from quiltor.delivery.http import world_quota
from quiltor.domain.manuscript import story_time_anchor_issue
from quiltor.infrastructure.backup import remote
from quiltor.infrastructure.persistence.sqlite import (
    config,
    health,
    manuscript,
    restore,
    revisions,
    schema,
    story_world,
    storyboards,
)
from quiltor.infrastructure.persistence.sqlite.connection import connection, immutable_uri
from tests.python.test_audit268_backupserver_support import BackupServerCase
from tests.python.test_example_world_preview import _Server
from tests.python.test_storage import LEGACY_V3_FIGURE_SCHEMA

ROOT = Path(__file__).resolve().parents[2]
TEXT = "Nebel lag ueber dem Hafen. " * 400


def _damage_text(database: Path) -> None:
    """Overwrite the pages that hold chapter text; the world still opens and is listed."""
    with connection(database) as opened:
        opened.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    payload = bytearray(database.read_bytes())
    hit = 0
    for page in range(1, len(payload) // 4096):
        if payload.find(b"Nebel", page * 4096, page * 4096 + 4096) >= 0:
            payload[page * 4096 : page * 4096 + 4096] = b"\xff" * 4096
            hit += 1
    assert hit
    database.write_bytes(payload)
    for suffix in ("-wal", "-shm"):
        Path(f"{database}{suffix}").unlink(missing_ok=True)


def _health(path: Path) -> str:
    return health.check_copy(path).health


def _broken() -> sqlite3.DatabaseError:
    error = sqlite3.DatabaseError("malformed")
    error.sqlite_errorcode = sqlite3.SQLITE_CORRUPT
    error.sqlite_errorname = "SQLITE_CORRUPT"
    return error


def _break_utf8(database: Path) -> None:
    with connection(database) as opened:
        opened.execute("UPDATE chapters SET body=CAST(x'fffe4e' AS TEXT)")


class DamagedWorldRouteTests(unittest.TestCase):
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
        self.paths = config.SQLitePaths.from_data_directory(Path(self.temp.name))
        _, answer, _ = self.server.json(
            "POST", "/api/worlds/create", {"title": "Kaputt", "backupUrl": ""}
        )
        self.world = answer["world"]["id"]
        self.database = self.paths.worlds / f"{self.world}.sqlite3"
        self.backups = self.paths.backups / self.world
        self.good = self._get("manuscript")
        self.good["payload"]["chapters"] = [
            {"id": f"k{i}", "title": f"K{i}", "body": TEXT, "note": ""} for i in range(8)
        ]
        self.good["payload"].pop("structure", None)
        self.assertEqual(self._put("manuscript", self.good)[0], 200)
        self.good = self._get("manuscript")
        self.boards = self._get("storyboards")

    def _get(self, kind: str) -> dict[str, Any]:
        status, envelope, _ = self.server.json("GET", f"/api/{kind}?world={self.world}")
        self.assertEqual(status, 200, envelope)
        return envelope

    def _put(self, kind: str, envelope: dict[str, Any]):
        revision = revisions.revision("figures" if kind == "state" else kind, db_path=self.database)
        return self.server.json(
            "PUT",
            f"/api/{kind}?world={self.world}",
            {**envelope, "revision": revision},
            {"If-Match": f'"{revision}"'},
        )

    def _elapse(self) -> None:
        """Five minutes pass: the clock is the modification time of these files."""
        marker = self.backups / "damaged" / "checked"
        for path in (*self.backups.glob("backup-*.sqlite3"), marker):
            if path.exists():
                moved = path.stat().st_mtime - 400
                os.utime(path, (moved, moved))

    def _fill_rotation(self) -> set[str]:
        for _ in range(restore.MAX_BACKUPS + 2):
            restore.backup_if_due(force=True, db_path=self.database, backups_dir=self.backups)
        names = {path.name for path in self.backups.glob("backup-*.sqlite3")}
        self.assertEqual(len(names), restore.MAX_BACKUPS)
        return names

    def _names(self) -> set[str]:
        return {path.name for path in self.backups.glob("backup-*.sqlite3")}

    def _evidence(self) -> set[str]:
        return {path.name for path in (self.backups / "damaged").glob("*.sqlite3")}

    def test_no_number_of_saves_pushes_a_good_backup_out(self) -> None:
        good = self._fill_rotation()
        _damage_text(self.database)
        answer: dict[str, Any] = {}
        for kind, envelope, expected in (
            ("manuscript", self.good, 500),
            ("storyboards", self.boards, 200),
        ):
            for _ in range(restore.MAX_BACKUPS + 5):
                self._elapse()
                status, answer, _ = self._put(kind, envelope)
                self.assertEqual(status, expected, answer)
            self.assertEqual(self._names(), good)
        self.assertEqual(answer["health"], "damaged")
        self.assertEqual(self._evidence(), {"first.sqlite3", "latest.sqlite3"})

    def test_a_failed_save_says_the_world_is_damaged_and_not_to_try_again(self) -> None:
        _damage_text(self.database)
        status, answer, _ = self._put("manuscript", self.good)
        self.assertEqual(status, 500)
        self.assertEqual(answer["error"]["code"], "world.damaged")
        self.assertEqual(answer["error"]["params"], {"operation": "save"})
        self.assertFalse(answer["error"]["retryable"])

    def test_a_damaged_world_is_not_copied_at_every_save(self) -> None:
        self._fill_rotation()
        _damage_text(self.database)
        self._elapse()
        with patch.object(restore, "_copy", wraps=restore._copy) as copy:
            for _ in range(45):
                self.assertEqual(self._put("storyboards", self.boards)[0], 200)
        self.assertEqual(copy.call_count, 1)

    def test_the_first_evidence_stays_and_only_the_latest_is_replaced(self) -> None:
        _damage_text(self.database)
        seen = []
        for _ in range(4):
            self._elapse()
            self._put("storyboards", self.boards)
            seen.append((self.backups / "damaged" / "first.sqlite3").read_bytes())
        self.assertEqual(len(set(seen)), 1)
        self.assertEqual(len(self._evidence()), 2)
        _, listed, _ = self.server.json("GET", f"/api/backups?world={self.world}")
        self.assertFalse([item for item in listed["backups"] if "damaged" in item["name"]])

    def test_health_is_said_only_when_a_copy_was_checked(self) -> None:
        self._elapse()
        self.assertEqual(self._put("storyboards", self.boards)[1]["health"], "ok")
        self.assertNotIn("health", self._put("storyboards", self.boards)[1])

    def test_checks_that_cannot_be_made_rotate_but_never_the_last_verified_backup(self) -> None:
        good = self._fill_rotation()
        unchecked = CopyCheck("unknown", "open", OSError())
        with patch.object(restore, "check_copy", return_value=unchecked):
            for _ in range(restore.MAX_BACKUPS + 5):
                self._elapse()
                status, answer, _ = self._put("storyboards", self.boards)
                self.assertEqual(status, 200)
                self.assertNotIn("health", answer)
                self.assertEqual(len(self._names()), restore.MAX_BACKUPS)
        self.assertEqual(self._names() & good, {max(good)})
        # The next one that passes the check takes its place, and the old one may go.
        self._elapse()
        self._put("storyboards", self.boards)
        self.assertNotIn(max(good), self._names())

    def test_a_note_of_the_verified_backup_that_is_lost_or_wrong_costs_nothing(self) -> None:
        self._fill_rotation()
        marker = self.backups / restore.VERIFIED_NAME
        unchecked = CopyCheck("unknown", "open", OSError())
        for note in (None, b"\xff\xfe", b"", b"backup-gone.sqlite3"):
            marker.unlink(missing_ok=True)
            if note is not None:
                marker.write_bytes(note)
            self._elapse()
            with patch.object(restore, "check_copy", return_value=unchecked):
                self.assertEqual(self._put("storyboards", self.boards)[0], 200)
            self.assertEqual(len(self._names()), restore.MAX_BACKUPS)

    def _events(self, name: str) -> Any:
        logger = self.server.application.observability.logger
        seen: list[dict[str, Any]] = []
        original = logger.event

        def event(level: str, event_name: str, **fields: Any) -> None:
            if event_name == name:
                seen.append({"level": level, **fields})
            original(level, event_name, **fields)

        patcher = patch.object(type(logger), "event", staticmethod(event))
        patcher.start()
        self.addCleanup(patcher.stop)
        return seen

    def test_a_route_says_the_damage_of_a_world_once(self) -> None:
        # A client that keeps asking a broken world must not fill the log (T-477).
        seen = self._events("world.damaged")
        _damage_text(self.database)
        for _ in range(3):
            self.assertEqual(self._put("manuscript", self.good)[0], 500)
        self.assertEqual([line["reason"] for line in seen].count("route"), 1)

    def _route_lines(self, seen: list[dict[str, Any]]) -> int:
        return [line["reason"] for line in seen].count("route")

    def test_damage_after_restoring_a_backup_is_said_again(self) -> None:
        # Restored and broken again is a new damage (D-536).
        good = self._fill_rotation()
        seen = self._events("world.damaged")
        _damage_text(self.database)
        self.assertEqual(self._put("manuscript", self.good)[0], 500)
        self.assertEqual(self._route_lines(seen), 1)
        status, answer, _ = self.server.json(
            "POST", "/api/backups/restore", {"worldId": self.world, "name": sorted(good)[-1]}
        )
        self.assertEqual(status, 200, answer)
        _damage_text(self.database)
        self.assertEqual(self._put("manuscript", self.good)[0], 500)
        self.assertEqual(self._route_lines(seen), 2)

    def test_damage_after_restoring_a_version_is_said_again(self) -> None:
        self.server.json("POST", "/api/backup", {"worldId": self.world, "message": "gut"})
        _, versions, _ = self.server.json("GET", f"/api/history?world={self.world}")
        seen = self._events("world.damaged")
        _damage_text(self.database)
        self.assertEqual(self._put("manuscript", self.good)[0], 500)
        self.assertEqual(self._route_lines(seen), 1)
        status, answer, _ = self.server.json(
            "POST",
            f"/api/history/restore?world={self.world}",
            {"id": versions["commits"][0]["hash"]},
        )
        self.assertEqual(status, 200, answer)
        _damage_text(self.database)
        self.assertEqual(self._put("manuscript", self.good)[0], 500)
        self.assertEqual(self._route_lines(seen), 2)

    def test_damage_is_logged_with_the_world_and_the_step_but_no_content(self) -> None:
        seen = self._events("world.damaged")
        _damage_text(self.database)
        self._elapse()
        self.assertEqual(self._put("storyboards", self.boards)[0], 200)
        self.assertEqual(len(seen), 1)
        self.assertEqual((seen[0]["level"], seen[0]["world_id"]), ("warning", self.world))
        self.assertEqual(seen[0]["reason"], "quick_check")
        self._put("manuscript", self.good)
        self.assertEqual((seen[-1]["reason"], seen[-1]["world_id"]), ("route", self.world))
        self.assertEqual(seen[-1]["sqlite_code"] & 0xFF, sqlite3.SQLITE_CORRUPT)
        self.server.json("POST", "/api/backup", {"worldId": self.world, "message": "x"})
        self.assertEqual((seen[-1]["reason"], seen[-1]["world_id"]), ("quick_check", self.world))
        self.database.write_bytes(b"no database at all" * 100)
        for suffix in ("-wal", "-shm"):
            Path(f"{self.database}{suffix}").unlink(missing_ok=True)
        self.server.json("POST", "/api/worlds/open", {"id": self.world})
        self.assertEqual((seen[-1]["reason"], seen[-1]["world_id"]), ("open", self.world))
        self.assertNotIn("Nebel", repr(seen))
        self.assertNotIn("Kaputt", repr(seen))

    def test_checks_that_can_never_be_made_are_logged_once_per_start(self) -> None:
        seen = self._events("backup.check_failed")
        unchecked = CopyCheck("unknown", "open", OSError())
        with patch.object(restore, "check_copy", return_value=unchecked):
            for _ in range(3):
                self._elapse()
                self.assertEqual(self._put("storyboards", self.boards)[0], 200)
        self.assertEqual(
            seen,
            [
                {
                    "level": "warning",
                    "world_id": self.world,
                    "reason": "open",
                    "error_type": "OSError",
                    "sqlite_code": None,
                }
            ],
        )

    def test_damage_met_by_the_copy_itself_is_damage_too(self) -> None:
        good = self._fill_rotation()
        self._elapse()
        with patch.object(restore, "_copy", side_effect=_broken()):
            status, answer, _ = self._put("storyboards", self.boards)
        self.assertEqual((status, answer["health"]), (200, "damaged"))
        self.assertEqual(self._names(), good)
        self._elapse()
        with patch.object(restore, "_copy", side_effect=sqlite3.OperationalError("disk I/O")):
            self.assertEqual(self._put("storyboards", self.boards)[0], 500)

    def test_only_a_broken_world_is_called_one(self) -> None:
        for method, path, body, code in (
            ("GET", f"/api/manuscript?world={self.world}", None, "world.damaged"),
            # No world in it: some other database is broken.
            ("GET", "/api/worlds", None, "application.internal_error"),
            # Acts on a world, but works with the assistant's own database.
            ("GET", f"/api/assistant/progress?world={self.world}", None, None),
        ):
            with (
                self.subTest(path=path),
                patch.object(
                    type(self.server.application), "route_services", side_effect=_broken()
                ),
            ):
                _, answer, _ = self.server.json(method, path, body)
                if code is None:
                    self.assertNotEqual(answer["error"]["code"], "world.damaged")
                else:
                    self.assertEqual(answer["error"]["code"], code)

    def test_the_answer_says_what_the_damage_kept_the_author_from(self) -> None:
        self.database.write_bytes(b"no database at all" * 100)
        for suffix in ("-wal", "-shm"):
            Path(f"{self.database}{suffix}").unlink(missing_ok=True)
        for method, path, body, params in (
            ("POST", "/api/worlds/open", {"id": self.world}, {"operation": "open"}),
            ("GET", f"/api/manuscript?world={self.world}", None, {"operation": "open"}),
            ("PUT", f"/api/manuscript?world={self.world}", self.good, {"operation": "save"}),
            (
                "POST",
                "/api/backup",
                {"worldId": self.world, "message": "x"},
                {"operation": "version"},
            ),
            ("GET", f"/api/project-transfer/export?world={self.world}", None, {}),
            ("GET", f"/api/history?world={self.world}", None, {}),
            # Reading the versions keeps none: no "version" for a GET.
            ("GET", f"/api/backup?world={self.world}", None, {}),
            ("GET", f"/api/sync?world={self.world}", None, {}),
        ):
            _, answer, _ = self.server.json(method, path, body)
            self.assertEqual(answer["error"]["code"], "world.damaged", path)
            self.assertEqual(answer["error"].get("params", {}), params, path)

    def test_a_healthy_world_rotates_as_before(self) -> None:
        before = self._fill_rotation()
        self._elapse()
        self.assertEqual(self._put("storyboards", self.boards)[0], 200)
        after = self._names()
        self.assertEqual(len(after), restore.MAX_BACKUPS)
        self.assertEqual(len(after - before), 1)

    def test_no_version_is_made_of_a_damaged_world(self) -> None:
        self.server.json("POST", "/api/backup", {"worldId": self.world, "message": "gut"})
        history = self.paths.data / "history" / self.world
        before = {p: p.read_bytes() for p in history.rglob("*") if p.is_file()}
        _damage_text(self.database)
        status, answer, _ = self.server.json(
            "POST", "/api/backup", {"worldId": self.world, "message": "schlecht"}
        )
        self.assertEqual((status, answer["error"]["code"]), (500, "world.damaged"))
        self.assertEqual(answer["error"]["params"], {"operation": "version"})
        self.assertEqual({p: p.read_bytes() for p in history.rglob("*") if p.is_file()}, before)

    def test_restoring_a_version_works_and_puts_the_damaged_state_aside_first(self) -> None:
        self.server.json("POST", "/api/backup", {"worldId": self.world, "message": "gut"})
        _, versions, _ = self.server.json("GET", f"/api/history?world={self.world}")
        _damage_text(self.database)
        status, answer, _ = self.server.json(
            "POST",
            f"/api/history/restore?world={self.world}",
            {"id": versions["commits"][0]["hash"]},
        )
        self.assertEqual(status, 200, answer)
        self.assertEqual(self._evidence(), {"first.sqlite3"})
        self.assertEqual(_health(self.backups / "damaged" / "first.sqlite3"), "damaged")
        self.assertEqual(self._get("manuscript")["payload"]["chapters"][0]["body"], TEXT)
        _, after, _ = self.server.json("GET", f"/api/history?world={self.world}")
        self.assertEqual(len(after["commits"]), len(versions["commits"]))

    def test_restoring_a_local_backup_works_and_rotates_nothing(self) -> None:
        good = self._fill_rotation()
        _damage_text(self.database)
        status, answer, _ = self.server.json(
            "POST", "/api/backups/restore", {"worldId": self.world, "name": sorted(good)[-1]}
        )
        self.assertEqual(status, 200, answer)
        self.assertEqual(self._names(), good)
        self.assertEqual(self._evidence(), {"first.sqlite3"})
        self.assertEqual(self._get("manuscript")["payload"]["chapters"][0]["body"], TEXT)

    def test_the_safety_copy_before_a_restore_logs_the_damage(self) -> None:
        good = self._fill_rotation()
        _damage_text(self.database)
        seen = self._events("world.damaged")
        status, answer, _ = self.server.json(
            "POST", "/api/backups/restore", {"worldId": self.world, "name": sorted(good)[-1]}
        )
        self.assertEqual(status, 200, answer)
        self.assertEqual(
            [(line["world_id"], line["reason"]) for line in seen], [(self.world, "quick_check")]
        )

    def test_reading_leaves_an_empty_file_as_it_is(self) -> None:
        self.database.write_bytes(b"")
        for suffix in ("-wal", "-shm"):
            Path(f"{self.database}{suffix}").unlink(missing_ok=True)
        for method, path, payload in (
            ("GET", "/api/worlds", None),
            ("GET", "/api/worlds/trash", None),
            ("POST", "/api/worlds/open", {"id": self.world}),
            ("GET", f"/api/manuscript?world={self.world}", None),
            ("GET", f"/api/history?world={self.world}", None),
            ("POST", "/api/worlds/delete", {"id": self.world}),
        ):
            self.server.json(method, path, payload)
            self.assertEqual(self.database.read_bytes(), b"", path)
            self.assertFalse(Path(f"{self.database}-wal").exists(), path)

    def test_a_broken_header_is_damage_on_every_way_to_the_world(self) -> None:
        self.server.application.application.worlds.list("x")
        payload = bytearray(self.database.read_bytes())
        payload[:100] = b"\x01" * 100
        self.database.write_bytes(payload)
        for suffix in ("-wal", "-shm"):
            Path(f"{self.database}{suffix}").unlink(missing_ok=True)
        for method, path, body in (
            ("POST", "/api/worlds/open", {"id": self.world}),
            ("GET", f"/api/manuscript?world={self.world}", None),
            ("POST", "/api/backup", {"worldId": self.world, "message": "x"}),
            ("GET", f"/api/project-transfer/export?world={self.world}", None),
        ):
            status, answer, _ = self.server.json(method, path, body)
            self.assertEqual((status, answer["error"]["code"]), (500, "world.damaged"), path)
        # The backup server's restore reads the revisions before anything else (F-439-13); only
        # the endpoint is stood in for, the way to the world is the real one.
        web = self.server.application
        with (
            patch.object(
                type(web.application.backups), "default_endpoint", return_value="https://b.test"
            ),
            patch.object(type(web), "backup_authorization", return_value=None),
        ):
            status, answer, _ = self.server.json(
                "POST", "/api/backup/restore", {"worldId": self.world, "snapshotId": "s"}
            )
        self.assertEqual((status, answer["error"]["code"]), (500, "world.damaged"))
        self.assertEqual(self.database.read_bytes(), bytes(payload))

    def test_evidence_does_not_count_against_the_accounts_bytes(self) -> None:
        services = SimpleNamespace(worlds=self.server.application.application.worlds)
        self._elapse()
        self._put("storyboards", self.boards)
        for suffix in ("-wal", "-shm"):
            Path(f"{self.database}{suffix}").unlink(missing_ok=True)
        before = world_quota._world_bytes(services, self.world)
        for number in range(2):
            copy = self.backups / f"x{number}.tmp"
            copy.write_bytes(b"x" * 1_000_000)
            restore.keep_damaged(copy, self.backups)
        self.assertEqual(world_quota._world_bytes(services, self.world), before)
        # Only exactly that folder: one of the same name elsewhere counts as ever.
        other = self.backups / "other" / "damaged"
        other.mkdir(parents=True)
        (other / "x").write_bytes(b"x" * 5)
        self.assertEqual(world_quota._world_bytes(services, self.world), before + 5)

    def test_purging_the_world_takes_the_evidence_with_it(self) -> None:
        _damage_text(self.database)
        self._elapse()
        self._put("storyboards", self.boards)
        self.assertTrue(self._evidence())
        self.server.json("POST", "/api/worlds/delete", {"id": self.world})
        self.assertEqual(self.server.json("POST", "/api/worlds/purge", {"id": self.world})[0], 200)
        self.assertFalse(self.backups.exists())


class DamagedWorldAtTheBackupServerTests(BackupServerCase):
    """The same world with a real backup server: nothing damaged goes up, a restore works."""

    def setUp(self) -> None:
        super().setUp()
        self.issuer.grant("token-a")
        self.data = tempfile.TemporaryDirectory()
        self.addCleanup(self.data.cleanup)
        self.endpoint = f"http://127.0.0.1:{self.port}"
        environment = patch.dict(
            os.environ,
            {
                "QUILTOR_HOST": "127.0.0.1",
                "QUILTOR_PUBLIC_URL": "",
                "QUILTOR_BACKUP_URL": self.endpoint,
                "QUILTOR_BACKUP_TOKEN": "token-a",
            },
        )
        environment.start()
        self.addCleanup(environment.stop)
        self.server = _Server(Path(self.data.name))
        self.addCleanup(self.server.close)
        self.paths = config.SQLitePaths.from_data_directory(Path(self.data.name))
        _, answer, _ = self.server.json(
            "POST", "/api/worlds/create", {"title": "Kaputt", "backupUrl": self.endpoint}
        )
        self.world = answer["world"]["id"]
        self.database = self.paths.worlds / f"{self.world}.sqlite3"
        self._write(TEXT)

    def _write(self, text: str) -> None:
        manuscript.save(
            {"chapters": [{"id": "k", "title": "K", "body": text, "note": ""}]},
            db_path=self.database,
        )

    def _upload(self) -> tuple[int, Any]:
        status, answer, _ = self.server.json(
            "POST", "/api/backup", {"worldId": self.world, "message": "Stand", "push": True}
        )
        return status, answer

    def _stored(self) -> dict[str, bytes]:
        return {str(p): p.read_bytes() for p in self.root.rglob("*") if p.is_file()}

    def test_no_damaged_version_reaches_the_backup_server(self) -> None:
        self.assertEqual(self._upload()[0], 200)
        before = self._stored()
        self.assertTrue(before)
        _damage_text(self.database)
        status, answer = self._upload()
        self.assertEqual((status, answer["error"]["code"]), (500, "world.damaged"))
        self.assertEqual(self._stored(), before)

    def test_a_restore_takes_the_label_over_and_asks_without_the_app_lock(self) -> None:
        # A typed name that reads like a generated one: only the label says who typed it.
        status, answer, _ = self.server.json(
            "POST", "/api/backup", {"worldId": self.world, "message": "Cloud sync", "push": True}
        )
        self.assertEqual(status, 200, answer)
        history = Path(self.data.name) / "history" / self.world
        (history / "labels.jsonl").unlink()
        (history / "index.jsonl").unlink()
        free: list[bool] = []
        asked = remote.label

        def label(*arguments):
            def look() -> None:
                lock = self.server.application.lock
                free.append(lock.acquire(blocking=False))
                if free[-1]:
                    lock.release()

            other = threading.Thread(target=look)
            other.start()
            other.join()
            return asked(*arguments)

        with patch.object(remote, "label", label):
            status, answer, _ = self.server.json(
                "POST",
                "/api/backup/restore",
                {"worldId": self.world, "endpoint": self.endpoint},
            )
        self.assertEqual(status, 200, answer)
        self.assertEqual(free, [True])
        labels = (history / "labels.jsonl").read_text(encoding="utf-8")
        self.assertIn(f'"id": "{answer["restored"]}", "kind": "manual"', labels)

    def test_a_broken_version_at_the_backup_server_is_a_gateway_failure(self) -> None:
        # The blobs come from the backup server; what fails their check there is its fault,
        # not an invalid request (T-537). Nothing of the world changes.
        self.assertEqual(self._upload()[0], 200)
        broken = 0
        # The files of the version, at the server and in the local history, not its manifest.
        for path in [*self.root.rglob("*"), *Path(self.data.name).rglob("*")]:
            if path.is_file() and "blobs" in path.parts:
                path.write_bytes(b"kaputt")
                broken += 1
        self.assertGreater(broken, 0)
        before = self.database.read_bytes()
        status, answer, _ = self.server.json(
            "POST",
            "/api/backup/restore",
            {"worldId": self.world, "endpoint": self.endpoint},
        )
        self.assertEqual((status, answer["error"]["code"]), (502, "backup.gateway_failed"), answer)
        self.assertEqual(self.database.read_bytes(), before)

    def test_a_restore_that_fails_on_this_machine_is_no_gateway_failure(self) -> None:
        # F-537-3: the server's version is fine; installing it here fails (a link in the path,
        # a target that is no world). Retrying the server does not help: a failed restore.
        self.assertEqual(self._upload()[0], 200)
        before = self.database.read_bytes()
        local = BackupContractError("backup_restore_failed", "Backup restore failed.")
        with patch("quiltor.infrastructure.backup.snapshots.install_world", side_effect=local):
            status, answer, _ = self.server.json(
                "POST",
                "/api/backup/restore",
                {"worldId": self.world, "endpoint": self.endpoint},
            )
        self.assertEqual((status, answer["error"]["code"]), (400, "backup.restore_failed"), answer)
        self.assertEqual(self.database.read_bytes(), before)

    def test_a_defect_while_fetching_a_file_is_logged_as_one(self) -> None:
        # F-537-5: the local history lacks the files, so the restore fetches them. A defect of
        # ours while fetching is no fault of the server: 500, with its line in the log.
        self.assertEqual(self._upload()[0], 200)
        for path in Path(self.data.name).rglob("*"):
            if path.is_file() and "blobs" in path.parts:
                path.unlink()
        before = self.database.read_bytes()
        with patch(
            "quiltor.infrastructure.backup.remote.fetch_blob", side_effect=KeyError("defect")
        ):
            status, answer, _ = self.server.json(
                "POST",
                "/api/backup/restore",
                {"worldId": self.world, "endpoint": self.endpoint},
            )
        self.assertEqual((status, answer["error"]["code"]), (500, "application.internal_error"))
        self.assertEqual(self.database.read_bytes(), before)

    def _restore_damaged(self) -> tuple[int, Any]:
        status, answer, _ = self.server.json(
            "POST",
            "/api/backups/damaged/restore",
            {"worldId": self.world, "source": "server", "ref": ""},
        )
        return status, answer

    def test_a_damaged_world_from_the_server_answers_each_failure_by_its_cause(self) -> None:
        # F-537-7: a refused sign-in asks for a new one, a defect is a defect, and a file gone
        # from the history since it was fetched is a race the author may repeat.
        self.assertEqual(self._upload()[0], 200)
        # A file that no longer opens: the world is damaged and offers the server's version.
        with connection(self.database) as opened:
            opened.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        for suffix in ("-wal", "-shm"):
            Path(f"{self.database}{suffix}").unlink(missing_ok=True)
        self.database.write_bytes(b"\0" * 100 + self.database.read_bytes()[100:])
        self.server.json("GET", "/api/worlds")
        for path in Path(self.data.name).rglob("*"):
            if path.is_file() and "blobs" in path.parts:
                path.unlink()
        gather = RemoteVersions.prepare

        def emptied(versions, *args, **kwargs):
            return dataclasses.replace(gather(versions, *args, **kwargs), blobs={})

        refused = BackupServerRefusedSignIn("Backup endpoint rejected the request (401).")
        for name, patcher, expected in (
            (
                "refused",
                patch("quiltor.infrastructure.backup.remote.snapshots", side_effect=refused),
                (403, "backup.authorization_unavailable"),
            ),
            (
                "defect",
                patch(
                    "quiltor.infrastructure.backup.remote.snapshots",
                    side_effect=RecursionError("defect"),
                ),
                (500, "application.internal_error"),
            ),
            (
                "file gone",
                patch.object(RemoteVersions, "prepare", emptied),
                (503, "application.unavailable"),
            ),
        ):
            before = self._worlds_on_disk()
            with self.subTest(name), patcher:
                status, answer = self._restore_damaged()
                self.assertEqual((status, answer["error"]["code"]), expected, answer)
                if status == 503:
                    self.assertTrue(answer["error"]["retryable"])
                if name != "file gone":
                    self.assertEqual(self._worlds_on_disk(), before, "the server was not reached")
                else:
                    # The damaged file is already set aside; the world stays damaged, offering
                    # the same restore again.
                    _, listed, _ = self.server.json("GET", "/api/worlds")
                    entry = next(w for w in listed["worlds"] if w["id"] == self.world)
                    self.assertTrue(entry.get("damaged"), entry)

    def _worlds_on_disk(self) -> dict[str, bytes]:
        return {p.name: p.read_bytes() for p in self.paths.worlds.rglob("*") if p.is_file()}

    def _unhandled(self) -> list[str]:
        logger = self.server.application.observability.logger
        seen: list[str] = []
        original = logger.event

        def event(level: str, name: str, **fields: object) -> None:
            if name == "http.unhandled":
                seen.append(name)
            original(level, name, **fields)

        patcher = patch.object(logger, "event", event)
        patcher.start()
        self.addCleanup(patcher.stop)
        return seen

    def test_a_file_the_server_does_not_deliver_during_a_sync_is_its_fault(self) -> None:
        # F-538-4: preview and the pull fetch the files the local history lacks. A fetch that
        # breaks off or brings wrong bytes is the server's failure, retryable, not a defect.
        status, answer, _ = self.server.json(
            "POST", "/api/sync", {"worldId": self.world, "action": "sync"}
        )
        self.assertEqual(status, 200, answer)
        for path in Path(self.data.name).rglob("*"):
            if path.is_file() and "blobs" in path.parts:
                path.unlink()
        effects = {
            "connection reset": {"side_effect": ConnectionResetError(errno.ECONNRESET, "reset")},
            "gateway failure": {"side_effect": SyncGatewayFailure("sync.unavailable", status=502)},
            "broken off": {"side_effect": http.client.IncompleteRead(b"x", 10)},
            "wrong bytes": {"return_value": b"wrong"},
        }
        for label, effect in effects.items():
            seen = self._unhandled()
            with self.subTest(label), patch.object(remote, "fetch_blob", **effect):
                status, answer, _ = self.server.json("GET", f"/api/sync/preview?world={self.world}")
                self.assertEqual((status, answer["error"]["code"]), (502, "sync.unavailable"))
                self.assertTrue(answer["error"]["retryable"])
                self.assertEqual(seen, [])
        # The pull itself: the text here differs, the author takes the server's version.
        self._write(TEXT + " Nebel")
        status, state, _ = self.server.json("GET", f"/api/sync?world={self.world}")
        for path in Path(self.data.name).rglob("*"):
            if path.is_file() and "blobs" in path.parts:
                path.unlink()
        before = self.database.read_bytes()
        seen = self._unhandled()
        with patch.object(remote, "fetch_blob", side_effect=ConnectionResetError("reset")):
            status, answer, _ = self.server.json(
                "POST",
                "/api/sync",
                {
                    "worldId": self.world,
                    "action": "use-remote",
                    "expectedGeneration": state["remote"]["generation"],
                    "expectedLocalFingerprint": state.get("localFingerprint", ""),
                },
            )
        self.assertEqual((status, answer["error"]["code"]), (502, "sync.unavailable"), answer)
        self.assertEqual(seen, [])
        self.assertEqual(self.database.read_bytes(), before)

    def test_a_server_version_whose_documents_do_not_read_is_an_invalid_answer(self) -> None:
        # F-538-4: documents of the server's version that this Quiltor cannot read are the
        # server's answer, not a defect here.
        status, answer, _ = self.server.json(
            "POST", "/api/sync", {"worldId": self.world, "action": "sync"}
        )
        self.assertEqual(status, 200, answer)
        unreadable = InvalidDocumentWireV1("invalid", field="/chapters")
        seen = self._unhandled()
        with patch(
            "quiltor.application.synchronization.use_cases.encode_document_v1",
            side_effect=unreadable,
        ):
            status, answer, _ = self.server.json("GET", f"/api/sync/preview?world={self.world}")
        self.assertEqual((status, answer["error"]["code"]), (502, "sync.invalid_response"))
        self.assertEqual(seen, [])

    def test_restoring_from_the_backup_server_works_and_keeps_the_damaged_state(self) -> None:
        self.assertEqual(self._upload()[0], 200)
        _damage_text(self.database)
        status, answer, _ = self.server.json(
            "POST",
            "/api/backup/restore",
            {"worldId": self.world, "endpoint": self.endpoint},
        )
        self.assertEqual(status, 200, answer)
        evidence = self.paths.backups / self.world / "damaged" / "first.sqlite3"
        self.assertEqual(_health(evidence), "damaged")
        self.assertEqual(
            manuscript.load(self.database)["chapters"][0]["body"],
            TEXT,
        )

    _events = DamagedWorldRouteTests._events

    def test_damage_after_restoring_from_the_backup_server_is_said_again(self) -> None:
        # Restored and broken again is a new damage (D-536).
        self.assertEqual(self._upload()[0], 200)
        seen = self._events("world.damaged")
        read = f"/api/manuscript?world={self.world}"
        _damage_text(self.database)
        self.assertEqual(self.server.json("GET", read)[0], 500)
        status, answer, _ = self.server.json(
            "POST",
            "/api/backup/restore",
            {"worldId": self.world, "endpoint": self.endpoint},
        )
        self.assertEqual(status, 200, answer)
        _damage_text(self.database)
        self.assertEqual(self.server.json("GET", read)[0], 500)
        self.assertEqual([line["reason"] for line in seen].count("route"), 2)

    def test_syncing_a_damaged_world_is_refused_and_changes_nothing(self) -> None:
        status, answer, _ = self.server.json(
            "POST", "/api/sync", {"worldId": self.world, "action": "sync"}
        )
        self.assertEqual(status, 200, answer)
        self._write(TEXT + "Nebel")
        _damage_text(self.database)

        def kept() -> dict[str, bytes]:
            return {
                str(p): p.read_bytes()
                for p in self.paths.data.rglob("*")
                if p.is_file() and not p.name.endswith(("-shm", "-wal", ".log"))
            }

        files, stored = kept(), self._stored()
        for action in ("sync", "keep-local", "use-remote"):
            status, answer, _ = self.server.json(
                "POST",
                "/api/sync",
                {
                    "worldId": self.world,
                    "action": action,
                    "expectedGeneration": 1,
                    "expectedLocalFingerprint": "a" * 64,
                },
            )
            self.assertEqual((status, answer["error"]["code"]), (500, "world.damaged"), action)
            self.assertEqual(answer["error"].get("params", {}), {}, action)
        self.assertEqual((kept(), self._stored()), (files, stored))


class RotationTests(unittest.TestCase):
    """40 in all: the newest, with room for the newest of each of the last seven days."""

    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.folder = Path(self.temp.name)

    def _run(self, moments: list[datetime]) -> list[datetime]:
        files: list[Path] = []
        for moment in moments:
            path = self.folder / f"backup-{moment:%Y%m%d-%H%M%S-%f}.sqlite3"
            path.touch()
            files.append(path)
            gone = set(restore.expired_backups(files))
            self.assertNotIn(path, gone)
            files = [kept for kept in files if kept not in gone]
            self.assertLessEqual(len(files), restore.MAX_BACKUPS)
        return [taken for path in files if (taken := restore._taken_at(path)) is not None]

    def test_dense_writing_keeps_one_of_each_of_the_days_before(self) -> None:
        start = datetime(2026, 11, 20, 9, 0)
        moments = [
            start + timedelta(days=day, minutes=5 * step) for day in range(8) for step in range(60)
        ]
        kept = self._run(moments)
        self.assertEqual(len(kept), 40)
        today = [moment for moment in kept if moment.date() == moments[-1].date()]
        self.assertEqual(today, moments[-34:])
        for day in range(1, 7):
            date = (start + timedelta(days=day)).date()
            self.assertEqual(
                [moment for moment in kept if moment.date() == date],
                [start + timedelta(days=day, minutes=5 * 59)],
            )

    def test_without_earlier_days_the_places_go_to_the_newest(self) -> None:
        start = datetime(2026, 11, 20, 9, 0)
        moments = [start + timedelta(minutes=5 * step) for step in range(60)]
        self.assertEqual(self._run(moments), moments[-40:])
        sparse = [start + timedelta(days=step) for step in range(60)]
        self.assertEqual(self._run(sparse), sparse[-40:])

    def test_the_day_comes_from_the_name_and_other_files_are_left_alone(self) -> None:
        start = datetime(2026, 11, 20, 9, 0)
        foreign = self.folder / "backup-mine.sqlite3"
        files = [foreign]
        for step in range(45):
            path = self.folder / (
                f"backup-{start + timedelta(minutes=5 * step):%Y%m%d-%H%M%S-%f}.sqlite3"
            )
            path.touch()
            # The order on disk is the other way round; only the name counts.
            os.utime(path, (10_000_000 - step, 10_000_000 - step))
            files.append(path)
        gone = restore.expired_backups(files)
        self.assertEqual(sorted(gone), sorted(files[1:6]))

    def test_days_without_backups_do_not_count(self) -> None:
        days = [datetime(2026, 10, 1, 18, 0) + timedelta(days=3 * step) for step in range(6)]
        back = datetime(2026, 11, 20, 9, 0)
        kept = self._run([*days, *(back + timedelta(minutes=5 * step) for step in range(60))])
        self.assertLessEqual(set(days), set(kept))
        self.assertEqual(len(kept), 40)

    def test_the_verified_backup_takes_one_of_the_places(self) -> None:
        start = datetime(2026, 11, 1, 9, 0)
        moments = [start + timedelta(days=day, minutes=5 * n) for day in range(9) for n in range(9)]
        files = [self.folder / f"backup-{m:%Y%m%d-%H%M%S-%f}.sqlite3" for m in moments]
        gone = restore.expired_backups(files, files[3])
        self.assertNotIn(files[3], gone)
        self.assertNotIn(files[-1], gone)
        self.assertEqual(len(files) - len(gone), restore.MAX_BACKUPS)
        # One that is not among them takes no place.
        self.assertEqual(
            len(files) - len(restore.expired_backups(files, self.folder / "gone")),
            restore.MAX_BACKUPS,
        )

    def test_damage_no_check_sees_leaves_the_days_before(self) -> None:
        good = [datetime(2026, 11, 14 + day, 18, 0) for day in range(6)]
        bad = [datetime(2026, 11, 20, 9, 0) + timedelta(minutes=5 * step) for step in range(100)]
        kept = self._run([*good, *bad])
        self.assertLessEqual(set(good), set(kept))


class CopyHealthTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "world.sqlite3"

    def _world(self) -> Path:
        schema.initialize(self.path)
        manuscript.save(
            {"chapters": [{"id": "k", "title": "K", "body": TEXT, "note": ""}]}, db_path=self.path
        )
        with connection(self.path) as opened:
            opened.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        return self.path

    def test_damaged_pages_and_text_that_is_not_utf8_are_found(self) -> None:
        self.assertEqual(_health(self._world()), "ok")
        _break_utf8(self.path)
        with connection(self.path) as opened:
            opened.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            self.assertEqual(opened.execute("PRAGMA quick_check").fetchone()[0], "ok")
        self.assertEqual(_health(self.path), "damaged")
        self.path.unlink()
        self._world()
        _damage_text(self.path)
        self.assertEqual(_health(self.path), "damaged")
        self.path.write_bytes(b"no database at all" * 100)
        self.assertEqual(_health(self.path), "damaged")

    def test_damage_outside_the_documents_is_found_too(self) -> None:
        # A picture's pages: the documents still load, only the page check sees it.
        self._world()
        with connection(self.path) as opened:
            opened.execute(
                "INSERT INTO place_map_images(id,mime,width,height,byte_size,created_at,data) "
                "VALUES('p','image/png',1,1,60000,'now',?)",
                (b"Bild" * 15_000,),
            )
        with connection(self.path) as opened:
            opened.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        payload = bytearray(self.path.read_bytes())
        page = payload.rfind(b"Bild") // 4096 - 3
        payload[page * 4096 : page * 4096 + 4] = bytes([255] * 4)
        self.path.write_bytes(payload)
        with connection(self.path) as opened:
            self.assertEqual(manuscript.load(conn=opened)["chapters"][0]["body"], TEXT)
        self.assertEqual(_health(self.path), "damaged")

    def test_a_file_that_cannot_be_opened_is_not_damage(self) -> None:
        self.assertEqual(_health(self.path), "unknown")

    def test_what_opens_passes_even_if_a_save_would_refuse_it(self) -> None:
        # A dangling story time anchor: the save validators refuse it, the reader hands it out.
        self._world()
        with contextlib.closing(sqlite3.connect(self.path)) as raw, raw:  # no foreign keys
            raw.execute("UPDATE chapters SET story_time_start_moment_id='gone'")
        with connection(self.path) as opened:
            opened.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            self.assertIsNotNone(
                story_time_anchor_issue(
                    manuscript.load(conn=opened), {"nodes": [], "edges": [], "timeline": []}
                )
            )
        self.assertEqual(_health(self.path), "ok")

    def test_what_a_reader_cannot_make_sense_of_is_damage(self) -> None:
        self._world()
        with connection(self.path) as opened:
            opened.execute("UPDATE manuscript_settings SET words_json='{not json'")
        with connection(self.path) as opened:
            opened.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        check = health.check_copy(self.path)
        self.assertEqual((check.health, check.reason), ("damaged", "manuscript"))
        self.assertIsInstance(check.error, ValueError)

    def test_the_address_of_a_network_path_has_no_host(self) -> None:
        class NetworkPath:
            def resolve(self) -> NetworkPath:
                return self

            def as_uri(self) -> str:
                return "file://server/share/Meine%20Welten/w.sqlite3"

        self.assertEqual(
            immutable_uri(cast(Path, NetworkPath())),
            "file:////server/share/Meine%20Welten/w.sqlite3?mode=ro&immutable=1",
        )

    @unittest.skipUnless(os.name == "nt", "network paths are a Windows matter")
    def test_a_copy_on_a_network_path_is_checked(self) -> None:
        drive, rest = os.path.splitdrive(self._world().resolve())
        path = Path(f"\\\\localhost\\{drive[0]}${rest}")
        if not path.exists():
            self.skipTest("the administrative share cannot be reached")
        self.assertEqual(health.check_copy(path).health, "ok")
        _damage_text(self.path)
        self.assertEqual(health.check_copy(path).health, "damaged")

    @unittest.skipUnless(os.name == "nt", "network paths are a Windows matter")
    def test_a_backup_on_a_network_path_can_be_restored(self) -> None:
        # staged_backup built its address with as_uri(), which SQLite refuses for a host (T-477).
        backups = Path(self.temp.name) / "backups"
        restore.backup_if_due(force=True, db_path=self._world(), backups_dir=backups)
        (name,) = [path.name for path in backups.glob("backup-*.sqlite3")]
        drive, rest = os.path.splitdrive(backups.resolve())
        share = Path(f"\\\\localhost\\{drive[0]}${rest}")
        if not share.exists():
            self.skipTest("the administrative share cannot be reached")
        with restore.staged_backup(name, share) as staged:
            self.assertTrue(staged.path.exists())

    def test_the_contract_fixtures_are_healthy(self) -> None:
        self._world()
        for kind, folder in (
            ("figures", "story-world"),
            ("manuscript", "manuscript"),
            ("storyboards", "storyboards"),
        ):
            fixture = ROOT / f"contracts/fixtures/application-api/{folder}/wire.v1.json"
            wire = decode_document_v1(
                cast(DocumentKind, kind), json.loads(fixture.read_text(encoding="utf-8"))
            )
            if kind == "figures":
                # The manuscript fixture names a second moment, of a world of its own.
                timeline = wire.payload["timeline"]
                timeline.append({**timeline[0], "id": "departure", "time": timeline[0]["time"] + 1})
            # Straight into the tables: the fixtures belong to no common world.
            _STORES[kind].save(wire.payload, db_path=self.path)
        with connection(self.path) as opened:
            opened.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        self.assertEqual(health.check_copy(self.path), CopyCheck("ok"))

    def test_an_old_world_is_healthy_once_it_has_been_opened(self) -> None:
        with contextlib.closing(sqlite3.connect(self.path)) as old, old:
            old.executescript(LEGACY_V3_FIGURE_SCHEMA)
            old.execute("INSERT INTO meta(key,value) VALUES('schema_version','3')")
            old.execute(
                "INSERT INTO figures(id,position,x,y,kind,name,extra_json) "
                "VALUES('p',0,1,2,'person','Mara','{}')"
            )
        schema.initialize(self.path)
        with connection(self.path) as opened:
            opened.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        self.assertEqual(story_world.load(self.path)["nodes"][0]["name"], "Mara")
        self.assertEqual(health.check_copy(self.path), CopyCheck("ok"))

    def test_the_check_leaves_nothing_beside_the_copy(self) -> None:
        world = self._world()
        for suffix in ("-wal", "-shm"):  # Apple's SQLite leaves them after a close (T-604)
            Path(f"{world}{suffix}").unlink(missing_ok=True)
        _health(world)
        self.assertEqual([p.name for p in self.path.parent.iterdir()], [self.path.name])

    def test_no_world_of_the_test_world_is_taken_for_damaged(self) -> None:
        node = shutil.which("node")
        if node is None:
            self.skipTest("the test world is built in Node")
        script = (
            "import('./tests/world/index.mjs').then((w)=>{const out=[];"
            "for(const l of w.LANGUAGES)for(const include of [['base'],w.PARTS])"
            "out.push(w.buildExampleWorld(l,{include}));"
            "process.stdout.write(JSON.stringify(out))})"
        )
        built = subprocess.run([node, "-e", script], cwd=ROOT, capture_output=True, check=True)
        worlds = json.loads(built.stdout.decode("utf-8"))
        self.assertEqual(len(worlds), 4)
        for number, world in enumerate(worlds):
            with self.subTest(world=number):
                path = Path(self.temp.name) / f"w{number}.sqlite3"
                schema.initialize(path)
                for kind in ("figures", "manuscript", "storyboards"):
                    wire = decode_document_v1(
                        kind, {"contract": _CONTRACTS[kind], "version": 1, "payload": world[kind]}
                    )
                    revisions.save_with_revision(kind, wire.payload, None, db_path=path)
                with connection(path) as opened:
                    opened.execute("PRAGMA wal_checkpoint(TRUNCATE)")
                self.assertEqual(_health(path), "ok")

    def test_only_a_broken_file_counts_as_damage(self) -> None:
        self.assertFalse(health.is_damage(sqlite3.OperationalError("database is locked")))
        self.assertFalse(health.is_damage(ValueError("x")))
        # The general mapping stays: other databases can be broken without the world being so.
        broken = sqlite3.DatabaseError("malformed")
        broken.sqlite_errorcode = sqlite3.SQLITE_CORRUPT
        self.assertTrue(health.is_damage(broken))
        self.assertEqual(http_errors.from_exception(broken).code, "application.internal_error")
        answer = http_errors.from_exception(WorldDamaged())
        self.assertEqual((answer.status, answer.retryable), (500, False))


_STORES: dict[str, Any] = {
    "figures": story_world,
    "manuscript": manuscript,
    "storyboards": storyboards,
}
_CONTRACTS = {
    "manuscript": "quiltor.manuscript",
    "figures": "quiltor.story-world",
    "storyboards": "quiltor.storyboards",
}


if __name__ == "__main__":
    unittest.main()
