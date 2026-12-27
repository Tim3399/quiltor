"""What keeps thinning out from taking or losing anything it should not (T-233 review, D-867)."""

from __future__ import annotations

import ast
import json
import os
import shutil
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from typing import cast, get_args
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.application.backup_manifest import (
    BackupContractError,
    SnapshotKind,
    SnapshotManifest,
)
from quiltor.application.history import HistoryComparisonUnavailable, HistoryRevisionNotFound
from quiltor.delivery.http import routes
from quiltor.delivery.http.routes import backup as backup_routes
from quiltor.infrastructure.backup import snapshots
from quiltor.infrastructure.backup.pruning import LEVELS, Version, WorldVersions, fit, thin
from quiltor.infrastructure.persistence.world_locks import LOCK_FILE_NAME, world_key
from quiltor.infrastructure.platform.adapters import no_follow
from quiltor.infrastructure.platform.ports import ProcessLockTimeout
from tests.python.test_backup_snapshots import SnapshotStoreCase
from tests.python.test_damaged_world_recovery import _World
from tests.python.test_history_thinning_apply import RoutesHoldTheHistoryTests
from tests.python.test_process_locks import Helper

NOW = datetime(2030, 6, 1, 12, 0)


def age_blobs(ctx):
    for blob in (ctx.root / "blobs").rglob("*"):
        if blob.is_file():
            os.utime(blob, (0, 0))


class _Case(SnapshotStoreCase):
    def setUp(self):
        super().setUp()
        self.ctx = self._world("w1")

    def _version(self, text, kind: SnapshotKind = "periodic", message=None):
        self._write_chapter_row(self.ctx, "c", "Kapitel", text, 0)
        self._write(self.ctx, f"# Kapitel\n\n{text}")
        self.store.commit(self.ctx, text if message is None else message, False, kind=kind)
        return self.store.entries(self.ctx)[-1]["id"]

    def _apply(self, *gone, referenced=()):
        age_blobs(self.ctx)
        stamp = self.store.history_stamp(self.ctx, referenced)
        return self.store.apply_pruning(self.ctx, set(gone), stamp, referenced)

    def _ids(self):
        return [entry["id"] for entry in self.store.entries(self.ctx)]

    def _blobs(self):
        return {p.parent.name + p.name for p in (self.ctx.root / "blobs").rglob("*") if p.is_file()}

    def _labels(self):
        return self.ctx.root / "labels.jsonl"

    def _notes(self):
        path = self.ctx.root / "pruned.jsonl"
        return [json.loads(line)["id"] for line in path.read_text().splitlines()]


class UnreadableLabelTests(_Case):
    def test_every_write_that_keeps_a_version_fails_and_nothing_is_thinned_out(self):
        first = self._version("a")
        newest = self._version("b")
        keeping: list[tuple[SnapshotKind, str]] = [
            ("manual", ""),
            ("manual", "Abgabe"),
            ("before-restore", ""),
            ("cloud-sync", ""),
        ]
        for kind, message in keeping:
            with (
                self.subTest(kind=kind, message=message),
                patch.object(self.store, "_labels", side_effect=PermissionError("held")),
                self.assertRaises(PermissionError),
            ):
                self.store.commit(self.ctx, message, False, kind=kind)
        stamp = self.store.history_stamp(self.ctx)
        with patch.object(self.store, "_labels", side_effect=PermissionError("held")):
            self.assertFalse(self.store.apply_pruning(self.ctx, {first}, stamp))
        self.assertEqual([first, newest], self._ids())

    def test_a_long_line_and_a_kind_that_is_no_text_keep_their_version(self):
        long, odd, _ = [self._version(text) for text in "abc"]
        with self._labels().open("a", encoding="utf-8") as labels:
            labels.write(json.dumps({"id": long, "kind": "later", "why": "x" * 2000}) + "\n")
            labels.write(json.dumps({"id": odd, "kind": {"of": "a later build"}}) + "\n")
        found = self.store.automatic_versions(self.ctx)
        assert found is not None
        self.assertNotIn(long, [entry["id"] for entry in found[0]])
        self.assertNotIn(odd, [entry["id"] for entry in found[0]])


class OldHistoryTests(_Case):
    """A history as v3.26 wrote it, without labels or with the seven kinds it had."""

    def _thin_everything(self):
        age_blobs(self.ctx)
        entries, blobs = self._ids(), self._blobs()
        for level in range(len(LEVELS)):
            found = self.store.automatic_versions(self.ctx)
            assert found is not None
            listed = [
                Version(entry["id"], datetime.fromisoformat(entry["created"])) for entry in found[0]
            ]
            gone = thin(listed, found[1], NOW + timedelta(days=4000), level, most=0)
            self.assertEqual(set(), gone)
            # And asked for outright, past the plan: each of them is refused.
            for version in entries:
                self.assertFalse(self._apply(version))
        self.assertEqual((entries, blobs), (self._ids(), self._blobs()))

    def test_without_a_label_file_nothing_goes_under_any_level(self):
        for number in range(3):
            self._version(f"Writing backup 2026-01-0{number + 1} 10:00", kind="manual")
        self._labels().unlink()
        self._thin_everything()

    def test_with_the_seven_kinds_nothing_goes_under_any_level(self):
        for kind in get_args(SnapshotKind):
            if kind != "periodic":
                self._version(f"Stand {kind}", kind=cast(SnapshotKind, kind))
        self.assertEqual(7, len(self._ids()))
        self._thin_everything()


class RefusalTests(_Case):
    def test_a_version_that_is_not_automatic_or_is_protected_now_is_refused(self):
        kept = self._version("a", kind="manual")
        named, sent, newest = [self._version(text) for text in "bcd"]
        self.ctx = self.store.context(
            "w1",
            "https://backup.example",
            self.ctx.database,
            self.ctx.manuscripts,
            self.ctx.profiles,
        )
        self.store._record_successful_transfer(self.ctx, sent)
        before = self._ids()
        for version, referenced in ((kept, ()), (named, (named,)), (sent, ()), (newest, ())):
            with self.subTest(version=version[:8], referenced=bool(referenced)):
                self.assertFalse(self._apply(version, referenced=referenced))
        self.assertEqual(before, self._ids())
        self.assertTrue(self._apply(named))

    def test_what_changed_since_the_plan_besides_the_index_drops_it(self):
        first, _ = self._version("a"), self._version("b")
        transfers = self.ctx.root / "remote-transfer.json"
        for change in (
            lambda: self.store._append_label(self.ctx, first, "automatic"),
            lambda: transfers.write_text('{"format": "other"}', encoding="utf-8"),
        ):
            stamp = self.store.history_stamp(self.ctx)
            change()
            self.assertNotEqual(stamp, self.store.history_stamp(self.ctx))
        stamp = self.store.history_stamp(self.ctx)
        self.assertFalse(self.store.apply_pruning(self.ctx, {first}, stamp, {first}))

    def test_keeping_the_newest_without_a_name_labels_it_automatic_and_stops_a_plan(self):
        self._version("a")
        newest = self._version("b")
        stamp = self.store.history_stamp(self.ctx)
        self.store.commit(self.ctx, "", False)
        self.assertEqual("automatic", self.store._labels(self.ctx)[newest])
        self.assertFalse(self.store.apply_pruning(self.ctx, {newest}, stamp))

    def test_each_unusable_record_of_transfers_keeps_everything_and_each_endpoint_counts(self):
        sent, other, _ = [self._version(text) for text in "abc"]
        record = self.ctx.root / "remote-transfer.json"
        for payload in ('{"format": "newer", "transfers": {}}', "[]", '{"transfers": {}}'):
            record.write_text(payload, encoding="utf-8")
            self.assertIsNone(self.store.automatic_versions(self.ctx), payload)
        read = Path.read_bytes

        def held(path):
            if path == record:
                raise PermissionError("held")
            return read(path)

        with patch.object(Path, "read_bytes", held):
            self.assertIsNone(self.store.automatic_versions(self.ctx))
        record.unlink()
        for endpoint, version in (("https://one.example", sent), ("https://two.example", other)):
            ctx = self.store.context(
                "w1", endpoint, self.ctx.database, self.ctx.manuscripts, self.ctx.profiles
            )
            self.store._record_successful_transfer(ctx, version)
        found = self.store.automatic_versions(self.ctx)
        assert found is not None
        self.assertLessEqual({sent, other}, set(found[1]))


class OrderAndLeftoverTests(_Case):
    def test_a_blob_younger_than_an_hour_stays(self):
        first, _ = self._version("a"), self._version("b")
        orphan = self.ctx.root / "blobs" / "ab" / ("c" * 62)
        orphan.parent.mkdir(exist_ok=True)
        age_blobs(self.ctx)
        orphan.write_bytes(b"of a writer that does not hold the history")
        stamp = self.store.history_stamp(self.ctx)
        self.assertTrue(self.store.apply_pruning(self.ctx, {first}, stamp))
        self.assertTrue(orphan.exists())
        os.utime(orphan, (0, 0))
        self.assertFalse(self._apply())
        self.assertFalse(orphan.exists())

    def test_the_folder_is_synced_after_the_new_index_and_before_any_file_goes(self):
        first, _ = self._version("a"), self._version("b")
        done: list[str] = []

        def noting(name, original):
            def run(folder, *args, **kwargs):
                done.append(f"put {args[0]}" if name == "put" else name)
                return original(folder, *args, **kwargs)

            return run

        with (
            patch.object(no_follow._Directory, "put", noting("put", no_follow._Directory.put)),
            patch.object(
                no_follow._Directory, "remove", noting("remove", no_follow._Directory.remove)
            ),
            patch.object(
                no_follow.DescriptorDirectory,
                "sync",
                noting("sync", no_follow.DescriptorDirectory.sync),
            ),
            patch.object(
                no_follow.PathDirectory, "sync", noting("sync", no_follow.PathDirectory.sync)
            ),
        ):
            self.assertTrue(self._apply(first))
        self.assertLess(done.index("put index.jsonl"), done.index("sync"))
        self.assertLess(done.index("sync"), done.index("remove"))

    def test_a_run_without_new_versions_finishes_what_a_stop_left(self):
        first, _ = self._version("a"), self._version("b")
        put = no_follow._Directory.put

        def refused(folder, name, payload, **kwargs):
            if name == "labels.jsonl":
                raise OSError("refused")
            return put(folder, name, payload, **kwargs)

        with patch.object(no_follow._Directory, "put", refused), self.assertRaises(OSError):
            self._apply(first)
        self.assertIn(first, self._labels().read_text())
        left = len(self._blobs())
        self.assertFalse(self._apply())
        self.assertNotIn(first, self._labels().read_text())
        self.assertLess(len(self._blobs()), left)

    def test_a_note_no_version_leads_to_is_dropped_and_a_torn_one_does_no_harm(self):
        first, middle, _ = [self._version(text) for text in "abc"]
        (self.ctx.root / "pruned.jsonl").write_text(
            json.dumps({"id": "f" * 64, "parent": ""}) + '\n{"id": "to', encoding="utf-8"
        )
        self.assertEqual(3, len(self.store.history(self.ctx)))
        self.assertTrue(self._apply(middle))
        self.assertEqual([middle], self._notes())
        self.assertEqual(first, self.store.pruned_parents(self.ctx)[middle])

    @unittest.skipIf(os.name == "nt", "Windows has no descriptor to hold a folder by")
    def test_a_link_put_in_place_of_a_shard_gets_nothing_removed(self):
        first, _ = self._version("a"), self._version("b")
        orphan = self.ctx.root / "blobs" / "ab" / ("c" * 62)
        orphan.parent.mkdir(exist_ok=True)
        orphan.write_bytes(b"mine")
        foreign = self.root / "foreign"
        foreign.mkdir()
        (foreign / orphan.name).write_bytes(b"another account's")
        os.utime(foreign / orphan.name, (0, 0))
        names = no_follow.DescriptorDirectory.names

        def swapped(folder):
            found = names(folder)
            if orphan.name in found and not orphan.parent.is_symlink():
                shutil.move(orphan.parent, self.root / "moved")
                orphan.parent.symlink_to(foreign, target_is_directory=True)
            return found

        with (
            patch.object(no_follow.DescriptorDirectory, "names", swapped),
            self.assertRaises((OSError, BackupContractError)),
        ):
            self._apply(first)
        self.assertTrue((foreign / orphan.name).exists())


class ReadingTests(_Case):
    def test_a_parent_that_is_nowhere_is_not_compared_with_nothing(self):
        _, second = self._version("eins", "manual"), self._version("zwei", "manual")
        index = self.ctx.root / "index.jsonl"
        index.write_text(index.read_text().splitlines(keepends=True)[1], encoding="utf-8")
        with self.assertRaises(HistoryComparisonUnavailable):
            self.store.diff(self.ctx, second)

    def test_a_chain_of_two_thinned_versions_is_followed_in_one_run_and_in_two(self):
        for runs in (1, 2):
            with self.subTest(runs=runs):
                self.ctx = self._world(f"chain{runs}")
                first, one, two, last = [
                    self._version(text) for text in (f"eins{runs}", "zwei", "drei", "vier")
                ]
                self.assertNotEqual(first, last)
                if runs == 1:
                    self._apply(one, two)
                else:
                    self._apply(one)
                    self._apply(two)
                self.assertIn(f"eins{runs}", self.store.diff(self.ctx, last)["diff"])

    def test_a_parent_thinned_out_under_a_reader_of_the_next_is_gone_not_damaged(self):
        first, second = self._version("eins"), self._version("zwei")
        diff = self.store.diff_inputs(self.ctx, second)
        comparison = self.store.chapter_comparison_inputs(self.ctx, second)
        self._apply(first)
        for read in (
            lambda: self.store.render_diff(self.ctx, diff),
            lambda: self.store.render_chapter_comparison(self.ctx, comparison, "c"),
        ):
            with self.assertRaises(HistoryRevisionNotFound):
                read()

    def test_a_history_removed_under_a_reader_is_not_answered_as_a_missing_version(self):
        first = self._version("eins")
        diff = self.store.diff_inputs(self.ctx, first)
        shutil.rmtree(self.ctx.root)
        with self.assertRaises(BackupContractError):
            self.store.render_diff(self.ctx, diff)


class AllowanceTests(unittest.TestCase):
    @staticmethod
    def _world(name, ages, size, protected=()):
        listed = [
            Version(f"{name}{n}", NOW - timedelta(days=age), frozenset({f"{name}{n}"}))
            for n, age in enumerate(ages)
        ]
        sizes = {f"{name}{n}": size for n in range(len(listed))}
        return WorldVersions(name, listed, sizes, frozenset(protected))

    def test_protected_versions_over_the_allowance_leave_the_others_their_normal_thinning(self):
        maps = [self._world(name, (1,), 25, {f"{name}0"}) for name in "abcdef"]
        novel = self._world("n", [age for age in range(20, 0, -1) for _ in range(4)], 1)
        removed, used = fit([*maps, novel], 140, NOW)
        self.assertEqual(fit([novel], 10_000, NOW)[0]["n"], removed["n"])
        self.assertGreater(used, 140)

    def test_the_edges_of_the_tiers(self):
        def gone(*ages, level=0):
            listed = [
                Version(f"v{n}", NOW - timedelta(days=age, hours=hour))
                for n, (age, hour) in enumerate(ages)
            ]
            return thin(listed, (), NOW, level)

        # Two of one day: both stay below 7 days, one from 7 days on.
        self.assertEqual(set(), gone((6, 1), (6, 0)))
        self.assertEqual({"v0"}, gone((7, 1), (7, 0)))
        # Two days of one week: both stay at 29 days, one at 30.
        monday = next(a for a in range(29, 40) if (NOW - timedelta(days=a)).weekday() == 1)
        self.assertEqual(set(), gone((29, 0), (28, 0)))
        self.assertEqual({"v0"}, gone((monday, 0), (monday - 1, 0)))
        # Two weeks of one month: both stay at 364 days, one from a year on.
        self.assertEqual(set(), gone((364, 0), (355, 0)))
        self.assertEqual({"v0"}, gone((381, 0), (372, 0)))

    def test_no_more_than_200_versions_stay(self):
        def left(count):
            listed = [Version(f"v{n}", NOW) for n in range(count)]
            return count - len(thin(listed, (), NOW))

        self.assertEqual([199, 200, 200], [left(199), left(200), left(201)])

    def test_each_level_thins_as_its_table_says(self):
        ages = (400, 399, 200, 199, 40, 39, 12, 11, 5, 5, 3, 3, 0, 0)
        listed = [
            Version(f"v{n}", NOW - timedelta(days=age, hours=13 - n)) for n, age in enumerate(ages)
        ]
        counts = [len(listed) - len(thin(listed, (), NOW, level)) for level in range(len(LEVELS))]
        self.assertEqual(sorted(counts, reverse=True), counts)
        self.assertEqual(
            [(7, 30, 365), (1, 30, 365), (1, 7, 365), (1, 1, 365), (1, 1, 30)],
            [(tiers.every, tiers.daily, tiers.weekly) for tiers in LEVELS],
        )

    def test_the_largest_is_chosen_anew_and_takes_one_level_at_a_time(self):
        two = [self._world(name, (3, 3, 2, 2), 10) for name in "ab"]
        removed, used = fit(two, 60, NOW)
        self.assertEqual([2, 0], sorted((len(gone) for gone in removed.values()), reverse=True))
        self.assertEqual(60, used)
        removed, used = fit(two, 40, NOW)
        self.assertEqual([2, 2], [len(removed["a"]), len(removed["b"])])


def _listed(entries: list[SnapshotManifest]) -> list[str]:
    return [entry["id"] for entry in entries]


class ListCapTests(_Case):
    def test_the_list_shows_no_more_automatic_versions_than_its_cap(self):
        named = self._version("benannt", "manual")
        with patch.object(snapshots, "_LISTED_PERIODIC", 3):
            for number in range(5):
                self._version(f"Stand {number}")
            listed = self.store.history(self.ctx)
        self.assertEqual(4, len(listed))
        self.assertEqual(named, listed[-1]["hash"])


class RoutesUnderThinningTests(_World, unittest.TestCase):
    data: Path
    setUp = RoutesHoldTheHistoryTests.setUp

    def test_a_restore_waits_for_a_thinning_of_another_process(self):
        self.server.json("POST", "/api/backup", {"worldId": self.world})
        helper = Helper(
            self.data / LOCK_FILE_NAME, world_key(f"history:{self.world}"), shared=False
        )
        self.addCleanup(helper.kill)
        for path, body in (
            (f"/api/history/restore?world={self.world}", {"id": "0" * 64}),
            ("/api/backups/restore", {"worldId": self.world, "name": "x"}),
        ):
            with self.subTest(path=path):
                status, answer, _ = self.server.json("POST", path, body)
                self.assertEqual(
                    (503, "storage.locked"), (status, answer.get("error", {}).get("code"))
                )

    def test_a_comparison_without_anything_left_has_its_own_answer(self):
        self.server.json("POST", "/api/backup", {"worldId": self.world})
        [index] = (self.data / "history" / self.world).glob("index.jsonl")
        entry = json.loads(index.read_text().splitlines()[-1])
        with patch.object(
            snapshots.SnapshotStore,
            "diff_inputs",
            side_effect=HistoryComparisonUnavailable(params={"operation": "diff"}),
        ):
            status, answer, _ = self.server.json(
                "GET", f"/api/history/diff?world={self.world}&ref={entry['id']}"
            )
        self.assertEqual((404, "history.comparison_unavailable"), (status, answer["error"]["code"]))


class RemoteRestoreLabelTests(unittest.TestCase):
    """The version is restored by the time its label is asked for."""

    def test_a_history_that_stays_busy_costs_the_label_not_the_answer(self):
        app, handler, request = MagicMock(), MagicMock(), MagicMock()
        handler._read_json_body.return_value = {"worldId": "w1", "snapshotId": "a"}

        def restored_one(*_args, restored, **_kwargs):
            restored.append((MagicMock(), {}))
            return {"ok": True}

        app.backups.restore_remote.side_effect = restored_one
        app.backups.adopt_remote_label.side_effect = ProcessLockTimeout()
        backup_routes.restore_from_endpoint(handler, request, app)
        handler.send_json.assert_called_once_with({"ok": True})
        app.forget_world_damage.assert_called_once_with("w1")


class EveryHistoryWriterHoldsItTests(unittest.TestCase):
    """The routes that reach the endpoint first are read rather than driven."""

    def test_each_route_that_writes_a_history_takes_its_history_lock(self):
        writers = {
            "backup.py": {"snapshot", "restore_from_endpoint", "restore_local", "_world_locks"},
            "history.py": {"restore"},
            "synchronization.py": {"sync_status", "synchronize"},
        }
        for name, expected in writers.items():
            tree = ast.parse((Path(routes.__file__).parent / name).read_text(encoding="utf-8"))
            holding = {
                function.name
                for function in ast.walk(tree)
                if isinstance(function, ast.FunctionDef)
                and any(
                    isinstance(node, ast.Attribute) and node.attr == "history_lock"
                    for node in ast.walk(function)
                )
            }
            with self.subTest(file=name):
                self.assertEqual(holding, expected)


if __name__ == "__main__":
    unittest.main()
