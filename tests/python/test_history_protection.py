"""Which versions may go and which a use keeps for good (T-233 R2, R5, R7)."""

from __future__ import annotations

import json
import re
import unittest
from pathlib import Path
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.infrastructure.backup.sync_state import JsonSyncStateStore, UnreadableSyncState
from tests.python.test_backup_snapshots import SnapshotStoreCase

ROOT = Path(__file__).resolve().parents[2]


class _Case(SnapshotStoreCase):
    def setUp(self):
        super().setUp()
        self.ctx = self._world("w1")

    def _version(self, text, kind="periodic"):
        self._write(self.ctx, text)
        self.store.commit(self.ctx, text, False, kind=kind)
        return self.store.entries(self.ctx)[-1]["id"]

    def _periodic(self):
        found = self.store.automatic_versions(self.ctx)
        assert found is not None
        return [entry["id"] for entry in found[0]]

    def _line(self, version, kind):
        with (self.ctx.root / "labels.jsonl").open("a", encoding="utf-8") as labels:
            labels.write(json.dumps({"id": version, "kind": kind}) + "\n")


class MarkingTests(_Case):
    def test_only_the_label_periodic_with_nothing_else_about_it_permits_removal(self):
        later, unknown, torn, plain = [self._version(text) for text in ("a", "b", "c", "d")]
        self._line(later, "cloud-sync")
        self._line(unknown, "kept-by-a-newer-quiltor")
        self._line(unknown, "periodic")
        with (self.ctx.root / "labels.jsonl").open("a", encoding="utf-8") as labels:
            labels.write('{"id": "' + torn)
        self.assertEqual([torn, plain], self._periodic())
        listed = {entry["hash"]: entry["kind"] for entry in self.store.history(self.ctx)}
        self.assertNotEqual("periodic", listed[unknown])
        self.assertEqual("automatic", listed[plain])

    def test_it_is_neither_sent_nor_taken_over(self):
        version = self._version("Writing backup 2026-01-02 10:00")
        entry = self.store.entries(self.ctx)[-1]
        self.assertEqual(["automatic"], self.store.kinds(self.ctx, [entry]))
        (self.ctx.root / "labels.jsonl").unlink()
        self.store.adopt_label(self.ctx, entry, "periodic")
        self.assertEqual([], self._periodic(), version)


class ProtectionTests(_Case):
    def test_the_newest_and_what_was_sent_stay(self):
        sent, between, newest = [self._version(text) for text in ("a", "b", "c")]
        self.ctx = self.store.context(
            "w1",
            "https://backup.example",
            self.ctx.database,
            self.ctx.manuscripts,
            self.ctx.profiles,
        )
        self.store._record_successful_transfer(self.ctx, sent)
        found = self.store.automatic_versions(self.ctx)
        assert found is not None
        self.assertEqual({sent, newest}, set(found[1]))
        self.assertNotIn(between, found[1])

    def test_an_unreadable_record_or_label_file_keeps_everything(self):
        self._version("a")
        record = self.ctx.root / "remote-transfer.json"
        record.write_text("{", encoding="utf-8")
        self.assertIsNone(self.store.automatic_versions(self.ctx))
        record.unlink()
        with patch.object(self.store, "_labels", side_effect=PermissionError("held")):
            self.assertIsNone(self.store.automatic_versions(self.ctx))

    def test_each_version_a_sync_state_names_is_named(self):
        states = JsonSyncStateStore(self.root / "synchronization")
        self.assertEqual(set(), states.referenced_versions("w1"))
        states.save(
            "w1",
            "https://backup.example",
            "owner",
            {
                "baseSnapshotId": "base",
                "pending": {"snapshotId": "pending"},
                "pendingPull": {"snapshotId": "pull", "safetySnapshotId": "safety"},
            },
        )
        states.save("w2", "https://backup.example", "owner", {"baseSnapshotId": "other"})
        self.assertEqual({"base", "pending", "pull", "safety"}, states.referenced_versions("w1"))

    def test_a_sync_state_that_cannot_be_read_names_itself_for_every_world(self):
        states = JsonSyncStateStore(self.root / "synchronization")
        states.save("w2", "https://backup.example", "owner", {"baseSnapshotId": "other"})
        for content in ("{", "[]", '{"worldId": "w2"}'):
            with self.subTest(content=content):
                (states.root / "broken.json").write_text(content, encoding="utf-8")
                with self.assertRaisesRegex(UnreadableSyncState, "broken.json"):
                    states.referenced_versions("w1")


class PromotionTests(_Case):
    def _keep(self, message="", kind="manual"):
        return self.store.commit(self.ctx, message, False, kind=kind)

    def test_keep_version_without_a_name_keeps_the_automatic_one(self):
        version = self._version("a")
        self.assertFalse(self._keep()["created"])
        self.assertEqual([], self._periodic())
        self.assertEqual([version], [entry["id"] for entry in self.store.entries(self.ctx)])

    def test_keep_version_with_a_name_writes_it_again_under_that_name(self):
        version = self._version("a")
        self.assertTrue(self._keep("Erstes Kapitel fertig")["created"])
        automatic, named = self.store.entries(self.ctx)
        self.assertEqual(version, named["parent"])
        self.assertEqual(automatic["files"], named["files"])
        self.assertEqual("Erstes Kapitel fertig", named["message"])
        self.assertEqual([version], self._periodic())
        self.assertFalse(self._keep("Noch einmal")["created"])

    def test_each_protecting_write_keeps_it_under_its_own_kind(self):
        for kind in ("cloud-sync", "cloud-sync-conflict", "before-cloud-sync", "before-restore"):
            with self.subTest(kind=kind):
                version = self._version(kind)
                self.assertFalse(self._keep("Server name", kind)["created"])
                self.assertNotIn(version, self._periodic())
                self.assertEqual(kind, self.store.history(self.ctx)[0]["kind"])

    def test_another_automatic_write_of_the_same_leaves_it(self):
        version = self._version("a")
        self.assertFalse(self._keep("Writing backup", "periodic")["created"])
        self.assertEqual([version], self._periodic())

    def test_a_label_that_cannot_be_written_fails_the_write(self):
        self._version("a")
        with patch.object(self.store, "_append_label", side_effect=OSError("full")):
            with self.assertRaises(OSError):
                self._keep()


class InertTests(unittest.TestCase):
    """Removed with the part that makes periodic versions."""

    def test_nothing_makes_a_periodic_version_yet(self):
        asked = re.compile(r"""kind\s*=\s*["']periodic["']""")
        makers = [
            str(path)
            for path in (ROOT / "src").rglob("*.py")
            if asked.search(path.read_text(encoding="utf-8"))
        ]
        self.assertEqual([], makers)


if __name__ == "__main__":
    unittest.main()
