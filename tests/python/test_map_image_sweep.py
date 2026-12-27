"""An unused map image goes when its world is opened, a month later, and only if nothing kept
refers to it (D-781). Every place that may refer to one has a test of its own here."""

from __future__ import annotations

import errno
import http.client
import json
import os
import shutil
import tempfile
import threading
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import cast
from unittest.mock import call, patch

import _isolation  # noqa: F401

from quiltor.application.backups import BackupAuthorization
from quiltor.application.synchronization.types import SavedSync
from quiltor.application.worlds.types import OpenedWorld
from quiltor.bootstrap import build_identity
from quiltor.hosts.web import server
from quiltor.infrastructure.backup.snapshots import SnapshotStore
from quiltor.infrastructure.backup.sync_state import JsonSyncStateStore
from quiltor.infrastructure.persistence import map_image_keepers
from quiltor.infrastructure.persistence.sqlite import (
    map_image_references,
    place_map_images,
    restore,
)
from quiltor.infrastructure.persistence.sqlite.connection import connection
from tests.python.request_timeout import REQUEST_TIMEOUT
from tests.python.web_support import build_test_application, make_directories

REPO_ROOT = Path(__file__).resolve().parents[2]
REAL_PNG = REPO_ROOT / "distribution/assets/icons/icon.iconset/icon_128x128.png"
ENDPOINT = "https://backup.example.test"


def _ago(days: int) -> str:
    return (datetime.now() - timedelta(days=days)).isoformat()


def _figures(image_id: str | None = None) -> dict:
    place = {"id": "harbour", "type": "ort", "x": 0, "y": 0, "name": "Hafen", "kind": "ort"}
    if image_id is not None:
        place |= {"mapImageId": image_id, "mapWidth": 128, "mapHeight": 128}
    return {"canvas": {"w": 2400, "h": 1600}, "nodes": [place], "edges": []}


def _manuscript(body: str) -> dict:
    return {"chapters": [{"id": "one", "title": "Eins", "body": body, "note": ""}]}


class MapImageSweepTests(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.folder = temporary.name
        self.app = build_test_application(
            build_identity(False), make_directories(Path(temporary.name))
        )
        self.addCleanup(self.app.close)
        self.app.prepare()
        self.services = self.app.application
        self.owner = "local"
        self.world_id = self.services.worlds.create("Kartenwelt", "", self.owner)["id"]
        self.location = self.world().paths.documents
        self.database = self.location.database
        self.image = self.services.place_maps.store(REAL_PNG.read_bytes(), self.database).id

    # ---------------------------------------------------------------- helpers

    def world(self) -> OpenedWorld:
        return self.services.worlds.open(self.world_id, self.owner)

    def context(self):
        return self.services.backups.context(self.world_id, "", self.location, title="Kartenwelt")

    def save(self, image_id: str | None = None) -> None:
        self.services.documents.save("figures", _figures(image_id), None, self.location)

    def age(self, *, days: int = 31, watched: int = 40) -> None:
        """As if the image had been dropped `days` ago in a world watched for `watched` days."""
        with connection(self.database) as database:
            database.execute("UPDATE place_map_images SET created_at=?", (_ago(days),))
            database.execute(
                "INSERT OR REPLACE INTO meta(key,value) VALUES('map_images_watched_since',?)",
                (_ago(watched),),
            )

    def open_world(self) -> None:
        sweeps = self.app.map_image_sweeps
        assert sweeps is not None
        with self.app.lock:
            sweeps.opened(self.world(), self.owner)
        for thread in list(sweeps.running.values()):
            thread.join(timeout=30)
            self.assertFalse(thread.is_alive())

    def stored(self) -> bool:
        return place_map_images.content(self.image, self.database) is not None

    def forget_local_backups(self) -> None:
        shutil.rmtree(self.location.backups, ignore_errors=True)

    # -------------------------------------------------------- what may be removed

    def test_an_image_nothing_refers_to_goes_after_the_grace_period(self) -> None:
        self.save()
        self.services.backups.commit(self.context(), "Ohne Karte", push=False)
        self.age()
        with patch.object(self.app.observability.logger, "event") as event:
            self.open_world()
        self.assertFalse(self.stored())
        event.assert_called_once_with(
            "info", "storage.map_images_removed", world_id=self.world_id, removed=1
        )

    def test_an_image_unused_for_less_than_the_grace_period_stays(self) -> None:
        self.age(days=29)
        self.open_world()
        self.assertTrue(self.stored())

    def test_a_preview_is_not_touched(self) -> None:
        self.world_id = self.services.worlds.create_preview("Vorschau", self.owner).id
        self.database = self.world().paths.documents.database
        self.image = self.services.place_maps.store(REAL_PNG.read_bytes(), self.database).id
        self.age()
        self.assertTrue(self.world().summary.preview)
        self.open_world()
        self.assertTrue(self.stored())

    # ------------------------------------------------- every place that may refer to it

    def assert_both_looks_find_it(self) -> None:
        """The cheap look and the full one each protect it, so each is asked alone."""
        with connection(self.database) as database:
            self.assertIn(self.image, map_image_references.document_ids(database))
            self.assertIn(self.image, map_image_references.mentioned_ids(database))

    def test_an_image_a_place_refers_to_stays(self) -> None:
        self.save(self.image)
        self.assert_both_looks_find_it()
        self.forget_local_backups()
        self.age()
        self.open_world()
        self.assertTrue(self.stored())

    def test_an_image_the_trash_refers_to_stays(self) -> None:
        trashed = {
            "chapter": {"id": "deleted", "title": "Weg", "body": "", "mapImageId": self.image},
            "deletedAt": "2026-09-19T10:00:00.000Z",
            "treeItem": {
                "kind": "chapter",
                "id": "item-deleted",
                "chapterId": "deleted",
                "position": 1,
            },
            "originalFolderPath": [],
        }
        self.services.documents.save(
            "manuscript",
            {
                "chapters": [{"id": "one", "title": "Eins", "body": "Text", "note": ""}],
                "trash": [trashed],
            },
            None,
            self.location,
        )
        self.assert_both_looks_find_it()
        self.forget_local_backups()
        self.age()
        self.open_world()
        self.assertTrue(self.stored())

    def test_no_document_keeps_an_image_outside_the_tables_a_save_looks_at(self) -> None:
        """A holder missing there would lose its image without the 30 days after the drop."""
        preview = self.services.example_worlds.open(self.owner, "de")
        example = self.services.worlds.open(preview["id"], self.owner).paths.documents.database
        holders = set()
        with connection(example) as database:
            tables = [
                row[0]
                for row in database.execute("SELECT name FROM sqlite_master WHERE type='table'")
            ]
            for table in tables:
                for row in database.execute(f'SELECT * FROM "{table}"'):
                    if any(isinstance(value, str) and "mapImageId" in value for value in row):
                        holders.add(table)
        self.assertIn("figures", holders)
        self.assertLessEqual(holders, set(map_image_references.DOCUMENT_TABLES))
        # A field the example world does not use yet shows in the contracts first.
        contracts = REPO_ROOT / "contracts" / "application-api"
        fields = {
            path.relative_to(contracts).as_posix(): count
            for path in contracts.rglob("*.json")
            if (count := path.read_text(encoding="utf-8").count('"mapImageId"'))
        }
        self.assertEqual(fields, {"story-world/v1.schema.json": 1})

    def test_an_image_mentioned_under_a_name_nobody_thought_of_stays(self) -> None:
        with connection(self.database) as database:
            database.execute(
                "INSERT INTO meta(key,value) VALUES('something_new',?)",
                (json.dumps({"picture": self.image}),),
            )
        self.age()
        self.open_world()
        self.assertTrue(self.stored())

    def test_an_image_only_a_version_refers_to_stays(self) -> None:
        self.save(self.image)
        self.services.backups.commit(self.context(), "Mit Karte", push=False)
        self.save()
        self.services.backups.commit(self.context(), "Ohne Karte", push=False)
        self.forget_local_backups()
        self.age()
        self.open_world()
        self.assertTrue(self.stored())

    def test_an_image_only_a_local_backup_refers_to_stays(self) -> None:
        self.save(self.image)
        self.forget_local_backups()
        # The backup is made before the save, so it holds the world with the map.
        self.save()
        self.assertEqual(len(list(self.location.backups.glob("backup-*.sqlite3"))), 1)
        self.age()
        self.open_world()
        self.assertTrue(self.stored())

    # ------------------------------------------- what is known is not read again (T-631)

    def start_again(self) -> None:
        """A second start of the server on the same data folder."""
        self.app.close()
        self.app = build_test_application(
            build_identity(False), make_directories(Path(self.folder))
        )
        self.addCleanup(self.app.close)
        self.app.prepare()
        self.services = self.app.application

    def copies_read_by_the_sweep(self) -> int:
        """How many versions and backups one sweep reads; the image has to stay."""
        world = self.world()
        sweep = self.services.map_image_sweep
        self.assertEqual(sweep.candidates(world), {self.image})
        real = map_image_references.mentioned_ids
        with patch.object(map_image_references, "mentioned_ids", side_effect=real) as read:
            self.assertEqual(sweep.unkept(world, {self.image}), set())
        return read.call_count

    def test_a_second_start_reads_no_version_for_an_image_a_version_keeps(self) -> None:
        self.save(self.image)
        self.services.backups.commit(self.context(), "Mit Karte", push=False)
        self.save()
        for number in range(3):
            manuscript = _manuscript(f"Fassung {number}")
            self.services.documents.save("manuscript", manuscript, None, self.location)
            self.services.backups.commit(self.context(), f"Ohne Karte {number}", push=False)
        self.forget_local_backups()
        self.age()
        self.assertEqual(self.copies_read_by_the_sweep(), 4)
        self.start_again()
        self.assertEqual(self.copies_read_by_the_sweep(), 0)
        # A note that names a version that is not there counts for nothing.
        note = self.context().root / map_image_keepers.NOTE_NAME
        note.write_text(json.dumps({self.image: "0" * 64}), encoding="utf-8")
        self.start_again()
        self.assertEqual(self.copies_read_by_the_sweep(), 4)

    def note_failures(self, error_type: str) -> list:
        return [
            call(
                "warning",
                "storage.map_image_note_failed",
                world_id=self.world_id,
                error_type=error_type,
            )
        ]

    def test_a_damaged_note_costs_a_second_reading_and_keeps_the_image(self) -> None:
        self.save(self.image)
        self.services.backups.commit(self.context(), "Mit Karte", push=False)
        self.save()
        self.forget_local_backups()
        self.age()
        note = self.context().root / map_image_keepers.NOTE_NAME
        for text, error_type in (
            ("{", "JSONDecodeError"),
            ("[]", "ValueError"),
            ("[" * 200_000, "RecursionError"),
        ):
            with self.subTest(error_type=error_type):
                note.write_text(text, encoding="utf-8")
                self.start_again()
                with patch.object(self.app.observability.logger, "event") as event:
                    self.assertEqual(self.copies_read_by_the_sweep(), 1)
                self.assertEqual(event.mock_calls, self.note_failures(error_type))
                self.assertEqual(list(json.loads(note.read_bytes())), [self.image])

    def test_a_damaged_note_does_not_end_the_sweep(self) -> None:
        self.save()
        self.services.backups.commit(self.context(), "Ohne Karte", push=False)
        self.age()
        (self.context().root / map_image_keepers.NOTE_NAME).write_text("{", encoding="utf-8")
        self.open_world()
        self.assertFalse(self.stored())

    def test_a_note_that_cannot_be_written_keeps_the_image_and_the_sweep(self) -> None:
        self.save(self.image)
        self.services.backups.commit(self.context(), "Mit Karte", push=False)
        self.save()
        self.forget_local_backups()
        self.age()

        def refuse(**_options):
            raise PermissionError(errno.EACCES, "read-only")

        with (
            patch.object(map_image_keepers, "tempfile", SimpleNamespace(mkstemp=refuse)),
            patch.object(self.app.observability.logger, "event") as event,
        ):
            self.assertEqual(self.copies_read_by_the_sweep(), 1)
        self.assertEqual(event.mock_calls, self.note_failures("PermissionError"))
        self.start_again()
        self.assertEqual(self.copies_read_by_the_sweep(), 1)

    def test_a_backup_that_keeps_an_image_is_read_again_only_when_it_is_gone(self) -> None:
        self.save(self.image)
        self.forget_local_backups()
        self.save()
        (backup,) = self.location.backups.glob("backup-*.sqlite3")
        self.age()
        self.assertEqual(self.copies_read_by_the_sweep(), 1)
        self.start_again()
        self.assertEqual(self.copies_read_by_the_sweep(), 0)
        backup.unlink()
        self.open_world()
        self.assertFalse(self.stored())

    def test_a_failing_note_beside_the_backups_is_named_in_the_log_too(self) -> None:
        self.save(self.image)
        self.forget_local_backups()
        self.save()
        self.age()

        def refuse(**_options):
            raise PermissionError(errno.EACCES, "read-only")

        unwritable = patch.object(map_image_keepers, "tempfile", SimpleNamespace(mkstemp=refuse))
        with unwritable, patch.object(self.app.observability.logger, "event") as event:
            self.assertEqual(self.copies_read_by_the_sweep(), 1)
        self.assertEqual(event.mock_calls, self.note_failures("PermissionError"))

        (self.location.backups / map_image_keepers.NOTE_NAME).write_text("{", encoding="utf-8")
        self.start_again()
        with patch.object(self.app.observability.logger, "event") as event:
            self.assertEqual(self.copies_read_by_the_sweep(), 1)
        self.assertEqual(event.mock_calls, self.note_failures("JSONDecodeError"))

    def test_a_backup_rotated_out_meanwhile_is_no_kept_copy(self) -> None:
        self.save()
        self.forget_local_backups()
        self.location.backups.mkdir(parents=True)
        gone = "backup-20260101-000000-000000.sqlite3"
        self.age()
        with (
            patch.object(restore, "backup_names", return_value=[gone]),
            patch.object(self.app.observability.logger, "event") as event,
        ):
            self.open_world()
        self.assertFalse(self.stored())
        event.assert_called_once_with(
            "info", "storage.map_images_removed", world_id=self.world_id, removed=1
        )

    def test_backups_that_all_vanish_with_their_folder_are_not_rotated_out(self) -> None:
        """A drive that goes away is not a rotation."""
        self.save()
        self.forget_local_backups()
        gone = "backup-20260101-000000-000000.sqlite3"
        with patch.object(restore, "backup_names", return_value=[gone]):
            self.assert_kept_unreadable()

    # ------------------------------------------------------- what cannot be read

    def assert_kept_unreadable(self) -> None:
        self.age()
        with patch.object(self.app.observability.logger, "event") as event:
            self.open_world()
        self.assertTrue(self.stored())
        event.assert_called_once_with(
            "warning",
            "storage.map_images_kept",
            world_id=self.world_id,
            error_type="KeptCopyUnreadable",
        )

    def commit_without_a_map(self) -> Path:
        self.save()
        self.services.backups.commit(self.context(), "Ohne Karte", push=False)
        self.forget_local_backups()
        return self.context().root

    def test_a_version_whose_content_is_damaged_keeps_every_image(self) -> None:
        root = self.commit_without_a_map()
        for blob in (root / "blobs").rglob("*"):
            if blob.is_file():
                blob.write_bytes(b"damaged")
        self.assert_kept_unreadable()

    def test_a_version_whose_content_is_missing_keeps_every_image(self) -> None:
        shutil.rmtree(self.commit_without_a_map() / "blobs")
        self.assert_kept_unreadable()

    def test_a_list_of_versions_that_cannot_be_read_keeps_every_image(self) -> None:
        index = self.commit_without_a_map() / "index.jsonl"
        index.write_bytes(b'{"format": 1}\n' + index.read_bytes())
        self.assert_kept_unreadable()

    def test_a_full_temp_folder_is_not_logged_as_a_damaged_version(self) -> None:
        self.commit_without_a_map()
        self.age()
        with (
            patch.object(
                SnapshotStore, "world_copy_staging", side_effect=OSError(errno.ENOSPC, "full")
            ),
            patch.object(self.app.observability.logger, "event") as event,
        ):
            self.open_world()
        self.assertTrue(self.stored())
        event.assert_called_once_with(
            "warning", "storage.map_images_kept", world_id=self.world_id, error_type="OSError"
        )

    def test_versions_without_their_list_keep_every_image(self) -> None:
        (self.commit_without_a_map() / "index.jsonl").unlink()
        self.assert_kept_unreadable()

    def test_a_local_backup_that_cannot_be_read_keeps_every_image(self) -> None:
        self.location.backups.mkdir(parents=True, exist_ok=True)
        (self.location.backups / "backup-20260101-000000-000000.sqlite3").write_bytes(b"damaged")
        self.assert_kept_unreadable()

    def test_a_local_backup_that_is_no_world_keeps_every_image(self) -> None:
        self.location.backups.mkdir(parents=True, exist_ok=True)
        with connection(
            self.location.backups / "backup-20260101-000000-000000.sqlite3"
        ) as database:
            database.execute("CREATE TABLE other(value TEXT)")
        self.assert_kept_unreadable()

    def unlistable(self, folder: Path):
        """The folder is there, but the system refuses to list it."""

        def refusing(real):
            def listing(path="."):
                if Path(path) == folder:
                    raise PermissionError(errno.EACCES, "refused", str(folder))
                return real(path)

            return listing

        return patch.multiple(os, listdir=refusing(os.listdir), scandir=refusing(os.scandir))

    def test_local_backups_that_cannot_be_listed_keep_every_image(self) -> None:
        self.save(self.image)
        self.forget_local_backups()
        self.save()
        self.assertEqual(len(list(self.location.backups.glob("backup-*.sqlite3"))), 1)
        with self.unlistable(self.location.backups):
            self.assert_kept_unreadable()

    def test_a_sync_state_that_cannot_be_listed_keeps_every_image(self) -> None:
        state = self.services.synchronization._state
        assert isinstance(state, JsonSyncStateStore)
        state.save(
            self.world_id, ENDPOINT, "account", cast(SavedSync, {"pending": {"generation": 2}})
        )
        self.age()
        with (
            self.unlistable(state.root),
            patch.object(self.app.observability.logger, "event") as event,
        ):
            self.open_world()
        self.assertTrue(self.stored())
        event.assert_called_once_with(
            "warning",
            "storage.map_images_kept",
            world_id=self.world_id,
            error_type="PermissionError",
        )

    # ---------------------------------------------------------- the grace period

    def test_the_first_opening_with_an_unused_image_starts_the_clock(self) -> None:
        """Nothing here writes the row the clock is kept in: the product has to."""
        started = datetime.now().astimezone()
        self.open_world()
        with connection(self.database) as database:
            row = database.execute(
                "SELECT value FROM meta WHERE key='map_images_watched_since'"
            ).fetchone()
            self.assertIsNotNone(row, "the opening started no clock")
            self.assertGreaterEqual(datetime.fromisoformat(row[0]).astimezone(), started)
            database.execute("UPDATE place_map_images SET created_at=?", (_ago(40),))
            database.execute(
                "UPDATE meta SET value=? WHERE key='map_images_watched_since'", (_ago(31),)
            )
        self.open_world()
        self.assertFalse(self.stored())

    def test_a_save_that_drops_an_image_starts_its_grace_period_and_removes_nothing(self) -> None:
        self.save(self.image)
        self.age(days=300, watched=300)
        self.save()
        self.forget_local_backups()
        self.assertTrue(self.stored())
        self.open_world()
        self.assertTrue(self.stored())

    def test_the_time_of_an_image_is_kept_with_its_zone(self) -> None:
        """A synchronized world carries it to a device that may be in another one (D-803)."""

        def zone() -> timedelta | None:
            with connection(self.database) as database:
                (text,) = database.execute("SELECT created_at FROM place_map_images").fetchone()
            return datetime.fromisoformat(text).utcoffset()

        self.assertIsNotNone(zone(), "stored")
        self.save(self.image)
        self.age()
        self.assertIsNone(zone(), "the test ages it without a zone")
        self.save()
        self.assertIsNotNone(zone(), "dropped")

    def test_storing_the_same_image_again_starts_its_grace_period_anew(self) -> None:
        self.age()
        self.services.place_maps.store(REAL_PNG.read_bytes(), self.database)
        self.open_world()
        self.assertTrue(self.stored())

    def test_a_world_from_an_older_version_gets_the_whole_grace_period(self) -> None:
        self.age(days=300)
        with connection(self.database) as database:
            database.execute("DELETE FROM meta WHERE key='map_images_watched_since'")
        self.open_world()
        self.open_world()
        self.assertTrue(self.stored())
        self.age(days=300, watched=31)
        self.open_world()
        self.assertFalse(self.stored())

    def test_a_restore_starts_the_grace_period_anew(self) -> None:
        self.age()
        with connection(self.database) as database:
            database.execute(
                "INSERT OR REPLACE INTO meta(key,value) VALUES('last_restore_at',?)",
                (datetime.now().astimezone().isoformat(),),
            )
        self.open_world()
        self.assertTrue(self.stored())

    # ----------------------------------------------------- between look and removal

    def test_an_image_used_again_while_the_versions_are_read_stays(self) -> None:
        self.age()
        world = self.world()
        sweep = self.services.map_image_sweep
        unkept = sweep.unkept(world, sweep.candidates(world))
        self.assertEqual(unkept, {self.image})
        self.save(self.image)
        self.age()
        self.assertEqual(sweep.remove(world, unkept).removed, 0)
        self.assertTrue(self.stored())

    def test_a_sweep_that_is_stopped_removes_nothing(self) -> None:
        self.age()
        world = self.world()
        sweep = self.services.map_image_sweep
        self.assertEqual(sweep.unkept(world, {self.image}, lambda: True), set())

    def test_a_world_trashed_meanwhile_is_left_alone(self) -> None:
        self.age()
        sweeps = self.app.map_image_sweeps
        assert sweeps is not None
        opened = self.world()
        real = self.services.map_image_sweep.unkept

        def trash_first(*args):
            unkept = real(*args)
            self.services.worlds.delete(self.world_id, self.owner)
            return unkept

        with (
            patch.object(type(sweeps.sweep), "unkept", side_effect=trash_first),
            patch.object(self.app.observability.logger, "event") as event,
        ):
            sweeps._run(opened, self.owner, {self.image})
        event.assert_not_called()
        self.assertTrue(self.stored())

    def test_a_failing_look_never_keeps_the_world_shut(self) -> None:
        self.age()
        with (
            patch.object(
                type(self.services.map_image_sweep), "candidates", side_effect=RuntimeError
            ),
            patch.object(self.app.observability.logger, "event") as event,
        ):
            self.open_world()
        event.assert_called_once_with(
            "warning",
            "storage.map_images_kept",
            world_id=self.world_id,
            error_type="RuntimeError",
        )

    def test_a_sweep_that_cannot_start_fails_neither_the_opening_nor_the_stop(self) -> None:
        self.age()
        sweeps = self.app.map_image_sweeps
        assert sweeps is not None
        world = self.world()
        with (
            patch.object(threading.Thread, "start", side_effect=RuntimeError("no more threads")),
            patch.object(self.app.observability.logger, "event") as event,
            self.app.lock,
        ):
            sweeps.opened(world, self.owner)
        event.assert_called_once_with(
            "warning",
            "storage.map_images_kept",
            world_id=self.world_id,
            error_type="RuntimeError",
        )
        self.assertTrue(self.stored())
        sweeps.close(1)

    def test_closing_the_application_ends_a_running_sweep(self) -> None:
        self.age()
        sweeps = self.app.map_image_sweeps
        assert sweeps is not None
        world = self.world()
        real = self.services.map_image_sweep.unkept
        reading = threading.Event()
        given_up = threading.Event()
        self.addCleanup(given_up.set)

        def read_until_stopped(world, candidates, stopped):
            reading.set()
            while not stopped() and not given_up.wait(0.01):
                pass
            return real(world, candidates, stopped)

        with patch.object(type(sweeps.sweep), "unkept", side_effect=read_until_stopped):
            with self.app.lock:
                sweeps.opened(world, self.owner)
            self.assertTrue(reading.wait(30))
            self.app.close()
            thread = sweeps.running[self.world_id]
            self.assertFalse(thread.is_alive(), "the sweep outlived the application")
            with self.app.lock:
                sweeps.opened(world, self.owner)
            self.assertIs(sweeps.running[self.world_id], thread, "a sweep began after the stop")
        self.assertTrue(self.stored())

    # ---------------------------------------------------------------- the rest

    def test_the_versions_and_backups_keep_their_files(self) -> None:
        root = self.commit_without_a_map()
        self.save()
        files = [
            path
            for folder in (root, self.location.backups)
            for path in folder.rglob("*")
            if path.is_file()
        ]
        before = {path: path.read_bytes() for path in files}
        self.age()
        self.open_world()
        self.assertFalse(self.stored())
        self.assertEqual({path: path.read_bytes() for path in files}, before)

    def test_a_version_is_read_once_per_start(self) -> None:
        self.commit_without_a_map()
        world = self.world()
        sweep = self.services.map_image_sweep
        sweep.unkept(world, {self.image})
        with patch.object(map_image_references, "mentioned_ids", side_effect=AssertionError):
            self.assertEqual(sweep.unkept(world, {self.image}), {self.image})

    def test_a_synchronized_world_stays_in_step(self) -> None:
        sync = self.services.synchronization
        state = sync._state
        base: SavedSync = {"baseGeneration": 1, "baseSnapshotId": "a" * 64}
        in_step: SavedSync = {**base, "baseFingerprint": sync.fingerprint(self.context())}
        state.save(self.world_id, ENDPOINT, "in-step", in_step)
        state.save(self.world_id, ENDPOINT, "changed", {**base, "baseFingerprint": "other"})
        self.age()
        self.open_world()
        self.assertFalse(self.stored())
        self.assertEqual(
            state.load(self.world_id, ENDPOINT, "in-step"),
            {**base, "baseFingerprint": sync.fingerprint(self.context())},
        )
        self.assertEqual(
            state.load(self.world_id, ENDPOINT, "changed"), {**base, "baseFingerprint": "other"}
        )

    def test_a_sync_state_that_cannot_be_saved_does_not_hide_the_removal(self) -> None:
        sync = self.services.synchronization
        in_step: SavedSync = {
            "baseGeneration": 1,
            "baseFingerprint": sync.fingerprint(self.context()),
        }
        sync._state.save(self.world_id, ENDPOINT, "in-step", in_step)
        self.age()
        with (
            patch.object(type(sync._state), "save", side_effect=OSError(errno.ENOSPC, "full")),
            patch.object(self.app.observability.logger, "event") as event,
        ):
            self.open_world()
        self.assertFalse(self.stored())
        self.assertEqual(
            event.call_args_list,
            [
                call("info", "storage.map_images_removed", world_id=self.world_id, removed=1),
                call(
                    "warning",
                    "sync.baseline_not_saved",
                    world_id=self.world_id,
                    error_type="OSError",
                ),
            ],
        )

    def test_nothing_goes_while_a_synchronization_runs(self) -> None:
        """It compares fingerprints across its requests: a sweep would look like a change."""
        sync = self.services.synchronization
        self.age()
        with patch.object(
            type(sync), "_synchronize", side_effect=lambda *_args, **_kwargs: self.open_world()
        ):
            sync.synchronize(
                self.context(), self.owner, BackupAuthorization(ENDPOINT, "token"), "sync"
            )
        self.assertTrue(self.stored())
        self.open_world()
        self.assertFalse(self.stored())

    def test_nothing_goes_while_a_transfer_is_unfinished(self) -> None:
        for unfinished in ("pending", "pendingPull"):
            with self.subTest(unfinished):
                self.services.synchronization._state.save(
                    self.world_id,
                    ENDPOINT,
                    "account",
                    cast(SavedSync, {unfinished: {"generation": 2}}),
                )
                self.age()
                self.open_world()
                self.assertTrue(self.stored())

    def test_opening_a_world_over_http_removes_its_unused_image(self) -> None:
        # The local owner of the running server, not the one the other tests name.
        httpd = server.Server(("127.0.0.1", 0), server.Handler, self.app)
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 5)
        self.addCleanup(httpd.server_close)
        self.addCleanup(httpd.shutdown)

        def post(path: str, payload: dict) -> dict:
            client = http.client.HTTPConnection(
                "127.0.0.1", httpd.server_address[1], timeout=REQUEST_TIMEOUT
            )
            self.addCleanup(client.close)
            client.request("POST", path, json.dumps(payload), {"Content-Type": "application/json"})
            response = client.getresponse()
            answer = json.loads(response.read())
            self.assertEqual(response.status, 200, answer)
            return answer

        self.world_id = post("/api/worlds/create", {"title": "HTTP", "backupUrl": ""})["world"][
            "id"
        ]
        self.location = self.services.worlds.paths_for(self.world_id).documents
        self.database = self.location.database
        self.services.place_maps.store(REAL_PNG.read_bytes(), self.database)
        self.age()
        post("/api/worlds/open", {"id": self.world_id})
        sweeps = self.app.map_image_sweeps
        assert sweeps is not None
        sweeps.running[self.world_id].join(timeout=30)
        self.assertFalse(self.stored())


if __name__ == "__main__":
    unittest.main()
