"""Behavioral tests for manual synchronization over immutable snapshots."""

from __future__ import annotations

import json
import os
import tempfile
import threading
import unittest
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Literal, cast
from unittest.mock import ANY, MagicMock, patch

import _isolation  # noqa: F401

from quiltor.application.backup_manifest import SyncHead
from quiltor.application.backups import BackupAuthorization, CopyCheck, WorldBackupContext
from quiltor.application.backups.errors import (
    BackupServerAnswer,
    BackupServerFailed,
    BackupServerRefusedSignIn,
    RestoreTargetChanged,
)
from quiltor.application.backups.types import RemoteAccount
from quiltor.application.errors import WorldDamaged
from quiltor.application.place_maps import UNREFERENCED_GRACE
from quiltor.application.synchronization import (
    SyncConflict,
    SyncGatewayFailure,
    SynchronizationUseCases,
)
from quiltor.application.worlds import WorldRepository
from quiltor.domain.story_world.place_map_image import identify
from quiltor.infrastructure.backup import remote as remote_transport
from quiltor.infrastructure.backup.adapters import HttpRemoteBackupGateway
from quiltor.infrastructure.backup.snapshots import SnapshotStore
from quiltor.infrastructure.backup.sync_state import JsonSyncStateStore
from quiltor.infrastructure.persistence.adapters.documents import SQLiteDocumentRepository
from quiltor.infrastructure.persistence.sqlite import place_map_images, revisions, schema
from quiltor.infrastructure.persistence.sqlite.connection import connection
from tests.python.fake_issuer import FakeIssuer
from tests.python.module_loader import load_module_from_path

REFERENCE_SERVER = Path(__file__).resolve().parents[2] / "services" / "backup-server" / "server.py"

MAP_IMAGE = (
    Path(__file__).resolve().parents[2] / "distribution/assets/icons/icon.iconset/icon_128x128.png"
).read_bytes()


class _Worlds:
    # Set by each test after construction.
    database: Path
    context: WorldBackupContext

    def open(self, world_id, owner_sub):
        del world_id, owner_sub
        context = self.context
        return SimpleNamespace(
            summary=SimpleNamespace(
                backup_url=context.endpoint_url,
                title=context.title,
            ),
            paths=SimpleNamespace(
                documents=SimpleNamespace(
                    database=context.database,
                    manuscript_mirrors=context.manuscripts,
                    story_world_mirrors=context.profiles,
                )
            ),
        )

    def finalize_restore(self, world_id, owner_sub, previous_revisions):
        del world_id, owner_sub
        revisions.advance_restore_revisions(previous_revisions, db_path=self.database)

    def prepare_restore(
        self,
        staged,
        owner_sub,
        previous_revisions,
        restore_id,
        target,
        request=None,
        *,
        older_state=True,
        keep_writing_days=False,
    ):
        # Sync compares the world with the cloud afterwards (T-204).
        assert not keep_writing_days
        del owner_sub
        revisions.advance_restore_revisions(
            previous_revisions, db_path=staged, older_state=older_state
        )
        with connection(staged) as database:
            database.execute(
                "INSERT OR REPLACE INTO meta(key,value) VALUES('restore_id',?)", (restore_id,)
            )

    def check_restore_target(self, database, owner_sub, previous_revisions, request=None):
        del database, owner_sub, previous_revisions, request

    def is_restored(self, world_id, restore_id):
        del world_id
        with connection(self.database) as database:
            row = database.execute("SELECT value FROM meta WHERE key='restore_id'").fetchone()
        return bool(row) and row[0] == restore_id

    def refresh_mirrors(self, world_id):
        del world_id
        return True


class _Remote:
    def __init__(self):
        self.blobs = {}
        self.snapshots_by_world = {}
        self.heads: dict[str, SyncHead] = {}
        self.access: Literal["read-write", "read-only"] = "read-write"
        self.account_id = "account-a"
        self.lose_next_cas_response = False
        self.on_push: Callable[[], None] | None = None
        self.on_fetch: Callable[[], None] | None = None
        self.labels: dict[str, str] = {}

    def put_label(self, context, snapshot_id, kind, authorization):
        del context, authorization
        self.labels.setdefault(snapshot_id, kind)

    def label(self, context, snapshot_id, authorization):
        del context, authorization
        if snapshot_id not in self.labels:
            raise BackupServerAnswer("Backup endpoint rejected the request (404).")
        return self.labels[snapshot_id]

    def default_endpoint(self):
        return "http://127.0.0.1:9911"

    def account(self, endpoint, authorization) -> RemoteAccount:
        del endpoint, authorization
        return {
            "accountId": self.account_id,
            "access": self.access,
            "usedBytes": sum(len(value) for value in self.blobs.values()),
            "limitBytes": None,
            "deleteAfter": None,
        }

    def push(self, context, entry, read_blob, authorization):
        del authorization
        for record in entry["files"].values():
            digest = record["sha256"] if isinstance(record, dict) else record
            self.blobs[digest] = read_blob(digest)
        self.snapshots_by_world.setdefault(context.root.name, {})[entry["id"]] = entry
        if self.on_push is not None:
            callback, self.on_push = self.on_push, None
            callback()

    def worlds(self, endpoint, authorization):
        del endpoint, authorization
        return []

    def snapshots(self, context, authorization):
        del authorization
        return list(self.snapshots_by_world.get(context.root.name, {}).values())

    def fetch_blob(self, context, digest, authorization):
        del context, authorization
        if self.on_fetch is not None:
            callback, self.on_fetch = self.on_fetch, None
            callback()
        return self.blobs[digest]

    def sync_head(self, context, authorization) -> SyncHead:
        del authorization
        return self.heads.get(context.root.name, {"generation": 0, "snapshotId": None}).copy()

    def compare_and_set_head(
        self, context, expected_generation, snapshot_id, authorization
    ) -> SyncHead:
        del authorization
        current = self.sync_head(context, None)
        if current["snapshotId"] == snapshot_id:
            return current
        if current["generation"] != expected_generation:
            raise SyncGatewayFailure("sync.conflict", status=409, head=current)
        updated: SyncHead = {"generation": expected_generation + 1, "snapshotId": snapshot_id}
        self.heads[context.root.name] = updated
        if self.lose_next_cas_response:
            self.lose_next_cas_response = False
            raise SyncGatewayFailure("sync.unavailable", status=502)
        return updated.copy()


class _FailingState:
    def load(self, world_id, endpoint, account_id):
        del world_id, endpoint, account_id

    def of_world(self, world_id):
        del world_id
        return []

    def save(self, world_id, endpoint, account_id, state):
        del world_id, endpoint, account_id, state
        raise OSError("state store unavailable")


class _FailingFinalSaveState:
    def __init__(self, delegate):
        self.delegate = delegate
        self.saves = 0

    def load(self, world_id, endpoint, account_id):
        return self.delegate.load(world_id, endpoint, account_id)

    def of_world(self, world_id):
        return self.delegate.of_world(world_id)

    def save(self, world_id, endpoint, account_id, state):
        self.saves += 1
        if self.saves == 2:
            raise OSError("final baseline unavailable")
        self.delegate.save(world_id, endpoint, account_id, state)


class _FailingPrepareWorlds(_Worlds):
    def prepare_restore(
        self,
        staged,
        owner_sub,
        previous_revisions,
        restore_id,
        target,
        request=None,
        *,
        older_state=True,
        keep_writing_days=False,
    ):
        del (
            keep_writing_days,
            staged,
            owner_sub,
            previous_revisions,
            restore_id,
            target,
            request,
            older_state,
        )
        raise OSError("prepare failed")


class _BusyWorlds(_Worlds):
    """Somebody changed the world after it was kept as a version."""

    changed: Callable[[], None]

    def check_restore_target(self, database, owner_sub, previous_revisions, request=None):
        del database, owner_sub
        if previous_revisions is not None:
            self.changed()
            raise RestoreTargetChanged()


class CloudSyncApplicationTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        # Production data roots are canonical before they reach snapshot safety checks.
        # Match that behavior when macOS places temporary directories below the /var
        # symlink to /private/var.
        self.root = Path(self.temporary.name).resolve()
        self.remote = _Remote()
        self.documents = SQLiteDocumentRepository()
        self.authorization = BackupAuthorization(self.remote.default_endpoint(), "token")
        self.world_id = "0123456789abcdef0123456789abcdef"
        self.devices = {}
        for name in ("a", "b"):
            base = self.root / name
            database = base / "world.sqlite3"
            schema.initialize(database)
            context = WorldBackupContext(
                root=base / "history" / self.world_id,
                database=database,
                manuscripts=base / "manuscripts",
                profiles=base / "profiles",
                endpoint_url=self.remote.default_endpoint(),
                title="Novel",
            )
            worlds = _Worlds()
            worlds.database = database
            worlds.context = context
            history = SnapshotStore(base / "history", self.remote)
            sync = SynchronizationUseCases(
                cast(WorldRepository, worlds),
                self.documents,
                history,
                self.remote,
                JsonSyncStateStore(base / "sync"),
            )
            self.devices[name] = (context, sync)
        self._save("a", "Original")

    def tearDown(self):
        self.temporary.cleanup()

    def _save(self, device, body, *, chapters=True, **settings):
        context, _ = self.devices[device]
        state = {
            "chapters": (
                [{"id": "chapter-1", "title": "Chapter", "body": body, "note": "Note"}]
                if chapters
                else []
            ),
            **settings,
        }
        self.documents.save("manuscript", state, None, context.database)

    def _sync(self, device, action="sync", **kwargs):
        context, service = self.devices[device]
        return service.synchronize(context, "owner", self.authorization, action, **kwargs)

    def test_initial_push_and_explicit_fresh_device_pull_link_both_devices(self):
        pushed = self._sync("a")
        self.assertEqual(pushed["state"], "synced")

        context_b, service_b = self.devices["b"]
        unlinked = service_b.status(context_b, "owner", self.authorization)
        self.assertEqual(unlinked["state"], "unlinked")
        revision_before = self.documents.revision("manuscript", context_b.database)
        pulled = self._sync(
            "b",
            "use-remote",
            expected_generation=unlinked["remote"]["generation"],
            expected_local_fingerprint=unlinked["localFingerprint"],
        )

        self.assertTrue(pulled["reloadRequired"])
        self.assertEqual(pulled["state"], "synced")
        self.assertEqual(
            self.documents.load("manuscript", context_b.database)["chapters"][0]["body"],
            "Original",
        )
        self.assertGreater(
            self.documents.revision("manuscript", context_b.database), revision_before
        )

    def test_the_settings_and_word_lists_of_the_writing_checks_reach_the_other_device(self):
        settings = {
            "grammarGroupsOff": ["punctuation"],
            "styleGroupsOff": ["passive"],
            "styleThresholds": {"longSentence": 30},
            "styleWords": ["plötzlich"],
            "styleIgnoredWords": ["eben", "nun ja"],
        }
        self._save("a", "Original", **settings)
        self._sync("a")
        self._link("b")
        loaded = self.documents.load("manuscript", self.devices["b"][0].database)
        self.assertEqual({key: loaded.get(key) for key in settings}, settings)

    def _link(self, device):
        """The first take-over of the cloud's copy on a device that has a world of its own."""
        context, service = self.devices[device]
        shown = service.status(context, "owner", self.authorization)
        self._sync(
            device,
            "use-remote",
            expected_generation=shown["remote"]["generation"],
            expected_local_fingerprint=shown["localFingerprint"],
        )

    def _unused_images(self, device):
        now = datetime.now(UTC)
        return place_map_images.unreferenced(
            self.devices[device][0].database, since=now - UNREFERENCED_GRACE, now=now
        )

    def test_devices_that_take_turns_do_not_start_the_time_of_unused_images_anew(self):
        """D-803: each pulls the other's change more often than every 30 days."""
        database = self.devices["a"][0].database
        image = place_map_images.store(MAP_IMAGE, identify(MAP_IMAGE), database).id
        long_ago = (datetime.now(UTC) - timedelta(days=40)).isoformat()

        def set_meta(device, key):
            with connection(self.devices[device][0].database) as opened:
                opened.execute(
                    "INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)", (key, long_ago)
                )

        with connection(database) as opened:
            opened.execute("UPDATE place_map_images SET created_at=?", (long_ago,))
        set_meta("a", "map_images_watched_since")
        self.assertEqual(self._unused_images("a"), {image})
        self._sync("a")
        self._link("b")
        self.assertEqual(self._unused_images("b"), set(), "settling a difference starts it anew")
        set_meta("b", "last_restore_at")  # 40 days later
        for writer, reader in (("a", "b"), ("b", "a")):
            with self.subTest(reader=reader):
                self._save(writer, f"Written on {writer}")
                self._sync(writer)
                self.assertTrue(self._sync(reader)["reloadRequired"])
                self.assertEqual(self._unused_images(reader), {image})

    def _push_a_labelled_version(self):
        """A version of device a that a person named like a generated one."""
        context, service = self.devices["a"]
        context.manuscripts.mkdir(parents=True, exist_ok=True)
        (context.manuscripts / "01 - Chapter.md").write_text("Original", encoding="utf-8")
        service._history.commit(context, 'Chapter "Chapter" edited', False)
        self._sync("a")
        entry = service._history.entries(context)[-1]
        self.assertEqual("manual", service._history.history(context)[0]["kind"])
        return entry["id"]

    def _kind_on_b(self, snapshot_id):
        context, service = self.devices["b"]
        return next(
            item["kind"]
            for item in service._history.history(context)
            if item["hash"] == snapshot_id
        )

    def _pull_on_b(self):
        context, service = self.devices["b"]
        status = service.status(context, "owner", self.authorization)
        self._sync(
            "b",
            "use-remote",
            expected_generation=status["remote"]["generation"],
            expected_local_fingerprint=status["localFingerprint"],
        )

    def test_the_second_device_reads_a_pulled_version_as_the_first_does(self):
        snapshot_id = self._push_a_labelled_version()
        self._pull_on_b()
        self.assertEqual("manual", self._kind_on_b(snapshot_id))

    def test_an_endpoint_without_labels_still_gives_the_version(self):
        snapshot_id = self._push_a_labelled_version()
        self.remote.labels.clear()
        self._pull_on_b()
        self.assertEqual("changes", self._kind_on_b(snapshot_id))

    def test_no_generated_kind_is_taken_from_the_endpoint(self):
        snapshot_id = self._push_a_labelled_version()
        self.remote.labels[snapshot_id] = "automatic"
        self._pull_on_b()
        self.assertEqual("changes", self._kind_on_b(snapshot_id))
        context, service = self.devices["b"]
        self.assertNotIn(snapshot_id, service._history._labels(context))

    def test_a_label_of_this_device_is_not_replaced(self):
        snapshot_id = self._push_a_labelled_version()
        self._pull_on_b()
        context, service = self.devices["b"]
        entry = next(e for e in service._history.entries(context) if e["id"] == snapshot_id)
        before = service._history._labels_path(context).read_bytes()
        service._history.adopt_label(context, entry, "manual")
        self.assertEqual(before, service._history._labels_path(context).read_bytes())
        # A different label of this device's own stays as well.
        service._history._append_label(context, snapshot_id, "automatic")
        service._history.adopt_label(context, entry, "manual")
        self.assertEqual("automatic", service._history._labels(context).get(snapshot_id))

    def test_an_outstanding_label_goes_with_the_next_push(self):
        # As after a push by a Quiltor without labels, or with the endpoint gone for a moment.
        unreachable = SyncGatewayFailure("sync.unavailable", status=502)
        with patch.object(self.remote, "put_label", side_effect=unreachable):
            snapshot_id = self._push_a_labelled_version()
        self.assertEqual({}, self.remote.labels)
        self._save("a", "Weiter")
        self._sync("a")
        self.assertEqual({snapshot_id: "manual"}, self.remote.labels)

    def test_a_label_stays_due_until_the_endpoint_answers_about_it(self):
        failures = {
            "not reached": SyncGatewayFailure("sync.unavailable", status=502),
            "sign-in": BackupServerRefusedSignIn("401"),
            "429, 503 or no code": BackupServerFailed(params={"operation": "label"}),
            "nothing usable": BackupServerAnswer("an answer of the wrong shape"),
        }
        snapshot_id = None
        for number, (kind, failure) in enumerate(failures.items()):
            with (
                self.subTest(kind=kind),
                patch.object(self.remote, "put_label", side_effect=failure) as sent,
            ):
                if snapshot_id is None:
                    snapshot_id = self._push_a_labelled_version()
                self._save("a", f"Stand {number}")
                self._sync("a")
                sent.assert_any_call(ANY, snapshot_id, "manual", ANY)
        self._save("a", "Zuletzt")
        self._sync("a")
        assert snapshot_id is not None
        self.assertEqual("manual", self.remote.labels[snapshot_id])

    def test_an_unreached_endpoint_or_a_refused_sign_in_ends_the_round(self):
        context, service = self.devices["a"]
        context.manuscripts.mkdir(parents=True, exist_ok=True)
        for failure in (
            SyncGatewayFailure("sync.unavailable", status=502),
            BackupServerRefusedSignIn("401"),
        ):
            with self.subTest(failure=type(failure).__name__):
                with patch.object(self.remote, "put_label", side_effect=failure) as sent:
                    for number in (1, 2):
                        chapter = context.manuscripts / "01 - Chapter.md"
                        chapter.write_text(f"{type(failure).__name__} {number}", encoding="utf-8")
                        service._history.commit(context, 'Chapter "Chapter" edited', False)
                    self._save("a", type(failure).__name__)
                    self._sync("a")
                self.assertEqual(1, sent.call_count)

    def test_an_endpoint_is_asked_once_a_push_unless_only_one_label_is_at_fault(self):
        context, service = self.devices["a"]
        context.manuscripts.mkdir(parents=True, exist_ok=True)
        with patch.object(self.remote, "put_label") as unanswered:
            unanswered.side_effect = SyncGatewayFailure("sync.unavailable", status=502)
            for number in (1, 2):
                chapter = context.manuscripts / "01 - Chapter.md"
                chapter.write_text(f"Due {number}", encoding="utf-8")
                service._history.commit(context, 'Chapter "Chapter" edited', False)
            self._save("a", "First")
            self._sync("a")
        for status, asked in ((404, 1), (429, 1), (500, 2)):
            with self.subTest(status=status):
                failure = BackupServerFailed(params={"operation": "label"})
                failure.status = status
                with patch.object(self.remote, "put_label", side_effect=failure) as sent:
                    self._save("a", f"Then {status}")
                    self._sync("a")
                self.assertEqual(asked, sent.call_count)
        # The 500 answered nothing: both labels go with the next push.
        with patch.object(self.remote, "put_label") as sent:
            self._save("a", "Working again")
            self._sync("a")
        self.assertEqual(2, sent.call_count)

    def test_a_refusal_by_name_is_not_asked_about_again(self):
        for code in ("sync.label_unknown_version", "sync.label_refused"):
            with self.subTest(code=code):
                refusal = SyncGatewayFailure(code, status=404)
                with patch.object(self.remote, "put_label", side_effect=refusal):
                    snapshot_id = self._push_a_labelled_version()
                self._save("a", f"Nach {code}")
                with patch.object(self.remote, "put_label") as sent:
                    self._sync("a")
                self.assertNotIn(snapshot_id, [call.args[1] for call in sent.call_args_list])
                self.tearDown()
                self.setUp()

    def test_no_label_is_asked_for_where_the_name_says_who_typed_it(self):
        context, service = self.devices["a"]
        context.manuscripts.mkdir(parents=True, exist_ok=True)
        service._history.commit(context, "Fassung 2", False)
        self._sync("a")
        with patch.object(self.remote, "label") as asked:
            self._pull_on_b()
        for call in asked.call_args_list:
            self.assertNotEqual(service._history.entries(context)[0]["id"], call.args[1])

    def _state_of(self, device):
        context, _ = self.devices[device]
        base = context.database.parent
        return (
            {
                path: path.read_bytes()
                for path in base.rglob("*")
                if path.is_file() and not path.name.endswith(("-wal", "-shm"))
            },
            dict(self.remote.blobs),
            json.dumps(self.remote.heads, sort_keys=True),
            json.dumps(self.remote.snapshots_by_world, sort_keys=True),
        )

    def test_a_damaged_world_is_neither_pulled_over_nor_uploaded_nor_kept_as_a_conflict(self):
        """F-439-1: refused in every direction, and nothing changes anywhere."""
        self.test_initial_push_and_explicit_fresh_device_pull_link_both_devices()
        context, service = self.devices["b"]

        def attempt(*, remote_edit, local_edit, action):
            if remote_edit:
                self._save("a", f"Remote {action}")
                self._sync("a")
            if local_edit:
                self._save("b", f"Local {action}")
            with connection(context.database) as opened:
                opened.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            healthy = service._history
            service._history = SnapshotStore(
                context.root.parent,
                self.remote,
                check_copy=lambda _path: CopyCheck("damaged", "quick_check"),
            )
            before = self._state_of("b")
            with self.assertRaises(WorldDamaged):
                self._sync("b", action)
            self.assertEqual(self._state_of("b"), before)
            service._history = healthy

        attempt(remote_edit=False, local_edit=True, action="sync")  # upload
        attempt(remote_edit=True, local_edit=True, action="sync")  # conflict
        self._sync("a")
        status = service.status(context, "owner", self.authorization)
        service._history = SnapshotStore(
            context.root.parent,
            self.remote,
            check_copy=lambda _path: CopyCheck("damaged", "quick_check"),
        )
        before = self._state_of("b")
        with self.assertRaises(WorldDamaged):  # pull
            self._sync(
                "b",
                "use-remote",
                expected_generation=status["remote"]["generation"],
                expected_local_fingerprint=status["localFingerprint"],
            )
        self.assertEqual(self._state_of("b"), before)

    def test_remote_validation_canonicalizes_its_trusted_temporary_root(self):
        context, service = self.devices["a"]
        aliased_root = self.root / "staging-parent" / ".." / "staging"
        captured = None

        def stop_after_context(staging, entry, fetch):
            nonlocal captured
            del entry, fetch
            captured = staging
            raise RuntimeError("context captured")

        service._history.restore = stop_after_context
        temporary = MagicMock()
        temporary.__enter__.return_value = str(aliased_root)
        with (
            patch.object(service._history, "world_copy_staging", return_value=temporary),
            self.assertRaisesRegex(RuntimeError, "context captured"),
        ):
            service._validated_remote_documents(context, {"title": "Remote"}, self.authorization)

        assert captured is not None
        self.assertEqual(captured.root.parent.parent, aliased_root.resolve())

    def test_offline_delete_and_edit_conflict_without_resurrecting_or_mutating(self):
        self.test_initial_push_and_explicit_fresh_device_pull_link_both_devices()
        self._save("a", "", chapters=False)
        self._sync("a")
        self._save("b", "Edited offline")
        before = self.documents.load("manuscript", self.devices["b"][0].database)

        status = self.devices["b"][1].status(self.devices["b"][0], "owner", self.authorization)

        self.assertEqual(status["state"], "conflict")
        self.assertEqual(self.documents.load("manuscript", self.devices["b"][0].database), before)
        history = SnapshotStore(self.devices["b"][0].root.parent, self.remote)
        self.assertEqual(
            history.entries(self.devices["b"][0])[-1]["message"],
            "Cloud sync conflict (local)",
        )

    def test_an_unreadable_sync_state_stops_the_sync_and_stays_as_it_is(self):
        """T-523: it was taken for "never synchronized", which hid the conflict."""
        self.test_initial_push_and_explicit_fresh_device_pull_link_both_devices()
        self._save("a", "Remote")
        self._sync("a")
        self._save("b", "Local")
        context, service = self.devices["b"]
        states = context.database.parent / "sync"
        before = {path.name: path.read_bytes() for path in states.iterdir()}
        real = Path.read_bytes

        def held(path):
            if path.parent == states:
                raise PermissionError(13, "held")
            return real(path)

        with patch.object(Path, "read_bytes", held):
            with self.assertRaises(PermissionError):
                service.status(context, "owner", self.authorization)
            with self.assertRaises(PermissionError):
                self._sync("b")
        self.assertEqual({path.name: path.read_bytes() for path in states.iterdir()}, before)
        self.assertEqual(service.status(context, "owner", self.authorization)["state"], "conflict")

    def test_the_upload_never_drops_the_baseline_over_a_read_error(self):
        self._sync("a")
        self._save("a", "Edited")
        context, _ = self.devices["a"]
        states = context.database.parent / "sync"
        before = {path.name: path.read_bytes() for path in states.iterdir()}
        real, reads = Path.read_bytes, []

        def held_the_second_time(path):
            if path.parent == states:
                reads.append(path)
                if len(reads) == 2:
                    raise PermissionError(13, "held")
            return real(path)

        with patch.object(Path, "read_bytes", held_the_second_time):
            with self.assertRaises(PermissionError):
                self._sync("a")
        self.assertEqual({path.name: path.read_bytes() for path in states.iterdir()}, before)
        self.assertEqual(self._sync("a")["state"], "synced")

    def test_a_broken_sync_state_still_reads_as_never_synchronized(self):
        self._sync("a")
        context, service = self.devices["a"]
        for path in (context.database.parent / "sync").iterdir():
            path.write_bytes(b"\xff not json")
        status = service.status(context, "owner", self.authorization)
        self.assertEqual(status["state"], "unlinked")

    def test_sync_snapshots_carry_their_kind_on_both_devices(self):
        """Each device labels what it writes itself. A snapshot that arrives from the
        other device has no label here and reads as its kind through its name."""
        self.test_initial_push_and_explicit_fresh_device_pull_link_both_devices()
        self._save("a", "Remote edit")
        self._sync("a")
        self._sync("b")
        self._save("a", "", chapters=False)
        self._sync("a")
        self._save("b", "Edited offline")
        self.devices["b"][1].status(self.devices["b"][0], "owner", self.authorization)

        def kinds(device):
            context = self.devices[device][0]
            history = SnapshotStore(context.root.parent, self.remote)
            labels_path = context.root / "labels.jsonl"
            labelled = {
                json.loads(line)["id"]
                for line in labels_path.read_text(encoding="utf-8").splitlines()
                if line.strip()
            }
            return [
                (entry["subject"], entry["kind"], entry["hash"] in labelled)
                for entry in reversed(history.history(context))
            ]

        self.assertIn(("Cloud sync", "cloud-sync", True), kinds("a"))
        on_b = kinds("b")
        self.assertIn(("Before cloud sync", "before-cloud-sync", True), on_b)
        self.assertIn(("Cloud sync conflict (local)", "cloud-sync-conflict", True), on_b)
        self.assertIn(("Cloud sync", "cloud-sync", False), on_b)

    def test_lost_compare_and_set_response_is_acknowledged_safely_on_retry(self):
        self.remote.lose_next_cas_response = True
        with self.assertRaisesRegex(SyncGatewayFailure, "sync.unavailable"):
            self._sync("a")

        context, service = self.devices["a"]
        recovered = service.status(context, "owner", self.authorization)

        self.assertEqual(recovered["state"], "synced")
        self.assertEqual(recovered["remote"]["generation"], 1)

    def test_read_only_account_can_pull_but_cannot_publish(self):
        self.remote.access = "read-only"
        with self.assertRaisesRegex(SyncGatewayFailure, "cloud.read_only"):
            self._sync("a")
        self.assertEqual(self.remote.sync_head(self.devices["a"][0], None)["generation"], 0)

    def test_semantic_fingerprint_ignores_revision_counters(self):
        context, service = self.devices["a"]
        before = service.fingerprint(context)
        current = self.documents.load("manuscript", context.database)
        self.documents.save("manuscript", current, None, context.database)
        self.assertGreater(self.documents.revision("manuscript", context.database), 1)
        self.assertEqual(service.fingerprint(context), before)

    def test_state_storage_failure_happens_before_remote_head_is_advanced(self):
        context, _ = self.devices["a"]
        worlds = _Worlds()
        worlds.database = context.database
        worlds.context = context
        service = SynchronizationUseCases(
            cast(WorldRepository, worlds),
            self.documents,
            SnapshotStore(context.root.parent, self.remote),
            self.remote,
            _FailingState(),
        )

        with self.assertRaises(OSError):
            service.synchronize(context, "owner", self.authorization, "sync")

        self.assertEqual(self.remote.sync_head(context, None)["generation"], 0)

    def test_confirmed_publish_survives_final_baseline_write_failure(self):
        context, _ = self.devices["a"]
        worlds = _Worlds()
        worlds.database = context.database
        worlds.context = context
        durable = JsonSyncStateStore(context.database.parent / "publish-final-state")
        service = SynchronizationUseCases(
            cast(WorldRepository, worlds),
            self.documents,
            SnapshotStore(context.root.parent, self.remote),
            self.remote,
            _FailingFinalSaveState(durable),
        )

        result = service.synchronize(context, "owner", self.authorization, "sync")

        self.assertEqual(result["remote"]["generation"], 1)
        self.assertEqual(result["state"], "unlinked")
        self.assertEqual(result.get("warnings"), ["sync.state_not_saved"])
        restarted = SynchronizationUseCases(
            cast(WorldRepository, worlds),
            self.documents,
            SnapshotStore(context.root.parent, self.remote),
            self.remote,
            durable,
        )
        self.assertEqual(restarted.status(context, "owner", self.authorization)["state"], "synced")

    def test_publish_transfer_metadata_failure_is_a_confirmed_sync_warning(self):
        context, _ = self.devices["a"]
        worlds = _Worlds()
        worlds.database = context.database
        worlds.context = context
        history = SnapshotStore(context.root.parent, self.remote)
        service = SynchronizationUseCases(
            cast(WorldRepository, worlds),
            self.documents,
            history,
            self.remote,
            JsonSyncStateStore(context.database.parent / "transfer-warning-sync"),
        )

        with patch.object(
            history, "_record_successful_transfer", side_effect=OSError("metadata full")
        ):
            result = service.synchronize(context, "owner", self.authorization, "sync")

        self.assertEqual(result["state"], "synced")
        self.assertEqual(result["remote"]["generation"], 1)
        self.assertEqual(result.get("warnings"), ["sync.state_not_saved"])

    def test_invalid_remote_blob_is_rejected_before_active_world_mutation(self):
        self._sync("a")
        context_b, service_b = self.devices["b"]
        status = service_b.status(context_b, "owner", self.authorization)
        before = context_b.database.read_bytes()
        self.remote.blobs[next(iter(self.remote.blobs))] = b"corrupt"

        # The server sent it wrong: its failure, retryable (F-538-4).
        with self.assertRaises(SyncGatewayFailure) as raised:
            service_b.synchronize(
                context_b,
                "owner",
                self.authorization,
                "use-remote",
                expected_generation=status["remote"]["generation"],
                expected_local_fingerprint=status["localFingerprint"],
            )

        self.assertEqual(raised.exception.code, "sync.unavailable")
        self.assertEqual(context_b.database.read_bytes(), before)

    def test_conflict_resolution_rejects_a_stale_displayed_generation(self):
        self.test_initial_push_and_explicit_fresh_device_pull_link_both_devices()
        self._save("a", "Remote version one")
        self._sync("a")
        self._save("b", "Offline local")
        context_b, service_b = self.devices["b"]
        displayed = service_b.status(context_b, "owner", self.authorization)
        self._save("a", "Remote version two")
        self._sync("a")
        before = self.documents.load("manuscript", context_b.database)

        with self.assertRaises(SyncConflict):
            service_b.synchronize(
                context_b,
                "owner",
                self.authorization,
                "use-remote",
                expected_generation=displayed["remote"]["generation"],
                expected_local_fingerprint=displayed["localFingerprint"],
            )

        self.assertEqual(self.documents.load("manuscript", context_b.database), before)

    def test_local_edit_during_download_aborts_pull_without_overwriting_edit(self):
        self._sync("a")
        context_b, service_b = self.devices["b"]
        status = service_b.status(context_b, "owner", self.authorization)
        self.remote.on_fetch = lambda: self._save("b", "Saved during download")

        with self.assertRaises(SyncConflict):
            service_b.synchronize(
                context_b,
                "owner",
                self.authorization,
                "use-remote",
                expected_generation=status["remote"]["generation"],
                expected_local_fingerprint=status["localFingerprint"],
            )

        self.assertEqual(
            self.documents.load("manuscript", context_b.database)["chapters"][0]["body"],
            "Saved during download",
        )

    def test_local_edit_during_upload_is_preserved_and_head_is_not_advanced(self):
        context_a, service_a = self.devices["a"]
        self.remote.on_push = lambda: self._save("a", "Saved during upload")

        with self.assertRaises(SyncConflict):
            service_a.synchronize(context_a, "owner", self.authorization, "sync")

        self.assertEqual(self.remote.sync_head(context_a, None)["generation"], 0)
        self.assertEqual(
            self.documents.load("manuscript", context_a.database)["chapters"][0]["body"],
            "Saved during upload",
        )

    def test_pull_state_write_failure_requires_reload_and_keeps_safety_history(self):
        self.test_initial_push_and_explicit_fresh_device_pull_link_both_devices()
        self._save("a", "Remote after baseline")
        self._sync("a")
        context_b, _ = self.devices["b"]
        worlds = _Worlds()
        worlds.database = context_b.database
        worlds.context = context_b
        history = SnapshotStore(context_b.root.parent, self.remote)
        durable_state = JsonSyncStateStore(context_b.database.parent / "sync")
        service = SynchronizationUseCases(
            cast(WorldRepository, worlds),
            self.documents,
            history,
            self.remote,
            _FailingFinalSaveState(durable_state),
        )
        local_before = self.documents.load("manuscript", context_b.database)

        result = service.synchronize(
            context_b,
            "owner",
            self.authorization,
            "sync",
        )

        self.assertTrue(result.get("reloadRequired"))
        self.assertEqual(result["state"], "unlinked")
        self.assertEqual(result.get("warnings"), ["sync.state_not_saved"])
        safety = next(
            entry
            for entry in history.entries(context_b)
            if entry["id"] == result.get("localSnapshotId")
        )
        history.restore(context_b, safety)
        self.assertEqual(self.documents.load("manuscript", context_b.database), local_before)

        # Put the completed pull back, then simulate a process restart. The
        # durable pendingPull journal is acknowledged only after both the head
        # and the full semantic fingerprint match.
        history.restore(
            context_b,
            next(
                entry
                for entry in history.entries(context_b)
                if entry["id"] == result["remote"]["snapshotId"]
            ),
        )
        worlds.finalize_restore(
            self.world_id,
            "owner",
            self.documents.revision_checkpoint(context_b.database),
        )
        restarted = SynchronizationUseCases(
            cast(WorldRepository, worlds), self.documents, history, self.remote, durable_state
        )
        recovered = restarted.status(context_b, "owner", self.authorization)
        self.assertEqual(recovered["state"], "synced")

    def test_a_world_changed_meanwhile_is_neither_pulled_over_nor_rolled_back(self):
        self._sync("a")
        context_b, _ = self.devices["b"]
        worlds = _BusyWorlds()
        worlds.database = context_b.database
        worlds.context = context_b

        def changed():
            state = self.documents.load("manuscript", context_b.database)
            state.pop("structure", None)
            state["chapters"] = [
                {"id": "c1", "title": "Eins", "body": "Von einem zweiten Prozess", "note": ""}
            ]
            self.documents.save("manuscript", state, None, context_b.database)

        worlds.changed = changed
        state_store = JsonSyncStateStore(context_b.database.parent / "busy-sync")
        service = SynchronizationUseCases(
            cast(WorldRepository, worlds),
            self.documents,
            SnapshotStore(context_b.root.parent, self.remote),
            self.remote,
            state_store,
        )
        with self.assertRaises(RestoreTargetChanged):
            service.synchronize(
                context_b,
                "owner",
                self.authorization,
                "use-remote",
                expected_generation=1,
                expected_local_fingerprint=service.fingerprint(context_b),
            )
        self.assertEqual(
            self.documents.load("manuscript", context_b.database)["chapters"][0]["body"],
            "Von einem zweiten Prozess",
        )

    def test_the_way_back_never_lowers_a_revision(self):
        self._sync("a")
        context_b, _ = self.devices["b"]
        worlds = _Worlds()
        worlds.database = context_b.database
        worlds.context = context_b
        history = SnapshotStore(context_b.root.parent, self.remote)
        service = SynchronizationUseCases(
            cast(WorldRepository, worlds),
            self.documents,
            history,
            self.remote,
            JsonSyncStateStore(context_b.database.parent / "way-back-sync"),
        )
        before = self.documents.load("manuscript", context_b.database)
        seen: list[dict[str, int]] = []
        original_append = history._append_entry

        def fail_remote_append(ctx, entry, parsed=None):
            if (
                ctx.root == context_b.root
                and entry["id"] == self.remote.sync_head(context_b, None)["snapshotId"]
            ):
                seen.append(self.documents.revision_checkpoint(context_b.database))
                raise OSError("append failed after the world was written")
            original_append(ctx, entry, parsed)

        with (
            patch.object(history, "_append_entry", side_effect=fail_remote_append),
            self.assertRaises(OSError),
        ):
            service.synchronize(
                context_b,
                "owner",
                self.authorization,
                "use-remote",
                expected_generation=1,
                expected_local_fingerprint=service.fingerprint(context_b),
            )
        self.assertEqual(self.documents.load("manuscript", context_b.database), before)
        after = self.documents.revision_checkpoint(context_b.database)
        pulled = seen[-1]
        for kind, value in pulled.items():
            self.assertGreater(after[kind], value)

    def test_a_crash_after_the_pull_is_acknowledged_without_raising_the_revisions_again(self):
        """F-436-4: a tab that loaded the pulled world in between must not meet a conflict."""
        self._sync("a")
        context_b, _ = self.devices["b"]
        worlds = _Worlds()
        worlds.database = context_b.database
        worlds.context = context_b
        history = SnapshotStore(context_b.root.parent, self.remote)
        store = JsonSyncStateStore(context_b.database.parent / "crash-sync")

        class _Crash(BaseException):
            pass

        def crash(world_id):
            raise _Crash

        service = SynchronizationUseCases(
            cast(WorldRepository, worlds), self.documents, history, self.remote, store
        )
        with (
            patch.object(worlds, "refresh_mirrors", side_effect=crash),
            self.assertRaises(_Crash),
        ):
            service.synchronize(
                context_b,
                "owner",
                self.authorization,
                "use-remote",
                expected_generation=1,
                expected_local_fingerprint=service.fingerprint(context_b),
            )
        loaded_by_a_tab = self.documents.revision_checkpoint(context_b.database)
        restarted = SynchronizationUseCases(
            cast(WorldRepository, worlds), self.documents, history, self.remote, store
        )
        self.assertEqual(
            restarted.status(context_b, "owner", self.authorization)["state"], "synced"
        )
        self.assertEqual(self.documents.revision_checkpoint(context_b.database), loaded_by_a_tab)

    def test_a_failed_preparation_leaves_the_active_world_and_revision(self):
        self._sync("a")
        context_b, _ = self.devices["b"]
        worlds = _FailingPrepareWorlds()
        worlds.database = context_b.database
        worlds.context = context_b
        service = SynchronizationUseCases(
            cast(WorldRepository, worlds),
            self.documents,
            SnapshotStore(context_b.root.parent, self.remote),
            self.remote,
            JsonSyncStateStore(context_b.database.parent / "failed-prepare-sync"),
        )
        before = self.documents.load("manuscript", context_b.database)
        revision_before = self.documents.revision("manuscript", context_b.database)

        with self.assertRaises(OSError):
            service.synchronize(
                context_b,
                "owner",
                self.authorization,
                "use-remote",
                expected_generation=1,
                expected_local_fingerprint=service.fingerprint(context_b),
            )

        self.assertEqual(self.documents.load("manuscript", context_b.database), before)
        self.assertEqual(self.documents.revision("manuscript", context_b.database), revision_before)

    def test_post_swap_history_append_failure_rolls_back_active_world(self):
        self._sync("a")
        context_b, _ = self.devices["b"]
        worlds = _Worlds()
        worlds.database = context_b.database
        worlds.context = context_b
        history = SnapshotStore(context_b.root.parent, self.remote)
        service = SynchronizationUseCases(
            cast(WorldRepository, worlds),
            self.documents,
            history,
            self.remote,
            JsonSyncStateStore(context_b.database.parent / "append-failure-sync"),
        )
        before = self.documents.load("manuscript", context_b.database)
        original_append = history._append_entry

        def fail_remote_append(ctx, entry, parsed=None):
            if entry["id"] == self.remote.sync_head(context_b, None)["snapshotId"]:
                raise OSError("append failed after active swap")
            original_append(ctx, entry, parsed)

        with (
            patch.object(history, "_append_entry", side_effect=fail_remote_append),
            self.assertRaises(OSError),
        ):
            service.synchronize(
                context_b,
                "owner",
                self.authorization,
                "use-remote",
                expected_generation=1,
                expected_local_fingerprint=service.fingerprint(context_b),
            )

        self.assertEqual(self.documents.load("manuscript", context_b.database), before)

    def test_rollback_failure_with_verified_remote_content_requires_reload(self):
        self._sync("a")
        context_b, _ = self.devices["b"]
        worlds = _Worlds()
        worlds.database = context_b.database
        worlds.context = context_b
        history = SnapshotStore(context_b.root.parent, self.remote)
        service = SynchronizationUseCases(
            cast(WorldRepository, worlds),
            self.documents,
            history,
            self.remote,
            JsonSyncStateStore(context_b.database.parent / "partial-rollback-sync"),
        )
        remote_id = self.remote.sync_head(context_b, None)["snapshotId"]
        original_append = history._append_entry
        original_restore = history.restore
        active_root = context_b.root

        def fail_remote_append(ctx, entry, parsed=None):
            if ctx.root == active_root and entry["id"] == remote_id:
                raise OSError("append failed after active swap")
            original_append(ctx, entry, parsed)

        def fail_safety_rollback(ctx, entry, fetch=None, **options):
            if ctx.root == active_root and entry["id"] != remote_id:
                raise OSError("safety rollback failed")
            return original_restore(ctx, entry, fetch, **options)

        with (
            patch.object(history, "_append_entry", side_effect=fail_remote_append),
            patch.object(history, "restore", side_effect=fail_safety_rollback),
        ):
            result = service.synchronize(
                context_b,
                "owner",
                self.authorization,
                "use-remote",
                expected_generation=1,
                expected_local_fingerprint=service.fingerprint(context_b),
            )

        self.assertTrue(result.get("reloadRequired"))
        self.assertEqual(result["state"], "unlinked")
        self.assertEqual(result.get("warnings"), ["sync.state_not_saved"])
        self.assertEqual(
            self.documents.load("manuscript", context_b.database)["chapters"][0]["body"],
            "Original",
        )

    def test_invalid_image_catalog_is_rejected_in_staging_before_active_swap(self):
        context_a, _ = self.devices["a"]
        with connection(context_a.database) as database:
            database.execute(
                """
                INSERT INTO place_map_images(id,mime,width,height,byte_size,created_at,data)
                VALUES(?,?,?,?,?,?,?)
                """,
                ("0" * 64, "image/png", 1, 1, 7, "2026-01-01T00:00:00", b"payload"),
            )
        history_a = SnapshotStore(context_a.root.parent, self.remote)
        history_a.commit(
            context_a, "corrupt image catalog", push=True, authorization=self.authorization
        )
        snapshot_id = history_a.entries(context_a)[-1]["id"]
        self.remote.compare_and_set_head(context_a, 0, snapshot_id, self.authorization)
        context_b, service_b = self.devices["b"]
        before = context_b.database.read_bytes()

        with self.assertRaisesRegex(ValueError, "image"):
            service_b.synchronize(
                context_b,
                "owner",
                self.authorization,
                "use-remote",
                expected_generation=1,
                expected_local_fingerprint=service_b.fingerprint(context_b),
            )

        self.assertEqual(context_b.database.read_bytes(), before)

    def test_same_endpoint_different_account_does_not_reuse_baseline(self):
        context_a, service_a = self.devices["a"]
        self._sync("a")
        self.remote.account_id = "account-b"

        status = service_a.status(context_a, "owner", self.authorization)

        self.assertEqual(status["account"]["accountId"], "account-b")
        self.assertEqual(status["state"], "unlinked")
        self.assertIsNone(status["baseGeneration"])

    def test_missing_remote_account_identity_is_rejected(self):
        context_a, service_a = self.devices["a"]
        self.remote.account_id = ""
        with self.assertRaisesRegex(SyncGatewayFailure, "sync.invalid_response"):
            service_a.status(context_a, "owner", self.authorization)

    def test_remote_metadata_rejects_unsafe_numbers_and_invalid_dates(self):
        invalid_heads = (
            {"generation": 0, "snapshotId": "a" * 64},
            {"generation": 1, "snapshotId": None},
            {"generation": 9_007_199_254_740_992, "snapshotId": "a" * 64},
        )
        for head in invalid_heads:
            with self.subTest(head=head), self.assertRaises(SyncGatewayFailure):
                remote_transport._validated_head(head)

        authorization = BackupAuthorization("http://127.0.0.1:9911", "token")
        invalid_accounts = (
            {
                "accountId": "account",
                "access": "read-write",
                "usedBytes": 0,
                "deleteAfter": None,
            },
            {
                "accountId": "account",
                "access": "read-write",
                "usedBytes": 0,
                "limitBytes": None,
            },
            {
                "accountId": "account",
                "access": "read-write",
                "usedBytes": 9_007_199_254_740_992,
                "limitBytes": None,
                "deleteAfter": None,
            },
            {
                "accountId": "account",
                "access": "read-write",
                "usedBytes": 0,
                "limitBytes": None,
                "deleteAfter": "tomorrow",
            },
        )
        for account in invalid_accounts:
            with (
                self.subTest(account=account),
                patch.object(remote_transport, "_sync_json_request", return_value=account),
                self.assertRaises(SyncGatewayFailure),
            ):
                remote_transport.account(authorization.endpoint, authorization)


class CloudSyncRealServerTest(unittest.TestCase):
    """The application protocol and reference service must agree over HTTP."""

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name).resolve()
        self.issuer = FakeIssuer().start()
        self.issuer.issue("sync-token", sub="sync-account")
        os.environ["QUILTOR_BACKUP_ROOT"] = str(self.root / "served")
        self.reference = load_module_from_path("sync_reference_server", REFERENCE_SERVER)
        self.reference.ROOT = self.root / "served"
        self.reference.ISSUER = self.issuer.url
        self.reference.CLIENT_ID = "quiltor-backup"
        self.reference.CLIENT_SECRET = "secret"
        self.reference.REQUIRED_SCOPE = "quiltor.backup"
        self.reference.PUBLIC_URL = "https://backup.example.test"
        self.reference.ALLOW_INSECURE_LOOPBACK = True
        self.reference.TRUSTED_ENDPOINT_ORIGINS = ()
        self.reference.POLICY_FILE = ""
        self.reference.POLICIES = {}
        self.reference._discovery.clear()
        self.reference._tokens.clear()
        self.reference._account_locks.clear()
        self.httpd = self.reference.Server(("127.0.0.1", 0), self.reference.Handler)
        self.thread = threading.Thread(
            target=self.httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
        )
        self.thread.start()
        self.endpoint = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        available = MagicMock()
        available.is_available.return_value = True
        self.remote = HttpRemoteBackupGateway(self.endpoint, available)
        self.authorization = BackupAuthorization(self.endpoint, "sync-token")
        self.documents = SQLiteDocumentRepository()
        self.world_id = "abcdef0123456789abcdef0123456789"
        self.devices = {}
        for name in ("a", "b"):
            base = self.root / name
            database = base / "world.sqlite3"
            schema.initialize(database)
            context = WorldBackupContext(
                root=base / "history" / self.world_id,
                database=database,
                manuscripts=base / "manuscripts",
                profiles=base / "profiles",
                endpoint_url=self.endpoint,
                title="Network novel",
            )
            worlds = _Worlds()
            worlds.database = database
            worlds.context = context
            history = SnapshotStore(base / "history", self.remote)
            self.devices[name] = (
                context,
                SynchronizationUseCases(
                    cast(WorldRepository, worlds),
                    self.documents,
                    history,
                    self.remote,
                    JsonSyncStateStore(base / "sync"),
                ),
            )
        self.documents.save(
            "manuscript",
            {
                "chapters": [
                    {
                        "id": "chapter-1",
                        "title": "Chapter",
                        "body": "Across the network",
                        "note": "",
                    }
                ]
            },
            None,
            self.devices["a"][0].database,
        )

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)
        self.issuer.stop()
        self.temporary.cleanup()

    def test_initial_push_and_pull_across_two_local_roots(self):
        context_a, sync_a = self.devices["a"]
        pushed = sync_a.synchronize(context_a, "owner", self.authorization, "sync")
        self.assertEqual(pushed["remote"]["generation"], 1)

        context_b, sync_b = self.devices["b"]
        status = sync_b.status(context_b, "owner", self.authorization)
        self.assertEqual(status["state"], "unlinked")
        pulled = sync_b.synchronize(
            context_b,
            "owner",
            self.authorization,
            "use-remote",
            expected_generation=status["remote"]["generation"],
            expected_local_fingerprint=status["localFingerprint"],
        )

        self.assertEqual(pulled["state"], "synced")
        self.assertEqual(
            self.documents.load("manuscript", context_b.database)["chapters"][0]["body"],
            "Across the network",
        )

    def test_mid_upload_quota_failure_keeps_local_content_and_head_unchanged(self):
        self.reference.POLICIES = {
            "sync-account": {
                "access": "read-write",
                "limitBytes": 1,
                "deleteAfter": None,
            }
        }
        context_a, sync_a = self.devices["a"]
        before = self.documents.load("manuscript", context_a.database)

        with self.assertRaises(SyncGatewayFailure) as caught:
            sync_a.synchronize(context_a, "owner", self.authorization, "sync")

        self.assertEqual(caught.exception.code, "cloud.quota_exceeded")
        self.assertEqual(caught.exception.status, 507)
        self.assertEqual(
            self.remote.sync_head(context_a, self.authorization),
            {"generation": 0, "snapshotId": None},
        )
        self.assertEqual(self.documents.load("manuscript", context_a.database), before)


if __name__ == "__main__":
    unittest.main()
