"""A damaged world never costs the author its good backups (T-439, D-338).

Measured on 10dd659a: every save made a backup of the damaged world first, and after forty of
them not one good backup was left -- silently, when the save itself worked.
"""

from __future__ import annotations

import contextlib
import json
import os
import shutil
import sqlite3
import subprocess
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

from quiltor.application import decode_document_v1
from quiltor.application.errors import WorldDamaged
from quiltor.delivery.http import errors as http_errors
from quiltor.delivery.http import world_quota
from quiltor.domain.manuscript import story_time_anchor_issue
from quiltor.infrastructure.persistence.sqlite import (
    config,
    health,
    manuscript,
    restore,
    revisions,
    schema,
)
from quiltor.infrastructure.persistence.sqlite.connection import connection
from tests.python.test_example_world_preview import _Server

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

    def test_a_check_that_cannot_be_made_is_not_damage_and_rotates_nothing(self) -> None:
        good = self._fill_rotation()
        self._elapse()
        with patch.object(restore, "copy_health", return_value="unknown"):
            status, answer, _ = self._put("storyboards", self.boards)
        self.assertEqual(status, 200)
        self.assertNotIn("health", answer)
        self.assertLess(good, self._names())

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
        self.assertEqual(health.copy_health(self.backups / "damaged" / "first.sqlite3"), "damaged")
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
        self.assertEqual(self.database.read_bytes(), bytes(payload))

    def test_syncing_a_damaged_world_is_refused_and_changes_nothing(self) -> None:
        _damage_text(self.database)
        files = {p: p.read_bytes() for p in self.paths.data.rglob("*") if p.is_file()}
        for action in ("sync", "use-local", "use-remote"):
            status, answer, _ = self.server.json(
                "POST", "/api/sync", {"worldId": self.world, "action": action}
            )
            self.assertIn(answer["error"]["code"], {"world.damaged", "sync.unconfigured"})
        status, answer, _ = self.server.json("GET", f"/api/sync?world={self.world}")
        self.assertEqual((status, answer["error"]["code"]), (500, "world.damaged"))
        kept = {p: p.read_bytes() for p in files if not p.name.endswith(("-shm", "-wal"))}
        self.assertEqual(
            kept, {p: b for p, b in files.items() if not p.name.endswith(("-shm", "-wal"))}
        )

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
        self.assertEqual(health.copy_health(self._world()), "ok")
        _break_utf8(self.path)
        with connection(self.path) as opened:
            opened.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            self.assertEqual(opened.execute("PRAGMA quick_check").fetchone()[0], "ok")
        self.assertEqual(health.copy_health(self.path), "damaged")
        self.path.unlink()
        self._world()
        _damage_text(self.path)
        self.assertEqual(health.copy_health(self.path), "damaged")
        self.path.write_bytes(b"no database at all" * 100)
        self.assertEqual(health.copy_health(self.path), "damaged")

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
        self.assertEqual(health.copy_health(self.path), "damaged")

    def test_a_file_that_cannot_be_opened_is_not_damage(self) -> None:
        self.assertEqual(health.copy_health(self.path), "unknown")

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
        self.assertEqual(health.copy_health(self.path), "ok")

    def test_the_check_leaves_nothing_beside_the_copy(self) -> None:
        health.copy_health(self._world())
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
                self.assertEqual(health.copy_health(path), "ok")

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


_CONTRACTS = {
    "manuscript": "quiltor.manuscript",
    "figures": "quiltor.story-world",
    "storyboards": "quiltor.storyboards",
}


if __name__ == "__main__":
    unittest.main()
