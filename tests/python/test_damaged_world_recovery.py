"""A damaged world stays visible and comes back from its history or a backup (T-439-2).

Measured on b4699418: a world whose file is no readable database vanished from the list, and
every way to its history and backups opened it first and failed. Restoring it works through the
existing restores once its file is renamed aside, which is what this way back does.
"""

from __future__ import annotations

import contextlib
import json
import os
import sqlite3
import tempfile
import unittest
from pathlib import Path
from typing import Any, cast
from unittest.mock import PropertyMock, patch

import _isolation  # noqa: F401

from quiltor.application.backup_manifest import BackupContractError
from quiltor.application.backups.damaged import DamagedWorldRecovery
from quiltor.application.errors import WorldDamaged
from quiltor.infrastructure.persistence.adapters.documents import SQLiteDocumentRepository
from quiltor.infrastructure.persistence.adapters.worlds import SQLiteWorldRepository
from quiltor.infrastructure.persistence.sqlite import (
    config,
    damaged_worlds,
    manuscript,
    restore,
    revision_floor,
    revisions,
    world_catalog,
)
from quiltor.infrastructure.persistence.sqlite.connection import connection
from tests.python.test_audit268_backupserver_support import BackupServerCase
from tests.python.test_example_world_preview import _Server
from tests.python.test_history_restore import CONTRACT, schema_errors

TEXT = "Nebel lag ueber dem Hafen. " * 400


def _settle(database: Path) -> None:
    with connection(database) as opened:
        opened.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    for suffix in ("-wal", "-shm"):
        Path(f"{database}{suffix}").unlink(missing_ok=True)


def _break_header(database: Path) -> None:
    payload = bytearray(database.read_bytes())
    payload[:100] = b"\x01" * 100
    database.write_bytes(payload)


def _break_meta(database: Path) -> None:
    """Only the root page of `meta`: the header stays valid, nothing about the world reads."""
    opened = sqlite3.connect(database)
    try:
        root = opened.execute(
            "SELECT rootpage FROM sqlite_master WHERE type='table' AND name='meta'"
        ).fetchone()[0]
        size = opened.execute("PRAGMA page_size").fetchone()[0]
    finally:
        opened.close()
    payload = bytearray(database.read_bytes())
    payload[(root - 1) * size : root * size] = b"\xff" * size
    database.write_bytes(payload)


def _empty(database: Path) -> None:
    database.write_bytes(b"")


DAMAGES = {"header": _break_header, "meta": _break_meta, "empty": _empty}


SOURCES_SCHEMA = json.loads(
    (CONTRACT / "application-api/damaged-world-sources/v2.schema.json").read_text(encoding="utf-8")
)


class _World:
    """One world with a version and a local backup, and a neighbour, on a local server."""

    server: _Server
    paths: config.SQLitePaths
    world: str
    database: Path
    backups: Path

    def _make(self, backup_url: str = "") -> None:
        _, answer, _ = self.server.json(
            "POST", "/api/worlds/create", {"title": "Kaputte Welt", "backupUrl": backup_url}
        )
        self.world = answer["world"]["id"]
        _, other, _ = self.server.json(
            "POST", "/api/worlds/create", {"title": "Nachbar", "backupUrl": ""}
        )
        self.neighbour = other["world"]["id"]
        self.database = self.paths.worlds / f"{self.world}.sqlite3"
        self.backups = self.paths.backups / self.world
        self._save_text(TEXT)

    def _save_text(self, text: str) -> int:
        _, envelope, _ = self.server.json("GET", f"/api/manuscript?world={self.world}")
        envelope["payload"]["chapters"] = [{"id": "k", "title": "K", "body": text, "note": ""}]
        envelope["payload"].pop("structure", None)
        revision = revisions.revision("manuscript", db_path=self.database)
        status, answer, _ = self.server.json(
            "PUT",
            f"/api/manuscript?world={self.world}",
            {**envelope, "revision": revision},
            {"If-Match": f'"{revision}"'},
        )
        assert status == 200, answer
        return revisions.revision("manuscript", db_path=self.database)

    def _keep_version(self) -> str:
        self.server.json("POST", "/api/backup", {"worldId": self.world, "message": "gut"})
        _, history, _ = self.server.json("GET", f"/api/history?world={self.world}")
        return history["commits"][0]["hash"]

    def _keep_backup(self) -> str:
        restore.backup_if_due(force=True, db_path=self.database, backups_dir=self.backups)
        return sorted(path.name for path in self.backups.glob("backup-*.sqlite3"))[-1]

    def _damage(self, kind: str) -> bytes:
        _settle(self.database)
        DAMAGES[kind](self.database)
        return self.database.read_bytes()

    def _listed(self, owner: str | None = None) -> dict[str, dict[str, Any]]:
        if owner is None:
            _, answer, _ = self.server.json("GET", "/api/worlds")
            worlds = answer["worlds"]
        else:
            worlds = [
                w.public() for w in self.server.application.application.worlds._worlds.list(owner)
            ]
        return {world["id"]: dict(world) for world in worlds}

    def _set_aside(self) -> list[Path]:
        return damaged_worlds.set_aside_files(self.world, self.paths)

    def _restore(self, source: str, ref: str, key: str | None = None):
        headers = {"Idempotency-Key": key} if key else None
        return self.server.json(
            "POST",
            "/api/backups/damaged/restore",
            {"worldId": self.world, "source": source, "ref": ref},
            headers,
        )

    def _text(self) -> str:
        return manuscript.load(self.database)["chapters"][0]["body"]


class DamagedWorldRecoveryTests(_World, unittest.TestCase):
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
        # Not about automatic versions, and a worker would write beside what is compared (T-233).
        self.server.application.periodic_versions = None
        self.paths = config.SQLitePaths.from_data_directory(Path(self.temp.name))
        self._make()

    # 1, 2 -------------------------------------------------------------------------------
    def test_a_damaged_world_stays_in_the_list_with_its_title(self) -> None:
        self._keep_backup()
        _settle(self.database)
        good = self.database.read_bytes()
        for kind in DAMAGES:
            with self.subTest(kind=kind):
                damaged = self._damage(kind)
                listed = self._listed()
                self.assertEqual(
                    listed[self.world],
                    {
                        **listed[self.world],
                        "damaged": True,
                        "title": "Kaputte Welt",
                        "restorable": True,
                    },
                )
                self.assertNotIn("damaged", listed[self.neighbour])
                self.assertEqual(self.database.read_bytes(), damaged)
                self.database.write_bytes(good)

    def test_listing_leaves_a_damaged_file_and_its_log_as_they_are(self) -> None:
        damaged = self._damage("header")
        log = b"newest text may be here" * 50
        Path(f"{self.database}-wal").write_bytes(log)
        self.assertTrue(self._listed()[self.world]["damaged"])
        self.server.json("GET", f"/api/backups/damaged?world={self.world}")
        self.assertEqual(self.database.read_bytes(), damaged)
        self.assertEqual(Path(f"{self.database}-wal").read_bytes(), log)

    def test_listing_leaves_a_page_damaged_world_and_its_pending_log_as_they_are(self) -> None:
        """D-587: a valid header, a broken page and a log not yet folded in. Listing reads
        only; it neither folds the log into the file nor removes it, and it still reads what
        only the log holds (F-439-27): the title below exists nowhere else."""
        _settle(self.database)
        settled = self.database.read_bytes()
        held = sqlite3.connect(self.database)
        try:
            held.execute("PRAGMA wal_autocheckpoint=0")
            held.execute("UPDATE meta SET value='Nur im Log' WHERE key='world_title'")
            held.execute("CREATE TABLE IF NOT EXISTS x_pending(v TEXT)")
            held.execute("INSERT INTO x_pending VALUES (?)", (TEXT,))
            held.commit()
            log = Path(f"{self.database}-wal").read_bytes()
            size = held.execute("PRAGMA page_size").fetchone()[0]
        finally:
            held.close()
        payload = bytearray(settled)
        payload[-size:] = b"\xff" * size
        self.database.write_bytes(bytes(payload))
        Path(f"{self.database}-shm").unlink(missing_ok=True)
        Path(f"{self.database}-wal").write_bytes(log)
        self.assertGreater(len(log), 0)
        before = self.database.read_bytes()
        self.assertEqual(self._listed()[self.world]["title"], "Nur im Log")
        self.assertEqual(self._listed(config.LOCAL_OWNER)[self.world]["title"], "Nur im Log")
        self.assertEqual(self.database.read_bytes(), before)
        self.assertTrue(Path(f"{self.database}-wal").exists())
        self.assertEqual(Path(f"{self.database}-wal").read_bytes(), log)

    def test_an_empty_file_without_any_copy_stays_out_of_the_list(self) -> None:
        _, answer, _ = self.server.json(
            "POST", "/api/worlds/create", {"title": "Neu", "backupUrl": ""}
        )
        fresh = self.paths.worlds / f"{answer['world']['id']}.sqlite3"
        _settle(fresh)
        fresh.write_bytes(b"")
        self.assertNotIn(answer["world"]["id"], self._listed())
        self.assertEqual(fresh.read_bytes(), b"")

    def test_a_damaged_world_without_a_saved_state_is_listed_as_not_restorable(self) -> None:
        for backup in self.backups.glob("backup-*.sqlite3"):
            backup.unlink()
        self._damage("header")
        self.assertFalse(self._listed()[self.world]["restorable"])

    def test_each_version_says_who_named_it(self) -> None:
        """T-565: the label decides, the stored name only where there is no label."""
        self._keep_version()
        self._save_text("Zweite Fassung.")
        typed = "Writing backup 2026-01-01 10:00"
        self.server.json("POST", "/api/backup", {"worldId": self.world, "message": typed})
        self._damage("header")

        def kinds() -> list[tuple[str, str]]:
            _, answer, _ = self.server.json("GET", f"/api/backups/damaged?world={self.world}")
            return [(entry["message"], entry["kind"]) for entry in answer["versions"]]

        self.assertEqual([(typed, "manual"), ("gut", "manual")], kinds())
        (labels,) = Path(self.temp.name).rglob("labels.jsonl")
        _, answer, _ = self.server.json("GET", f"/api/backups/damaged?world={self.world}")
        with labels.open("a", encoding="utf-8") as lines:
            lines.write(json.dumps({"id": answer["versions"][1]["id"], "kind": "automatic"}) + "\n")
        self.assertEqual([(typed, "manual"), ("gut", "automatic")], kinds())
        labels.unlink()
        self.assertEqual([(typed, "automatic"), ("gut", "manual")], kinds())
        # Unreadable labels cost the wording, not the list.
        labels.mkdir()
        self.assertEqual([(typed, "automatic"), ("gut", "manual")], kinds())

    # 3, 4 -------------------------------------------------------------------------------
    def test_every_damage_comes_back_from_a_version_and_from_a_backup(self) -> None:
        version = self._keep_version()
        backup = self._keep_backup()
        _settle(self.database)
        good = self.database.read_bytes()
        for kind in DAMAGES:
            for source, ref in (("version", version), ("local", backup)):
                with self.subTest(kind=kind, source=source):
                    for path in self._set_aside():
                        path.unlink()
                    self.database.write_bytes(good)
                    damaged = self._damage(kind)
                    status, answer, _ = self._restore(source, ref)
                    self.assertEqual(status, 200, answer)
                    self.assertEqual(self._text(), TEXT)
                    self.assertEqual(
                        self.server.json("POST", "/api/worlds/open", {"id": self.world})[0], 200
                    )
                    self.assertNotIn("damaged", self._listed()[self.world])
                    kept = self._set_aside()
                    self.assertEqual(len(kept), 1)
                    self.assertEqual(kept[0].read_bytes(), damaged)

    def test_the_log_is_set_aside_with_the_file_byte_for_byte(self) -> None:
        backup = self._keep_backup()
        damaged = self._damage("header")
        log = b"newest text may be here" * 50
        Path(f"{self.database}-wal").write_bytes(log)
        status, answer, _ = self._restore("local", backup)
        self.assertEqual(status, 200, answer)
        kept = self._set_aside()
        self.assertEqual(kept[0].read_bytes(), damaged)
        self.assertEqual(Path(f"{kept[0]}-wal").read_bytes(), log)

    # 5, 6 -------------------------------------------------------------------------------
    def test_another_account_never_reaches_a_damaged_world(self) -> None:
        self._keep_backup()
        self._damage("meta")
        before = {p: p.read_bytes() for p in self.paths.data.rglob("*") if p.is_file()}
        recovery = self.server.application.application.damaged_worlds
        worlds = self.server.application.application.worlds
        self.assertNotIn(self.world, self._listed("someone-else"))
        with self.assertRaises(FileNotFoundError):
            recovery.sources(self.world, "someone-else", "", None)
        with self.assertRaises(FileNotFoundError):
            recovery.restore(self.world, "someone-else", "local", "x")
        with self.assertRaises(FileNotFoundError):
            worlds.purge_damaged(self.world, "someone-else")
        after = {p: p.read_bytes() for p in self.paths.data.rglob("*") if p.is_file()}
        self.assertEqual(
            {p: b for p, b in after.items() if not p.name.endswith((".log", "-shm", "-wal"))},
            {p: b for p, b in before.items() if not p.name.endswith((".log", "-shm", "-wal"))},
        )

    def test_a_world_whose_owner_no_copy_names_is_only_the_local_owners(self) -> None:
        self._damage("header")
        self.assertIn(self.world, self._listed(config.LOCAL_OWNER))
        self.assertNotIn(self.world, self._listed("an-account"))

    def test_copies_that_disagree_about_the_owner_leave_it_unknown(self) -> None:
        self._keep_backup()
        self._keep_backup()
        for copy, owner in zip(
            sorted(self.backups.glob("backup-*.sqlite3")), ("account-a", "account-b"), strict=False
        ):
            opened = sqlite3.connect(copy)
            with opened:
                opened.execute("UPDATE meta SET value=? WHERE key='owner_sub'", (owner,))
            opened.close()
        self._damage("header")
        self.assertNotIn(self.world, self._listed("account-a"))
        self.assertNotIn(self.world, self._listed("account-b"))
        self.assertIn(self.world, self._listed(config.LOCAL_OWNER))

    # 7, 8 -------------------------------------------------------------------------------
    def test_a_world_that_opens_is_never_set_aside(self) -> None:
        backup = self._keep_backup()
        status, answer, _ = self._restore("local", backup)
        self.assertEqual((status, answer["error"]["code"]), (409, "world.not_damaged"))
        self.assertEqual(self._set_aside(), [])

    def test_the_same_request_again_gives_the_same_answer_and_sets_nothing_aside_again(
        self,
    ) -> None:
        backup = self._keep_backup()
        self._damage("header")
        first = self._restore("local", backup, "key-439-2-a")
        again = self._restore("local", backup, "key-439-2-a")
        self.assertEqual(first[0], 200, first[1])
        self.assertEqual(again[:2], first[:2])
        self.assertEqual(len(self._set_aside()), 1)

    # 9 ----------------------------------------------------------------------------------
    def test_no_revision_from_before_the_damage_is_valid_after_the_restore(self) -> None:
        backup = self._keep_backup()
        stale = 0
        for number in range(5):
            stale = self._save_text(TEXT + str(number))
        _, envelope, _ = self.server.json("GET", f"/api/manuscript?world={self.world}")
        self._damage("header")
        status, answer, _ = self._restore("local", backup, "key-439-2-rev")
        self.assertEqual(status, 200, answer)
        now = revisions.revision("manuscript", db_path=self.database)
        # Above every revision a tab could hold: far above the copies, and above the newest save.
        self.assertGreater(now, stale)
        self.assertGreaterEqual(now, damaged_worlds.REVISION_RESERVE)
        status, _, _ = self.server.json(
            "PUT",
            f"/api/manuscript?world={self.world}",
            {**envelope, "revision": stale},
            {"If-Match": f'"{stale}"'},
        )
        self.assertIn(status, (409, 412))

    def test_the_floor_is_read_where_the_restore_reads_the_revisions(self) -> None:
        self.assertEqual(revision_floor.DAMAGED_DIR, restore.DAMAGED_DIR)
        self._keep_backup()
        self._damage("header")
        damaged_worlds.write_revision_floor(self.world, self.paths)
        damaged_worlds.put_aside(self.world, self.paths)
        checkpoint = SQLiteDocumentRepository().revision_checkpoint(self.database)
        self.assertGreaterEqual(min(checkpoint.values()), damaged_worlds.REVISION_RESERVE)
        revision_floor.floor_path(self.database).write_text("{", encoding="utf-8")
        with self.assertRaises((WorldDamaged, ValueError)):
            SQLiteDocumentRepository().revision_checkpoint(self.database)

    # 10 ---------------------------------------------------------------------------------
    def test_an_empty_file_stays_empty_when_its_revisions_are_asked_for(self) -> None:
        self._keep_backup()
        self._damage("empty")
        with self.assertRaises(WorldDamaged):
            SQLiteDocumentRepository().revision_checkpoint(self.database)
        repository = cast(SQLiteWorldRepository, self.server.application.application.worlds._worlds)
        with self.assertRaises(BackupContractError):
            repository.check_restore_target(self.database, config.LOCAL_OWNER, None)
        self.assertEqual(self.database.read_bytes(), b"")

    # 11 ---------------------------------------------------------------------------------
    def test_a_damaged_world_can_be_removed_for_good(self) -> None:
        self._keep_version()
        self._keep_backup()
        self._damage("meta")
        status, answer, _ = self.server.json(
            "POST", "/api/worlds/purge-damaged", {"id": self.world}
        )
        self.assertEqual(status, 200, answer)
        self.assertFalse(self.database.exists())
        self.assertFalse(self.backups.exists())
        self.assertFalse((self.paths.data / "history" / self.world).exists())
        self.assertNotIn(self.world, self._listed())
        self.assertIn(self.neighbour, self._listed())

    def test_a_removal_that_stops_halfway_leaves_the_world_listed_and_removable(self) -> None:
        self._keep_backup()
        self._damage("header")
        with patch.object(world_catalog, "_purge_migration_copies", side_effect=OSError("stop")):
            status, _, _ = self.server.json("POST", "/api/worlds/purge-damaged", {"id": self.world})
        self.assertNotEqual(status, 200)
        self.assertTrue(self._listed()[self.world]["damaged"])
        status, answer, _ = self.server.json(
            "POST", "/api/worlds/purge-damaged", {"id": self.world}
        )
        self.assertEqual(status, 200, answer)
        self.assertFalse(self.database.exists())

    def test_a_world_that_opens_is_not_removed_this_way(self) -> None:
        status, _, _ = self.server.json("POST", "/api/worlds/purge-damaged", {"id": self.world})
        self.assertEqual(status, 404)
        self.assertTrue(self.database.exists())

    # 15 ---------------------------------------------------------------------------------
    def test_a_source_that_cannot_work_leaves_the_world_where_it_is(self) -> None:
        backup = self._keep_backup()
        (self.backups / backup).write_bytes(b"\x01" * 4096)
        damaged = self._damage("header")
        status, _, _ = self._restore("local", backup)
        self.assertNotEqual(status, 200)
        self.assertEqual(self.database.read_bytes(), damaged)
        self.assertEqual(self._set_aside(), [])

    def test_a_restore_that_fails_after_setting_aside_leaves_a_way_back(self) -> None:
        bad = self._keep_backup()
        good_backup = sorted(self.backups.glob("backup-*.sqlite3"))[-1].read_bytes()
        damaged = self._damage("header")
        (self.backups / bad).write_bytes(b"\x01" * 4096)
        with patch.object(SQLiteWorldRepository, "check_local_backup", return_value=None):
            status, _, _ = self._restore("local", bad)
        self.assertNotEqual(status, 200)
        self.assertFalse(self.database.exists())
        self.assertTrue(self._listed()[self.world]["damaged"])
        (self.backups / bad).write_bytes(good_backup)
        status, answer, _ = self._restore("local", bad)
        self.assertEqual(status, 200, answer)
        self.assertEqual(self._text(), TEXT)
        kept = self._set_aside()
        self.assertEqual(len(kept), 1)
        self.assertEqual(kept[0].read_bytes(), damaged)

    def test_a_set_aside_world_can_be_removed_for_good(self) -> None:
        self._keep_backup()
        self._damage("header")
        damaged_worlds.put_aside(self.world, self.paths)
        status, answer, _ = self.server.json(
            "POST", "/api/worlds/purge-damaged", {"id": self.world}
        )
        self.assertEqual(status, 200, answer)
        self.assertFalse(self.backups.exists())
        self.assertNotIn(self.world, self._listed())

    def test_an_unknown_version_is_said_to_be_missing_and_sets_nothing_aside(self) -> None:
        """K2: the entry is looked up first, so an unknown version is "not found"."""
        self._keep_version()
        damaged = self._damage("header")
        status, answer, _ = self._restore("version", "0" * 40)
        self.assertEqual((status, answer["error"]["code"]), (404, "backup.snapshot_not_found"))
        self.assertEqual(self.database.read_bytes(), damaged)
        self.assertEqual(self._set_aside(), [])

    def test_a_version_with_a_missing_file_leaves_the_world_where_it_is(self) -> None:
        """F-439-22: the check before setting aside reads every file of the version."""
        version = self._keep_version()
        blobs = sorted((self.paths.data / "history" / self.world / "blobs").rglob("*"))
        removed = [blob for blob in blobs if blob.is_file()]
        self.assertTrue(removed)
        for blob in removed:
            blob.unlink()
        damaged = self._damage("header")
        status, _, _ = self._restore("version", version)
        self.assertNotEqual(status, 200)
        self.assertEqual(self.database.read_bytes(), damaged)
        self.assertEqual(self._set_aside(), [])

    def test_a_world_healed_while_its_source_is_checked_is_not_set_aside(self) -> None:
        """N2 (K3): damage and owner are asked again right before the file is set aside."""
        backup = self._keep_backup()
        _settle(self.database)
        good = self.database.read_bytes()
        self._damage("header")
        heal = DamagedWorldRecovery._check_source

        def checked_and_healed(recovery: Any, *args: Any) -> None:
            heal(recovery, *args)
            self.database.write_bytes(good)

        with patch.object(DamagedWorldRecovery, "_check_source", checked_and_healed):
            status, _, _ = self._restore("local", backup)
        self.assertNotEqual(status, 200)
        self.assertEqual(self.database.read_bytes(), good)
        self.assertEqual(self._set_aside(), [])

    def test_a_world_kept_only_in_versions_keeps_its_title_and_owner(self) -> None:
        """N3 (K6): a version's database is read in memory, with its WAL mark switched off."""
        self._keep_version()
        for backup in self.backups.glob("backup-*.sqlite3"):
            backup.unlink()
        self._damage("header")
        listed = self._listed()[self.world]
        self.assertEqual(listed["title"], "Kaputte Welt")
        self.assertTrue(listed["restorable"])
        meta = damaged_worlds.copies_meta(self.world, self.paths)
        self.assertEqual(meta[0]["world_title"], "Kaputte Welt")
        self.assertIn("owner_sub", meta[0])
        self.assertGreater(int(meta[0]["manuscript_revision"]), 0)

    def test_the_floor_counts_the_kept_damaged_files_too(self) -> None:
        """Plan 8.2 (K9): first and latest in the evidence folder count for the floor."""
        self._keep_backup()
        _settle(self.database)
        latest = self.paths.backups / self.world / damaged_worlds.DAMAGED_DIR / "latest.sqlite3"
        latest.parent.mkdir(parents=True, exist_ok=True)
        latest.write_bytes(self.database.read_bytes())
        with contextlib.closing(sqlite3.connect(latest)) as kept:
            kept.execute(
                "INSERT OR REPLACE INTO meta(key,value) VALUES ('manuscript_revision','7000000')"
            )
            kept.commit()
        self._damage("header")
        floor = damaged_worlds.revision_floor(self.world, self.paths)
        self.assertEqual(floor["manuscript"], 7_000_000 + damaged_worlds.REVISION_RESERVE)

    def test_a_file_held_while_set_aside_lands_beside_its_log_on_the_next_attempt(self) -> None:
        """F-439-23: file and log end up under one name, also when the first attempt met a held
        file. That attempt moves neither of them (T-522)."""
        self._damage("header")
        log = b"newest text may be here" * 50
        Path(f"{self.database}-wal").write_bytes(log)
        replace = os.replace

        def held(source: Any, target: Any) -> None:
            if Path(source) == self.database:
                raise PermissionError(13, "held by another handle")
            replace(source, target)

        with (
            patch("quiltor.infrastructure.persistence.sqlite.world_catalog.time.sleep"),
            patch.object(os, "replace", held),
            self.assertRaises(OSError),
        ):
            damaged_worlds.put_aside(self.world, self.paths)
        self.assertTrue(self.database.exists())
        self.assertEqual(Path(f"{self.database}-wal").read_bytes(), log)
        self.assertEqual(self._set_aside(), [])
        target = damaged_worlds.put_aside(self.world, self.paths)
        self.assertEqual(Path(f"{target}-wal").read_bytes(), log)
        self.assertEqual(self._set_aside(), [target])

    def test_damage_after_a_restore_is_reported_again(self) -> None:
        """D-536 (K8): a restore forgets the damage this process has already reported."""
        backup = self._keep_backup()
        self._damage("header")
        web = self.server.application
        web.damage_logged.add((self.world, "open"))
        status, answer, _ = self._restore("local", backup)
        self.assertEqual(status, 200, answer)
        self.assertFalse([entry for entry in web.damage_logged if entry[0] == self.world])

    # 16 ---------------------------------------------------------------------------------
    def test_restoring_a_backup_adds_no_empty_backup(self) -> None:
        backup = self._keep_backup()
        before = sorted(path.name for path in self.backups.glob("backup-*.sqlite3"))
        self._damage("header")
        status, answer, _ = self._restore("local", backup)
        self.assertEqual(status, 200, answer)
        self.assertEqual(
            sorted(path.name for path in self.backups.glob("backup-*.sqlite3")), before
        )

    # 17 ---------------------------------------------------------------------------------
    def test_a_hosted_server_offers_and_takes_no_backup_server(self) -> None:
        self._keep_backup()
        damaged = self._damage("header")
        web = self.server.application
        with patch.object(type(web), "syncable", new_callable=PropertyMock, return_value=False):
            status, answer, _ = self._restore("server", "")
            self.assertEqual((status, answer["error"]["code"]), (403, "sync.forbidden_hosted"))
            status, sources, _ = self.server.json("GET", f"/api/backups/damaged?world={self.world}")
            self.assertEqual(status, 200, sources)
            self.assertNotIn("remote", sources)
        self.assertEqual(self.database.read_bytes(), damaged)
        self.assertEqual(self._set_aside(), [])

    def test_the_sources_are_listed_without_opening_the_world(self) -> None:
        version = self._keep_version()
        backup = self._keep_backup()
        damaged = self._damage("meta")
        status, answer, _ = self.server.json("GET", f"/api/backups/damaged?world={self.world}")
        self.assertEqual(status, 200, answer)
        self.assertEqual(answer["title"], "Kaputte Welt")
        self.assertEqual(schema_errors(answer, SOURCES_SCHEMA), [])
        self.assertEqual([v["id"] for v in answer["versions"]], [version])
        self.assertIn(backup, [entry["name"] for entry in answer["local"]])
        self.assertEqual(self.database.read_bytes(), damaged)

    def test_a_history_with_a_broken_index_leaves_the_backups_listed(self) -> None:
        # Two sources, one unusable: a torn line inside index.jsonl answered 500 since T-538
        # and took the backups with it.
        self._keep_version()
        backup = self._keep_backup()
        self._damage("meta")
        index = self.paths.data / "history" / self.world / "index.jsonl"
        index.write_bytes(b"{kaputt\n" + index.read_bytes())
        logger = self.server.application.observability.logger
        events: list[tuple[str, str, dict[str, Any]]] = []
        original = logger.event

        def event(level: str, name: str, **fields: Any) -> None:
            events.append((level, name, fields))
            original(level, name, **fields)

        with patch.object(logger, "event", event):
            status, answer, _ = self.server.json("GET", f"/api/backups/damaged?world={self.world}")
        self.assertEqual(status, 200, answer)
        self.assertEqual((answer["versions"], answer["historyAvailable"]), ([], False))
        self.assertEqual(schema_errors(answer, SOURCES_SCHEMA), [])
        self.assertIn(backup, [entry["name"] for entry in answer["local"]])
        skipped = [(level, fields) for level, name, fields in events if name.endswith("_skipped")]
        self.assertEqual(
            skipped, [("warning", {"world_id": self.world, "reason": "index_invalid"})]
        )
        self.assertNotIn("http.unhandled", [name for _, name, _ in events])

    def test_a_broken_history_as_the_only_source_still_fails(self) -> None:
        # F-49612601438-5: an empty list would show "no state to restore" while one is there.
        self._keep_version()
        for backup in self.backups.glob("backup-*.sqlite3"):
            backup.unlink()
        self._damage("meta")
        index = self.paths.data / "history" / self.world / "index.jsonl"
        index.write_bytes(b"{kaputt\n" + index.read_bytes())
        status, answer, _ = self.server.json("GET", f"/api/backups/damaged?world={self.world}")
        self.assertEqual(status, 500, answer)
        self.assertFalse(answer["ok"])


class DamagedWorldAtTheBackupServerTests(_World, BackupServerCase):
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
        self._make(self.endpoint)
        status, answer, _ = self.server.json(
            "POST", "/api/sync", {"worldId": self.world, "action": "sync"}
        )
        assert status == 200, answer

    def test_a_hosted_server_offers_no_backup_server_for_a_damaged_world(self) -> None:
        """F-439-17 (K1): with an endpoint set, local offers the server and hosted does not."""
        self._damage("header")
        status, sources, _ = self.server.json("GET", f"/api/backups/damaged?world={self.world}")
        self.assertEqual(status, 200, sources)
        self.assertIn("remote", sources)
        self.assertEqual(schema_errors(sources, SOURCES_SCHEMA), [])
        web = self.server.application
        with patch.object(type(web), "syncable", new_callable=PropertyMock, return_value=False):
            status, sources, _ = self.server.json("GET", f"/api/backups/damaged?world={self.world}")
        self.assertEqual(status, 200, sources)
        self.assertNotIn("remote", sources)

    def test_every_damage_comes_back_from_the_backup_server(self) -> None:
        _settle(self.database)
        good = self.database.read_bytes()
        for kind in DAMAGES:
            with self.subTest(kind=kind):
                for path in self._set_aside():
                    path.unlink()
                self.database.write_bytes(good)
                damaged = self._damage(kind)
                status, sources, _ = self.server.json(
                    "GET", f"/api/backups/damaged?world={self.world}"
                )
                self.assertTrue(sources["remote"]["available"], sources)
                status, answer, _ = self._restore("server", "")
                self.assertEqual(status, 200, answer)
                self.assertEqual(self._text(), TEXT)
                kept = self._set_aside()
                self.assertEqual(len(kept), 1)
                self.assertEqual(kept[0].read_bytes(), damaged)

    def test_syncing_works_again_after_the_restore(self) -> None:
        status, answer, _ = self.server.json(
            "POST", "/api/sync", {"worldId": self.world, "action": "sync"}
        )
        self.assertEqual(status, 200, answer)
        self._damage("meta")
        status, answer, _ = self.server.json(
            "POST", "/api/sync", {"worldId": self.world, "action": "sync"}
        )
        self.assertEqual((status, answer["error"]["code"]), (500, "world.damaged"))
        self.assertEqual(self._restore("server", "")[0], 200)
        status, answer, _ = self.server.json(
            "POST", "/api/sync", {"worldId": self.world, "action": "sync"}
        )
        self.assertEqual(status, 200, answer)

    def test_a_server_restore_with_a_broken_history_index_answers_200(self) -> None:
        # F-49612601438-6: the world came back, the answer was 502 and a retry 409.
        self._damage("meta")
        index = self.paths.data / "history" / self.world / "index.jsonl"
        index.write_bytes(b"{kaputt\n" + index.read_bytes())
        status, sources, _ = self.server.json("GET", f"/api/backups/damaged?world={self.world}")
        self.assertEqual(status, 200, sources)
        status, answer, _ = self._restore("server", "")
        self.assertEqual(status, 200, answer)
        self.assertEqual(self._text(), TEXT)

    def test_a_broken_history_beside_an_unreachable_server_lists_the_server(self) -> None:
        # F-49612601438-8: no backups, a broken index and a server that cannot be asked gave
        # 500; the list with the server's sign-in hint is the way out.
        for backup in self.backups.glob("backup-*.sqlite3"):
            backup.unlink()
        self._damage("meta")
        index = self.paths.data / "history" / self.world / "index.jsonl"
        index.write_bytes(b"{kaputt\n" + index.read_bytes())
        self._stop_server()
        status, sources, _ = self.server.json("GET", f"/api/backups/damaged?world={self.world}")
        self.assertEqual(status, 200, sources)
        self.assertEqual((sources["historyAvailable"], sources["local"]), (False, []))
        self.assertFalse(sources["remote"]["available"])
        self.assertEqual(schema_errors(sources, SOURCES_SCHEMA), [])

    def test_an_unreachable_backup_server_leaves_the_world_where_it_is(self) -> None:
        damaged = self._damage("meta")
        self._stop_server()
        status, _, _ = self._restore("server", "")
        self.assertNotEqual(status, 200)
        self.assertEqual(self.database.read_bytes(), damaged)
        self.assertEqual(self._set_aside(), [])

    def test_a_server_restore_that_fails_after_setting_aside_leaves_a_way_back(self) -> None:
        backup = self._keep_backup()
        damaged = self._damage("meta")
        recovery = self.server.application.application.damaged_worlds
        self._stop_server()
        with patch.object(type(recovery), "_check_source", return_value=None):
            status, _, _ = self._restore("server", "")
        self.assertNotEqual(status, 200)
        self.assertTrue(self._listed()[self.world]["damaged"])
        status, answer, _ = self._restore("local", backup)
        self.assertEqual(status, 200, answer)
        kept = self._set_aside()
        self.assertEqual(len(kept), 1)
        self.assertEqual(kept[0].read_bytes(), damaged)


if __name__ == "__main__":
    unittest.main()
