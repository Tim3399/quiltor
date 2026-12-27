from __future__ import annotations

import errno
import hashlib
import shutil
import sqlite3
import tempfile
import unittest
from collections.abc import Callable, Iterator
from contextlib import closing, contextmanager
from dataclasses import replace
from pathlib import Path, PureWindowsPath
from types import SimpleNamespace
from typing import Any, cast
from unittest.mock import Mock, patch

import _isolation  # noqa: F401

from quiltor.application.backup_manifest import (
    BackupContractError,
    SnapshotManifest,
    build_manifest_files,
    manifest_identifier,
    strict_json_loads,
    validate_manifest,
)
from quiltor.application.backups import BackupAuthorization
from quiltor.infrastructure.backup import snapshots
from quiltor.infrastructure.backup.snapshots import SnapshotStore
from quiltor.infrastructure.persistence import installing
from quiltor.infrastructure.platform import system


class BackupManifestSecurityTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        # Resolved as SQLitePaths does: on macOS the temporary folder lies behind a link (/var),
        # and the store refuses a destination with a link in its path.
        self.root = Path(self.temporary.name).resolve()
        self.store = SnapshotStore(self.root / "history")
        self.context = self.store.context(
            "world-a",
            "",
            self.root / "world.sqlite3",
            self.root / "manuscripts",
            self.root / "profiles",
        )
        self.context.manuscripts.mkdir()
        self.context.profiles.mkdir()
        self._database(self.context.database, "old")
        (self.context.manuscripts / "01 - Existing.md").write_text("old chapter", encoding="utf-8")

        source = self.root / "incoming.sqlite3"
        self._database(source, "new")
        self.payloads = {
            "world.sqlite3": source.read_bytes(),
            "manuscripts/01 - Restored.md": b"new chapter",
            "profiles/01 - Person.md": b"new profile",
        }

    def tearDown(self) -> None:
        self.temporary.cleanup()

    @staticmethod
    def _database(path: Path, marker: str) -> None:
        connection = sqlite3.connect(path)
        try:
            connection.execute("CREATE TABLE marker(value TEXT NOT NULL)")
            connection.execute("INSERT INTO marker VALUES (?)", (marker,))
            connection.commit()
        finally:
            connection.close()

    def _manifest(self, files: dict[str, bytes] | None = None, *, version: int = 2) -> dict:
        payloads = files or self.payloads
        descriptors = build_manifest_files(payloads.items())
        if version == 1:
            descriptors = {path: descriptor["sha256"] for path, descriptor in descriptors.items()}
        body = {
            "format": version,
            "encryption": "none",
            "created": "2026-08-21T12:34:56+00:00",
            "world": "world-a",
            "title": "World A",
            "message": "secure restore",
            "parent": "",
            "files": descriptors,
        }
        return {**body, "id": manifest_identifier(body, version)}

    @staticmethod
    def _with_path(entry: dict, old: str, new: str) -> dict:
        body = {key: value for key, value in entry.items() if key != "id"}
        body["files"] = dict(body["files"])
        body["files"][new] = body["files"].pop(old)
        return {**body, "id": manifest_identifier(body, body["format"])}

    def test_path_traversal_and_portability_tricks_are_rejected(self) -> None:
        entry = self._manifest()
        unsafe = (
            "profiles/../../../VERSION",
            "profiles/..\\..\\VERSION.md",
            "/absolute.md",
            "C:/drive.md",
            "\\\\server\\share.md",
            "profiles/%2e%2e.md",
            "profiles/fullwidth\uff0fslash.md",
            "profiles/trailing.md ",
            "profiles/CON.md",
        )
        for logical_path in unsafe:
            with self.subTest(path=logical_path):
                malicious = self._with_path(entry, "profiles/01 - Person.md", logical_path)
                with self.assertRaises(BackupContractError):
                    validate_manifest(malicious, expected_world="world-a")

    def test_case_and_unicode_collisions_fail_closed(self) -> None:
        entry = self._manifest()
        body = {key: value for key, value in entry.items() if key != "id"}
        body["files"] = dict(body["files"])
        body["files"]["profiles/01 - PERSON.md"] = body["files"]["profiles/01 - Person.md"]
        colliding = {**body, "id": manifest_identifier(body, 2)}
        with self.assertRaises(BackupContractError):
            validate_manifest(colliding)

        decomposed = self._with_path(entry, "profiles/01 - Person.md", "profiles/Cafe\u0301.md")
        with self.assertRaises(BackupContractError):
            validate_manifest(decomposed)

    def test_duplicate_json_keys_and_non_exact_schema_are_rejected(self) -> None:
        with self.assertRaises(BackupContractError):
            strict_json_loads(b'{"format":2,"format":1}', maximum_bytes=1024)
        entry = self._manifest()
        entry["unexpected"] = True
        with self.assertRaises(BackupContractError):
            validate_manifest(entry)

    def test_manifest_id_world_and_declared_size_are_verified(self) -> None:
        for mutation in ("id", "world", "size"):
            with self.subTest(mutation=mutation):
                entry = self._manifest()
                if mutation == "id":
                    entry["id"] = "0" * 64
                elif mutation == "world":
                    entry["world"] = "world-b"
                    body = {key: value for key, value in entry.items() if key != "id"}
                    entry["id"] = manifest_identifier(body, 2)
                else:
                    entry["files"]["world.sqlite3"]["size"] += 1
                    body = {key: value for key, value in entry.items() if key != "id"}
                    entry["id"] = manifest_identifier(body, 2)
                if mutation == "size":
                    validated = validate_manifest(entry, expected_world="world-a")
                    database_record = next(
                        record
                        for record in validated.files
                        if record.logical_path == "world.sqlite3"
                    )
                    from quiltor.application.backup_manifest import verify_blob

                    with self.assertRaises(BackupContractError):
                        verify_blob(database_record, self.payloads["world.sqlite3"])
                else:
                    with self.assertRaises(BackupContractError):
                        validate_manifest(entry, expected_world="world-a")

    def test_digest_mismatch_or_partial_fetch_never_mutates_world(self) -> None:
        entry = self._manifest()
        before_database = self.context.database.read_bytes()
        before_chapter = (self.context.manuscripts / "01 - Existing.md").read_bytes()
        by_digest = {
            record["sha256"]: self.payloads[path] for path, record in entry["files"].items()
        }
        bad_digest = entry["files"]["profiles/01 - Person.md"]["sha256"]

        def fetch(digest: str) -> bytes:
            return b"tampered" if digest == bad_digest else by_digest[digest]

        with self.assertRaises(BackupContractError):
            self.store.restore(self.context, entry, fetch=fetch)
        self.assertEqual(self.context.database.read_bytes(), before_database)
        self.assertEqual(
            (self.context.manuscripts / "01 - Existing.md").read_bytes(), before_chapter
        )
        self.assertFalse(self.context.root.exists())

    def test_a_failed_write_leaves_database_and_both_mirror_trees(self) -> None:
        entry = self._manifest()
        by_digest = {
            record["sha256"]: self.payloads[path] for path, record in entry["files"].items()
        }
        before_database = self.context.database.read_bytes()
        before_chapter = (self.context.manuscripts / "01 - Existing.md").read_bytes()
        with (
            patch.object(snapshots, "install_world", side_effect=OSError("simulated failure")),
            self.assertRaises(OSError),
        ):
            self.store.restore(self.context, entry, fetch=lambda digest: by_digest[digest])
        self.assertEqual(self.context.database.read_bytes(), before_database)
        self.assertEqual(
            (self.context.manuscripts / "01 - Existing.md").read_bytes(), before_chapter
        )
        self.assertEqual(list(self.context.profiles.iterdir()), [])

    def _refusal(self, action: Callable[[], object]) -> str:
        with self.assertRaises(BackupContractError) as refused:
            action()
        return refused.exception.code

    def _restore(self, files: dict[str, bytes] | None = None) -> None:
        payloads = files or self.payloads
        entry = self._manifest(payloads)
        by_digest = {record["sha256"]: payloads[path] for path, record in entry["files"].items()}
        self.store.restore(self.context, entry, fetch=lambda digest: by_digest[digest])

    def _restore_is_refused_as_unsafe(self, is_link=snapshots._is_link_or_reparse) -> None:
        with patch.object(snapshots, "_is_link_or_reparse", side_effect=is_link):
            self.assertEqual(self._refusal(self._restore), "unsafe_backup_destination")
        self._assert_nothing_was_restored()

    def _assert_nothing_was_restored(self) -> None:
        # Its content: merely opening it switches the file to WAL.
        with closing(sqlite3.connect(self.context.database)) as database:
            self.assertEqual(database.execute("SELECT value FROM marker").fetchall(), [("old",)])
        self.assertEqual(self.store.entries(self.context), [])

    def test_the_snapshot_folder_is_refused_when_a_link_stands_in_for_it(self) -> None:
        root = self.context.root
        self.assertFalse(root.exists())
        links = {
            "its parent": lambda path: path == root.parent,
            "itself": lambda path: path == root,
            # As if another process had put a link there while the folder was made.
            "itself, once it exists": lambda path: path == root and root.exists(),
        }
        for name, is_link in links.items():
            with (
                self.subTest(name),
                patch.object(snapshots, "_is_link_or_reparse", side_effect=is_link),
            ):
                code = self._refusal(lambda: snapshots._make_root(self.context))
                self.assertEqual(code, "unsafe_backup_destination")
                self.assertEqual(root.exists(), name == "itself, once it exists")

    def test_a_link_that_leads_nowhere_refuses_the_transfer_record(self) -> None:
        root, nowhere = self.context.root, self.root / "nowhere"
        root.parent.mkdir()
        try:
            root.symlink_to(nowhere, target_is_directory=True)
        except OSError:
            self.skipTest("cannot create a symlink on this machine")
        code = self._refusal(lambda: self.store._record_successful_transfer(self.context, "0" * 64))
        self.assertEqual(code, "unsafe_backup_destination")
        self.assertTrue(root.is_symlink())
        self.assertFalse(nowhere.exists())

    def test_a_transfer_record_makes_nothing_behind_a_link(self) -> None:
        root = self.context.root
        for name, link in (("its parent", root.parent), ("itself", root)):
            with (
                self.subTest(name),
                patch.object(
                    snapshots,
                    "_is_link_or_reparse",
                    side_effect=lambda path, link=link: path == link,
                ),
            ):
                code = self._refusal(
                    lambda: self.store._record_successful_transfer(self.context, "0" * 64)
                )
                self.assertEqual(code, "unsafe_backup_destination")
                self.assertFalse(root.exists())

    def test_an_upload_whose_transfer_record_is_refused_only_warns(self) -> None:
        gateway = Mock()
        store = SnapshotStore(self.root / "history", gateway)
        context = replace(self.context, endpoint_url="https://backup.example.com")
        authorization = BackupAuthorization(context.endpoint_url, "synthetic-token")
        with patch.object(
            snapshots, "_is_link_or_reparse", side_effect=lambda path: path == context.root
        ):
            warning = store.upload(context, cast(SnapshotManifest, self._manifest()), authorization)
        self.assertEqual(warning, "backup.transfer_status_failed")
        gateway.push.assert_called_once()
        self.assertFalse(context.root.exists())

    def test_a_restore_makes_nothing_behind_a_link(self) -> None:
        root = self.context.root
        for name, link in (("its parent", root.parent), ("itself", root)):
            with self.subTest(name):
                self._restore_is_refused_as_unsafe(lambda path, link=link: path == link)
                self.assertFalse(root.exists())

    def test_a_new_version_makes_nothing_behind_a_link_that_appears(self) -> None:
        # Reading the history refuses an earlier link, so this one appears right after.
        root = self.context.root
        real = SnapshotStore._changes
        for name, link in (("its parent", root.parent), ("itself", root)):
            with self.subTest(name):
                history_was_read = Mock(return_value=False)

                def changes(store, current, previous, read=history_was_read):
                    read.return_value = True
                    return real(store, current, previous)

                def is_link(path: Path, link=link, read=history_was_read) -> bool:
                    return read() and path == link

                with (
                    patch.object(SnapshotStore, "_changes", changes),
                    patch.object(snapshots, "_is_link_or_reparse", side_effect=is_link),
                ):
                    code = self._refusal(lambda: self.store.commit(self.context, "", push=False))
                self.assertEqual(code, "unsafe_backup_destination")
                self.assertTrue(history_was_read())
                self.assertFalse(root.exists())

    def _swap_for_a_link_at_mkdir(self, swapped: Path, action: Callable[[], object]) -> Path:
        """Run `action`; once the snapshot folder's first check passed, put a real link in place
        of `swapped`, as another process could before the folder is made. Returns its target."""
        outside = self.root / "outside"
        outside.mkdir()
        real_check, real_make_root = snapshots._assert_no_link_or_reparse, snapshots._make_root
        armed = Mock(return_value=False)

        def make_root(ctx):
            armed.return_value = True
            return real_make_root(ctx)

        def check(path: Path) -> None:
            real_check(path)
            if armed():
                armed.return_value = False
                if swapped.exists():
                    swapped.rename(swapped.with_name(swapped.name + "-moved"))
                swapped.parent.mkdir(parents=True, exist_ok=True)
                swapped.symlink_to(outside, target_is_directory=True)

        with (
            patch.object(snapshots, "_make_root", make_root),
            patch.object(snapshots, "_assert_no_link_or_reparse", check),
        ):
            self.assertEqual(self._refusal(action), "unsafe_backup_destination")
        self.assertTrue(swapped.is_symlink(), "the link was never put in place")
        return outside

    @unittest.skipUnless(
        system.MAKES_DIRECTORIES_WITHOUT_FOLLOWING_LINKS,
        "this system makes the snapshot folder by path: a link swapped in between can still win",
    )
    def test_a_link_swapped_in_before_the_folder_is_made_gets_nothing(self) -> None:
        root = self.context.root
        sites = {
            "the transfer record": lambda: self.store._record_successful_transfer(
                self.context, "0" * 64
            ),
            "a new version": lambda: self.store.commit(self.context, "", push=False),
            "a restore": self._restore,
        }
        for site, action in sites.items():
            for name, swapped in (("its parent", root.parent), ("itself", root)):
                with self.subTest(site=site, link=name):
                    try:
                        outside = self._swap_for_a_link_at_mkdir(swapped, action)
                        self.assertEqual(sorted(outside.iterdir()), [])
                    finally:
                        for link in (root, root.parent):
                            if link.is_symlink():
                                link.unlink()
                        for folder in ("outside", "history", "history-moved"):
                            shutil.rmtree(self.root / folder, ignore_errors=True)
                    self._assert_nothing_was_restored()

    def _swap_at_a_write(
        self, moment: str, folder: Path, swapped: Path, action: Callable[[], object], *, nth: int
    ) -> None:
        """Run `action` and put a real link in place of `swapped` at the `nth` hold of `folder`:
        after the path checks and before the folder is held, or once it is held and about to be
        written in. Nothing may arrive in the link's target, and the action must refuse."""
        outside = self.root / "outside"
        within = outside / folder.relative_to(swapped)
        within.mkdir(parents=True) if moment == "held" else outside.mkdir()
        there = sorted(outside.rglob("*"))
        real_hold = system.hold_directory_no_follow
        holds = 0

        def swap() -> None:
            if swapped.exists():
                swapped.rename(swapped.with_name(swapped.name + "-moved"))
            swapped.parent.mkdir(parents=True, exist_ok=True)
            swapped.symlink_to(outside, target_is_directory=True)

        @contextmanager
        def hold(path: Path) -> Iterator[Any]:
            nonlocal holds
            holds += path == folder
            now = path == folder and holds == nth
            if now and moment == "checked":
                swap()
            with real_hold(path) as held:
                if not (now and moment == "held"):
                    yield held
                    return

                def swapped_first(write: Callable[..., Any]) -> Callable[..., Any]:
                    def run(*args: Any, **options: Any) -> Any:
                        swap()
                        return write(*args, **options)

                    return run

                yield SimpleNamespace(open=swapped_first(held.open), put=swapped_first(held.put))

        with patch.object(snapshots.system, "hold_directory_no_follow", hold):
            self.assertEqual(self._refusal(action), "unsafe_backup_destination")
        self.assertTrue(swapped.is_symlink(), "the link was never put in place")
        self.assertEqual(sorted(outside.rglob("*")), there)

    def _clear_the_swap(self) -> None:
        for link in (self.root / "history", self.context.root, self.context.root / "blobs"):
            if link.is_symlink():
                link.unlink()
        for folder in ("outside", "history", "history-moved"):
            shutil.rmtree(self.root / folder, ignore_errors=True)

    @unittest.skipUnless(
        system.MAKES_DIRECTORIES_WITHOUT_FOLLOWING_LINKS,
        "this system writes in the snapshot folder by path: a link swapped in between can still win",
    )
    def test_a_link_swapped_in_at_a_write_gets_nothing(self) -> None:
        """T-651: the folder, the staged file and its name went by path after the check."""
        root = self.context.root
        payload = b"the text"
        blob = self.store._blob_path(self.context, hashlib.sha256(payload).hexdigest())
        entry = validate_manifest(self._manifest(), expected_world="world-a").document
        snapshot_id = "0" * 64
        # What is written, the folder it is written in, the links, and which hold is the write's.
        sites: dict[str, tuple[Callable[[], object], Path, tuple[Path, ...], int]] = {
            "a blob": (
                lambda: self.store._write_blob(self.context, payload),
                blob.parent,
                (blob.parent, blob.parent.parent),
                1,
            ),
            "the index": (
                lambda: self.store._append_entry(self.context, entry),
                root,
                (root, root.parent),
                1,
            ),
            "a label": (
                lambda: self.store._append_label(self.context, snapshot_id, "manual"),
                root,
                (root, root.parent),
                1,
            ),
            "the transfer record": (
                lambda: self.store._record_successful_transfer(self.context, snapshot_id),
                root,
                (root, root.parent),
                2,
            ),
        }
        for site, (action, folder, links, nth) in sites.items():
            for swapped in links:
                for moment in ("checked", "held"):
                    with self.subTest(site=site, link=swapped.name, moment=moment):
                        try:
                            self._swap_at_a_write(moment, folder, swapped, action, nth=nth)
                        finally:
                            shutil.rmtree(blob.parent.parent, ignore_errors=True)
                            self._clear_the_swap()

    @unittest.skipUnless(
        system.MAKES_DIRECTORIES_WITHOUT_FOLLOWING_LINKS,
        "this system writes in the snapshot folder by path: a link swapped in between can still win",
    )
    def test_a_new_version_whose_blobs_are_swapped_away_is_refused_and_not_listed(self) -> None:
        blobs = self.context.root / "blobs"
        database = hashlib.sha256(self.store._collect(self.context)["world.sqlite3"]).hexdigest()
        shard = self.store._blob_path(self.context, database).parent
        for moment in ("checked", "held"):
            with self.subTest(moment):
                try:
                    self._swap_at_a_write(
                        moment,
                        shard,
                        blobs,
                        lambda: self.store.commit(self.context, "", push=False),
                        nth=1,
                    )
                    self.assertEqual(self.store.entries(self.context), [])
                finally:
                    self._clear_the_swap()

    @unittest.skipUnless(
        system.MAKES_DIRECTORIES_WITHOUT_FOLLOWING_LINKS,
        "this system makes the world's folder by path: a link swapped in between can still win",
    )
    def test_a_link_swapped_in_for_the_worlds_folder_gets_nothing(self) -> None:
        folder = self.root / "worlds"
        context = replace(self.context, database=folder / "deep" / "world.sqlite3")
        self._swap_at_a_write(
            "checked",
            folder / "deep",
            folder,
            lambda: snapshots._install_world(context, self.payloads["world.sqlite3"], None, None),
            nth=1,
        )

    def test_a_label_is_not_written_through_a_link(self) -> None:
        root, elsewhere = self.context.root, self.root / "elsewhere"
        root.mkdir(parents=True)
        try:
            (root / snapshots.LABELS_NAME).symlink_to(elsewhere)
        except OSError:
            self.skipTest("cannot create a symlink on this machine")
        code = self._refusal(lambda: self.store._append_label(self.context, "0" * 64, "manual"))
        self.assertEqual(code, "unsafe_backup_destination")
        self.assertFalse(elsewhere.exists())

    def test_a_label_from_the_endpoint_that_is_refused_does_not_fail_a_done_restore(self) -> None:
        root, elsewhere = self.context.root, self.root / "elsewhere"
        root.mkdir(parents=True)
        try:
            (root / snapshots.LABELS_NAME).symlink_to(elsewhere)
        except OSError:
            self.skipTest("cannot create a symlink on this machine")
        entry = cast(SnapshotManifest, {"id": "0" * 64, "message": "Cloud sync"})
        logger = Mock()
        store = SnapshotStore(self.root / "history", structured_logger=logger)
        store.adopt_label(self.context, entry, "manual")
        self.assertFalse(elsewhere.exists())
        logger.event.assert_called_once_with(
            "warning", "backup.label_failed", error_type="BackupContractError"
        )

    def test_a_folder_in_place_of_the_labels_does_not_fail_a_done_restore(self) -> None:
        (self.context.root / snapshots.LABELS_NAME).mkdir(parents=True)
        entry = cast(SnapshotManifest, {"id": "0" * 64, "message": "Cloud sync"})
        logger = Mock()
        SnapshotStore(self.root / "history", structured_logger=logger).adopt_label(
            self.context, entry, "manual"
        )
        # A failure of the disk, not a refusal: the class differs by system.
        self.assertEqual(logger.event.call_args.args, ("warning", "backup.label_failed"))

    def test_a_link_met_once_the_folder_is_held_gets_nothing(self) -> None:
        payload = b"a chapter"
        shard = self.store._blob_path(self.context, hashlib.sha256(payload).hexdigest()).parent
        with patch.object(
            snapshots,
            "_is_link_or_reparse",
            side_effect=lambda path: path == shard and shard.exists(),
        ):
            code = self._refusal(lambda: self.store._write_blob(self.context, payload))
        self.assertEqual(code, "unsafe_backup_destination")
        self.assertEqual(list(shard.iterdir()), [])

    def test_a_version_whose_label_is_refused_is_kept_and_uploaded(self) -> None:
        # The refusal comes after the index line: an error would hide a kept version (F-651s1-1).
        root, elsewhere = self.context.root, self.root / "elsewhere"
        root.mkdir(parents=True)
        try:
            (root / snapshots.LABELS_NAME).symlink_to(elsewhere)
        except OSError:
            self.skipTest("cannot create a symlink on this machine")
        gateway, logger = Mock(), Mock()
        store = SnapshotStore(
            self.root / "history", remote_gateway=gateway, structured_logger=logger
        )
        context = replace(self.context, endpoint_url="https://backup.example.test")
        result = store.commit(
            context,
            "Draft",
            push=True,
            authorization=BackupAuthorization(context.endpoint_url, "synthetic-token"),
        )
        self.assertTrue(result["ok"])
        self.assertTrue(result["created"])
        self.assertNotIn("warnings", result)
        gateway.push.assert_called_once()
        self.assertEqual([entry["subject"] for entry in store.history(context)], ["Draft"])
        logger.event.assert_called_once_with(
            "warning", "backup.label_failed", error_type="BackupContractError"
        )
        self.assertFalse(elsewhere.exists())

    def test_a_link_the_system_meets_while_making_the_folder_is_the_same_refusal(self) -> None:
        # Linux answers ENOTDIR for a link opened with O_PATH and O_NOFOLLOW, macOS ELOOP.
        for name, number in (("ELOOP", errno.ELOOP), ("ENOTDIR", errno.ENOTDIR)):
            with (
                self.subTest(name),
                patch.object(
                    snapshots.system,
                    "hold_directory_no_follow",
                    side_effect=OSError(number, name),
                ),
            ):
                code = self._refusal(lambda: snapshots._make_root(self.context))
                self.assertEqual(code, "unsafe_backup_destination")
        with (
            patch.object(
                snapshots.system,
                "hold_directory_no_follow",
                side_effect=PermissionError(errno.EACCES, "EACCES"),
            ),
            self.assertRaises(PermissionError),
        ):
            snapshots._make_root(self.context)

    def test_mirrors_that_are_a_file_refuse_the_write(self) -> None:
        shutil.rmtree(self.context.manuscripts)
        self.context.manuscripts.write_text("a file", encoding="utf-8")
        self._restore_is_refused_as_unsafe()

    def test_a_link_inside_the_mirrors_refuses_the_write(self) -> None:
        inside = self.context.manuscripts / "01 - Existing.md"
        self._restore_is_refused_as_unsafe(lambda path: path == inside)

    def test_mirrors_inside_each_other_refuse_the_write(self) -> None:
        manuscripts = self.context.manuscripts
        self.context = self.store.context(
            "world-a", "", self.context.database, manuscripts, manuscripts / "profiles"
        )
        self._restore_is_refused_as_unsafe()

    def test_a_restored_database_sqlite_cannot_read_is_damaged_content(self) -> None:
        for name, database in (
            ("no SQLite header", b"not a database at all"),
            ("nothing after the header", b"SQLite format 3\x00" + b"\x00" * 200),
        ):
            with self.subTest(name):
                files = {**self.payloads, "world.sqlite3": database}
                self.assertEqual(
                    self._refusal(lambda files=files: self._restore(files)),
                    "backup_content_integrity",
                )
                self._assert_nothing_was_restored()

    def test_a_restored_database_that_fails_its_check_is_damaged_content(self) -> None:
        connection = Mock()
        connection.execute.return_value.fetchone.return_value = ("*** in database main ***",)
        with patch.object(snapshots.sqlite3, "connect", return_value=connection):
            self.assertEqual(self._refusal(self._restore), "backup_content_integrity")
        self._assert_nothing_was_restored()

    def test_more_content_than_the_limit_is_damaged_content(self) -> None:
        entry = self._manifest()
        by_digest = {
            record["sha256"]: self.payloads[path] for path, record in entry["files"].items()
        }
        actions = {
            "restore": self._restore,
            "gather": lambda: self.store.gather(
                self.context, entry, lambda digest: by_digest[digest]
            ),
        }
        for name, action in actions.items():
            with self.subTest(name):
                with patch.object(snapshots, "MAX_TOTAL_BYTES", 1):
                    self.assertEqual(self._refusal(action), "backup_content_integrity")
                self.assertFalse(self.context.root.exists())
                self._assert_nothing_was_restored()

    def _contained(self, candidate: str, directory: str = r"C:\data\root") -> None:
        """The check with what Path.resolve answered on Windows, on every platform."""
        root, blob = self.root / "root", self.root / "root" / "blob"
        answers = {root: PureWindowsPath(directory), blob: PureWindowsPath(candidate)}
        with patch.object(Path, "resolve", autospec=True, side_effect=lambda p, strict: answers[p]):
            snapshots._assert_contained(root, blob)

    def test_a_path_resolved_while_it_was_replaced_is_still_inside(self) -> None:
        # T-461: the other process replaced the file, and resolve kept the prefix on one side.
        self._contained(r"\\?\C:\data\root\blobs\ab\cd")
        self._contained(r"C:\data\root\blobs\ab\cd", r"\\?\C:\data\root")
        self._contained(r"\\?\UNC\server\share\root\blob", r"\\server\share\root")

    def test_a_prefixed_path_outside_the_root_is_refused(self) -> None:
        for candidate in (
            r"\\?\C:\data\elsewhere\blob",
            r"\\?\D:\data\root\blob",
            r"\\?\C:\data\root-other\blob",
            r"\\?\C:\data\root\..\other\blob",
            r"C:\data\other\blob",
            r"\\?\Volume{12345678-1234-1234-1234-123456789abc}\data\root\blob",
            r"\\?\GLOBALROOT\Device\HarddiskVolume1\data\root\blob",
            r"\\.\C:\data\root\blob",
            r"\\?\UNC\server\share\data\root\blob",
        ):
            with (
                self.subTest(candidate=candidate),
                self.assertRaises(BackupContractError) as refused,
            ):
                self._contained(candidate)
            self.assertEqual(refused.exception.code, "unsafe_backup_destination")

    def test_a_real_path_that_climbs_out_of_the_root_is_refused(self) -> None:
        for candidate in (self.root / "root" / ".." / "other", self.root / "root-other"):
            with (
                self.subTest(candidate=candidate),
                self.assertRaises(BackupContractError) as refused,
            ):
                snapshots._assert_contained(self.root / "root", candidate)
            self.assertEqual(refused.exception.code, "unsafe_backup_destination")

    def test_only_a_drive_or_a_share_loses_the_extended_prefix(self) -> None:
        for resolved, plain in (
            (r"\\?\C:\a\b", r"C:\a\b"),
            (r"\\?\UNC\server\share", r"\\server\share"),
            (r"\\?\UNC\server\share\a", r"\\server\share\a"),
            (r"\\?\UNC\nas.local\share\a", r"\\nas.local\share\a"),
            (r"\\?\UNC\10.0.0.5\share\a", r"\\10.0.0.5\share\a"),
            (r"\\?\UNC\server", None),
            (r"\\?\UNC\?\Volume{12345678-1234-1234-1234-123456789abc}\a", None),
            (r"\\?\UNC\.\C:\a", None),
            (r"\\?\C:", None),
            (r"\\?\C:\a\..\b", None),
            (r"\\?\Volume{12345678-1234-1234-1234-123456789abc}\a", None),
            (r"\\?\GLOBALROOT\Device\HarddiskVolume1\a", None),
            (r"\\.\C:\a", None),
            (r"C:\a", None),
        ):
            with self.subTest(resolved=resolved):
                path = PureWindowsPath(resolved)
                self.assertEqual(
                    snapshots._without_extended_prefix(path), PureWindowsPath(plain or resolved)
                )

    def test_a_link_beside_the_database_refuses_the_write(self) -> None:
        for suffix in ("-wal", "-shm", "-journal"):
            with self.subTest(suffix):
                beside = Path(f"{self.context.database}{suffix}")
                # Opening it would replay that WAL already.
                with patch.object(installing, "_open_readable") as opened:
                    self._restore_is_refused_as_unsafe(lambda path, link=beside: path == link)
                opened.assert_not_called()

    def test_a_link_that_appears_once_the_world_is_open_refuses_the_write(self) -> None:
        real = installing._open_readable
        for suffix in ("", "-wal", "-shm", "-journal"):
            with self.subTest(suffix or "the world itself"):
                beside = Path(f"{self.context.database}{suffix}")
                opened: list[Path] = []

                def open_readable(target, opened=opened):
                    connection = real(target)
                    opened.append(target)
                    return connection

                with patch.object(installing, "_open_readable", open_readable):
                    self._restore_is_refused_as_unsafe(
                        lambda path, link=beside, opened=opened: bool(opened) and path == link
                    )

    def test_a_parent_that_becomes_a_link_while_it_is_made_refuses_the_write(self) -> None:
        # The database lies elsewhere, so only the check after mkdir can see this parent.
        parent = self.root / "mirrors"
        self.context = self.store.context(
            "world-a", "", self.context.database, parent / "manuscripts", parent / "profiles"
        )
        self._restore_is_refused_as_unsafe(lambda path: path == parent and path.exists())

    def test_valid_v1_is_explicitly_supported(self) -> None:
        entry = self._manifest(version=1)
        validated = validate_manifest(entry, expected_world="world-a")
        self.assertEqual(validated.document["format"], 1)


if __name__ == "__main__":
    unittest.main()
