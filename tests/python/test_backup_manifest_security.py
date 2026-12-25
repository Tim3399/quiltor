from __future__ import annotations

import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path, PureWindowsPath
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.application.backup_manifest import (
    BackupContractError,
    build_manifest_files,
    manifest_identifier,
    strict_json_loads,
    validate_manifest,
)
from quiltor.infrastructure.backup import snapshots
from quiltor.infrastructure.backup.snapshots import SnapshotStore
from quiltor.infrastructure.persistence import installing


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

    def _restore_is_refused_as_unsafe(self, is_link) -> None:
        entry = self._manifest()
        by_digest = {
            record["sha256"]: self.payloads[path] for path, record in entry["files"].items()
        }
        with (
            patch.object(snapshots, "_is_link_or_reparse", side_effect=is_link),
            self.assertRaises(BackupContractError) as refused,
        ):
            self.store.restore(self.context, entry, fetch=lambda digest: by_digest[digest])
        self.assertEqual(refused.exception.code, "unsafe_backup_destination")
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
                self.assertRaises(BackupContractError) as refused,
            ):
                snapshots._make_root(self.context)
            self.assertEqual(refused.exception.code, "unsafe_backup_destination")
            self.assertEqual(root.exists(), name == "itself, once it exists")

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
