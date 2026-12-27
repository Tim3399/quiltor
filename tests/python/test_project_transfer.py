from __future__ import annotations

import io
import json
import os
import tempfile
import unittest
import warnings
import zipfile
from pathlib import Path
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.application.document_wire_v1 import DocumentKind, decode_document_v1
from quiltor.application.project_transfer import (
    InvalidProjectArchive,
    InvalidProjectAsset,
    ProjectArchiveLimitExceeded,
    ProjectPublicationFailed,
    UnsupportedProjectArchive,
)
from quiltor.domain.story_world.place_map_image import identify
from quiltor.infrastructure.persistence import project_archive
from quiltor.infrastructure.persistence.adapters.worlds import SQLiteWorldRepository
from quiltor.infrastructure.persistence.project_archive import SQLiteProjectTransferRepository
from quiltor.infrastructure.persistence.sqlite import (
    manuscript,
    migrations,
    place_map_images,
    revisions,
    story_world,
    storyboards,
    world_catalog,
)
from quiltor.infrastructure.persistence.sqlite.config import SQLitePaths
from quiltor.infrastructure.persistence.sqlite.connection import connection
from tests.python.narrowing import present

ROOT = Path(__file__).resolve().parents[2]
FIXTURES = ROOT / "contracts" / "fixtures" / "application-api"
PNG = (ROOT / "distribution/assets/icons/icon.iconset/icon_128x128.png").read_bytes()


def fixture(kind: DocumentKind, directory: str) -> dict:
    wire = json.loads((FIXTURES / directory / "wire.v1.json").read_text(encoding="utf-8"))
    return decode_document_v1(kind, wire).payload


def rewrite_manifest(archive: bytes, change) -> bytes:
    source = zipfile.ZipFile(io.BytesIO(archive))
    members = {info.filename: source.read(info) for info in source.infolist()}
    source.close()
    manifest = json.loads(members["manifest.json"])
    change(manifest)
    members["manifest.json"] = json.dumps(manifest, ensure_ascii=False).encode()
    target = io.BytesIO()
    with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as output:
        for name, content in members.items():
            output.writestr(name, content)
    return target.getvalue()


def rewrite_manifest_bytes(archive: bytes, change) -> bytes:
    with zipfile.ZipFile(io.BytesIO(archive)) as source:
        members = {info.filename: source.read(info) for info in source.infolist()}
    members["manifest.json"] = change(members["manifest.json"])
    target = io.BytesIO()
    with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as output:
        for name, content in members.items():
            output.writestr(name, content)
    return target.getvalue()


class ProjectTransferTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.paths = SQLitePaths.from_data_directory(Path(self.temp.name))
        self.worlds = SQLiteWorldRepository(self.paths)
        self.worlds.prepare()
        self.transfer = SQLiteProjectTransferRepository(self.paths)
        self.created = self.worlds.create(
            "Die vollständige Welt", "https://backup.example.test/world", "alice"
        )
        self.database = world_catalog.world_db_path(self.created.id, paths=self.paths)
        self.manuscript = fixture("manuscript", "manuscript")
        self.manuscript["chapters"][0]["inBook"] = False
        self.figures = fixture("figures", "story-world")
        self.figures["timeline"].append(
            {"id": "departure", "title": "Abreise", "time": -2, "position": 1}
        )
        self.image = place_map_images.store(
            PNG,
            identify(PNG),
            db_path=self.database,
        )
        self.figures["nodes"][0]["mapImageId"] = self.image.id
        self.storyboards = fixture("storyboards", "storyboards")
        story_world.save(self.figures, db_path=self.database)
        manuscript.save(self.manuscript, db_path=self.database)
        storyboards.save(self.storyboards, db_path=self.database)
        history = self.paths.data / "history" / self.created.id
        history.mkdir(parents=True)
        (history / "excluded.txt").write_text("not transferred", encoding="utf-8")

    def tearDown(self) -> None:
        self.temp.cleanup()

    def test_round_trip_preview_and_two_independent_imports(self):
        title, archive = self.transfer.export(self.created.id, "alice")
        self.assertEqual(title, "Die vollständige Welt")
        preview = self.transfer.preview(archive).public()
        self.assertEqual(
            preview["counts"],
            {
                "chapters": 1,
                "bookChapters": 0,
                "setAsideChapters": 1,
                "trashedChapters": 1,
                "figures": len(self.figures["nodes"]),
                "storyboards": len(self.storyboards["boards"]),
                "images": 1,
            },
        )
        self.assertEqual(preview["includes"], {"trash": True, "history": False})
        manifest = json.loads(zipfile.ZipFile(io.BytesIO(archive)).read("manifest.json"))
        self.assertNotIn("revision", manifest["documents"]["manuscript"])
        self.assertNotIn("revision", manifest["documents"]["figures"])
        self.assertNotIn("revision", manifest["documents"]["storyboards"])
        self.assertEqual(
            {entry["id"] for entry in manifest["images"]},
            {self.image.id},
        )
        before = [world.id for world in self.worlds.list("alice")]
        with tempfile.TemporaryDirectory() as destination:
            destination_paths = SQLitePaths.from_data_directory(Path(destination))
            destination_worlds = SQLiteWorldRepository(destination_paths)
            destination_worlds.prepare()
            destination_transfer = SQLiteProjectTransferRepository(destination_paths)
            self.assertEqual(destination_worlds.list(), [])

            first = destination_transfer.import_archive(archive, "bob")
            second = destination_transfer.import_archive(archive, "bob")

            self.assertNotEqual(first.id, self.created.id)
            self.assertNotEqual(first.id, second.id)
            self.assertEqual([world.id for world in self.worlds.list("alice")], before)
            for imported in (first, second):
                opened = destination_worlds.open(imported.id, "bob")
                self.assertEqual(opened.summary.backup_url, "")
                imported_db = opened.paths.documents.database
                self.assertNotEqual(imported_db.parent, self.database.parent)
                self.assertEqual(manuscript.load(imported_db), manuscript.load(self.database))
                self.assertEqual(story_world.load(imported_db), story_world.load(self.database))
                self.assertEqual(storyboards.load(imported_db), storyboards.load(self.database))
                image = present(place_map_images.content(self.image.id, imported_db))
                self.assertEqual(image.data, PNG)
                self.assertFalse((destination_paths.data / "history" / imported.id).exists())
                self.assertEqual(
                    tuple(
                        revisions.revision(kind, db_path=imported_db)
                        for kind in ("manuscript", "figures", "storyboards")
                    ),
                    (0, 0, 0),
                )
                with self.assertRaises(PermissionError):
                    destination_worlds.open(imported.id, "alice")

    def test_an_archive_keeps_the_settings_and_word_lists_of_the_writing_checks(self):
        fields = (
            "grammarGroupsOff",
            "styleGroupsOff",
            "styleThresholds",
            "styleWords",
            "styleIgnoredWords",
        )
        _title, archive = self.transfer.export(self.created.id, "alice")
        imported = self.transfer.import_archive(archive, "alice")

        opened = self.worlds.open(imported.id, "alice")
        loaded = manuscript.load(opened.paths.documents.database)
        for field in fields:
            with self.subTest(field):
                # The fixture of the contract carries each of them.
                self.assertTrue(self.manuscript[field])
                self.assertEqual(loaded[field], self.manuscript[field])

    def test_an_archive_keeps_a_note_reference_id_an_earlier_release_accepted(self):
        stored_id = "\ufeffgroup-note-ref-opening"
        self.storyboards["nodes"][3]["noteReferences"][0]["id"] = stored_id
        storyboards.save(self.storyboards, db_path=self.database)

        _title, archive = self.transfer.export(self.created.id, "alice")
        imported = self.transfer.import_archive(archive, "alice")

        opened = self.worlds.open(imported.id, "alice")
        loaded = storyboards.load(opened.paths.documents.database)
        self.assertEqual(loaded["nodes"][3]["noteReferences"][0]["id"], stored_id)

    def test_a_world_with_manuscript_values_an_earlier_release_accepted_stays_usable(self):
        start, end = "\ufeffarrival", "departure\ufeff"
        renamed = {"arrival": start, "departure": end}
        for moment in self.figures["timeline"]:
            moment["id"] = renamed.get(moment["id"], moment["id"])
        chapter = self.manuscript["chapters"][0]
        chapter["storyTime"] = {"startMomentId": start, "endMomentId": end}
        self.manuscript["trash"][0]["chapter"]["storyTime"] = {"startMomentId": start}
        self.manuscript["bookLayout"]["sceneSymbol"] = "\ufeff"
        self.manuscript["importSource"] = {
            "version": 2,
            "fileName": "\ufeff",
            "format": "docx",
            "sourceSha256": "a" * 64,
            "importedAt": "2026-01-01T00:00:00Z",
            "counts": {
                "sourceWords": 1,
                "sourceParagraphs": 1,
                "importedWords": 1,
                "importedParagraphs": 1,
            },
            "warnings": [],
        }
        manuscript.save(
            {key: value for key, value in self.manuscript.items() if key != "trash"}
            | {"chapters": [{k: v for k, v in chapter.items() if k != "storyTime"}]},
            db_path=self.database,
        )
        story_world.save(self.figures, db_path=self.database)
        manuscript.save(self.manuscript, db_path=self.database)

        # Saving the other document checks the anchors against the stored manuscript.
        revisions.save_document("figures", story_world.load(self.database), None, self.database)
        _title, archive = self.transfer.export(self.created.id, "alice")
        imported = self.transfer.import_archive(archive, "alice")

        opened = self.worlds.open(imported.id, "alice")
        loaded = manuscript.load(opened.paths.documents.database)
        self.assertEqual(loaded["chapters"][0]["storyTime"], chapter["storyTime"])
        self.assertEqual(loaded["trash"][0]["chapter"]["storyTime"], {"startMomentId": start})
        self.assertEqual(loaded["bookLayout"]["sceneSymbol"], "\ufeff")
        self.assertEqual(loaded["importSource"]["fileName"], "\ufeff")

    def test_an_archive_from_325_moves_reference_card_text_onto_the_element_note(self):
        _title, archive = self.transfer.export(self.created.id, "alice")
        to_archive = {
            "id": "card-reference-archive",
            "target": {"kind": "place", "id": "archive"},
            "from": 15,
            "to": 21,
            "surface": "Archiv",
        }

        def as_325(manifest: dict) -> None:
            nodes = manifest["documents"]["storyboards"]["payload"]["nodes"]
            card = next(node for node in nodes if node["id"] == "reference-mara")
            card.update(
                text="Mara hütet das Archiv.",
                noteReferences=[to_archive],
                noteMarks=[{"from": 0, "to": 4, "kind": "bold"}],
            )

        imported = self.transfer.import_archive(rewrite_manifest(archive, as_325), "alice")

        database = world_catalog.world_db_path(imported.id, paths=self.paths)
        mara = next(node for node in story_world.load(database)["nodes"] if node["id"] == "mara")
        self.assertEqual(
            mara["profile"]["notes"],
            "Kennt das Archiv.\n\n— Aus Storyboard „Main Storyboard“ —\nMara hütet das Archiv.",
        )
        offset = len("Kennt das Archiv.\n\n— Aus Storyboard „Main Storyboard“ —\n")
        self.assertIn(
            {"from": offset, "to": offset + 4, "kind": "bold"}, mara["profile"]["noteMarks"]
        )
        own_reference = self.figures["nodes"][0]["profile"]["noteReferences"][0]
        self.assertEqual(
            mara["profile"]["noteReferences"],
            [own_reference, {**to_archive, "from": offset + 15, "to": offset + 21}],
        )
        card = next(
            node for node in storyboards.load(database)["nodes"] if node["id"] == "reference-mara"
        )
        self.assertFalse(card.get("text"))

    def test_an_archive_from_325_counts_the_card_texts_it_has_to_drop(self):
        _title, archive = self.transfer.export(self.created.id, "alice")

        def as_325(manifest: dict) -> None:
            nodes = manifest["documents"]["storyboards"]["payload"]["nodes"]
            nodes.append(
                {
                    "id": "reference-ghost",
                    "boardId": nodes[0]["boardId"],
                    "kind": "reference",
                    "target": {"kind": "chapter", "id": "gone"},
                    "label": "Verwaist",
                    "x": 0,
                    "y": 0,
                    "text": "Niemand liest das mehr.",
                }
            )

        imported = self.transfer.import_archive(rewrite_manifest(archive, as_325), "alice")

        database = world_catalog.world_db_path(imported.id, paths=self.paths)
        with connection(database) as connected:
            row = connected.execute(
                "SELECT value FROM meta WHERE key=?", (migrations.DISCARDED_NOTES_META_KEY,)
            ).fetchone()
        self.assertIsNotNone(row, "the import keeps no record of the dropped card text")
        protocol = json.loads(row[0])
        self.assertEqual(
            [(entry["targetKind"], entry["targetId"], entry["count"]) for entry in protocol],
            [("chapter", "gone", 1)],
        )
        self.assertNotIn("Niemand", row[0])

    def test_an_archive_without_dropped_card_text_leaves_no_record(self):
        _title, archive = self.transfer.export(self.created.id, "alice")

        imported = self.transfer.import_archive(archive, "alice")

        database = world_catalog.world_db_path(imported.id, paths=self.paths)
        with connection(database) as connected:
            row = connected.execute(
                "SELECT value FROM meta WHERE key=?", (migrations.DISCARDED_NOTES_META_KEY,)
            ).fetchone()
        self.assertIsNone(row)

    def test_preview_never_mutates_catalog(self):
        for kind, state in (
            ("manuscript", self.manuscript),
            ("figures", self.figures),
            ("storyboards", self.storyboards),
        ):
            revisions.save_with_revision(kind, state, 0, db_path=self.database)
        revisions_before = tuple(
            revisions.revision(kind, db_path=self.database)
            for kind in ("manuscript", "figures", "storyboards")
        )
        _title, archive = self.transfer.export(self.created.id, "alice")
        before = [world.id for world in self.worlds.list()]
        self.transfer.preview(archive)
        self.assertEqual([world.id for world in self.worlds.list()], before)
        self.assertEqual(
            tuple(
                revisions.revision(kind, db_path=self.database)
                for kind in ("manuscript", "figures", "storyboards")
            ),
            revisions_before,
        )

    def test_invalid_version_tampered_asset_and_path_trick_are_rejected(self):
        _title, archive = self.transfer.export(self.created.id, "alice")
        incompatible = rewrite_manifest(archive, lambda manifest: manifest.update(version=2))
        with self.assertRaises(UnsupportedProjectArchive):
            self.transfer.preview(incompatible)
        malformed_time = rewrite_manifest(
            archive, lambda manifest: manifest.update(exportedAt="not-a-timestamp")
        )
        with self.assertRaises(InvalidProjectArchive):
            self.transfer.preview(malformed_time)

        source = zipfile.ZipFile(io.BytesIO(archive))
        members = {info.filename: source.read(info) for info in source.infolist()}
        source.close()
        image_name = next(name for name in members if name.startswith("images/"))
        members[image_name] = members[image_name] + b"tampered"
        target = io.BytesIO()
        with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as output:
            for name, content in members.items():
                output.writestr(name, content)
        with self.assertRaises(InvalidProjectAsset):
            self.transfer.preview(target.getvalue())

        missing = io.BytesIO()
        with (
            zipfile.ZipFile(io.BytesIO(archive)) as source,
            zipfile.ZipFile(missing, "w", zipfile.ZIP_DEFLATED) as output,
        ):
            for info in source.infolist():
                if not info.filename.startswith("images/"):
                    output.writestr(info.filename, source.read(info))
        with self.assertRaises(InvalidProjectArchive):
            self.transfer.preview(missing.getvalue())

        target = io.BytesIO()
        with zipfile.ZipFile(target, "w") as output:
            output.writestr("../manifest.json", b"{}")
        with self.assertRaisesRegex(InvalidProjectArchive, "unsafe member name"):
            self.transfer.preview(target.getvalue())

    def test_duplicate_unexpected_and_nonfinite_content_are_rejected(self):
        _title, archive = self.transfer.export(self.created.id, "alice")
        source = zipfile.ZipFile(io.BytesIO(archive))
        manifest = source.read("manifest.json")
        source.close()

        duplicate = io.BytesIO()
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", UserWarning)
            with zipfile.ZipFile(duplicate, "w") as output:
                output.writestr("manifest.json", manifest)
                output.writestr("manifest.json", manifest)
        with self.assertRaises(InvalidProjectArchive):
            self.transfer.preview(duplicate.getvalue())

        unexpected = io.BytesIO()
        with (
            zipfile.ZipFile(io.BytesIO(archive)) as source,
            zipfile.ZipFile(unexpected, "w", zipfile.ZIP_DEFLATED) as output,
        ):
            for info in source.infolist():
                output.writestr(info.filename, source.read(info))
            output.writestr("notes.txt", b"unexpected")
        with self.assertRaises(InvalidProjectArchive):
            self.transfer.preview(unexpected.getvalue())

        nonfinite = io.BytesIO()
        with zipfile.ZipFile(nonfinite, "w") as output:
            output.writestr("manifest.json", b'{"value":NaN}')
        with self.assertRaises(InvalidProjectArchive):
            self.transfer.preview(nonfinite.getvalue())

        overflow = rewrite_manifest_bytes(
            archive,
            lambda payload: payload.replace(b'"payload":{', b'"payload":{"overflow":1e999,', 1),
        )
        with self.assertRaisesRegex(InvalidProjectArchive, "non-finite"):
            self.transfer.preview(overflow)

        duplicate_key = io.BytesIO()
        with zipfile.ZipFile(duplicate_key, "w") as output:
            output.writestr("manifest.json", b'{"format":"a","format":"b"}')
        with self.assertRaises(InvalidProjectArchive):
            self.transfer.preview(duplicate_key.getvalue())

    def test_inclusion_flags_and_malformed_asset_metadata_are_typed_errors(self):
        _title, archive = self.transfer.export(self.created.id, "alice")
        numeric_flags = rewrite_manifest(
            archive,
            lambda manifest: manifest.update(includes={"trash": 1, "history": 0}),
        )
        with self.assertRaises(InvalidProjectArchive):
            self.transfer.preview(numeric_flags)

        malformed = (
            ("mime", {}),
            ("mime", []),
            ("mime", 7),
            ("width", "128"),
            ("width", True),
            ("height", []),
            ("byteSize", {}),
        )
        for field, value in malformed:
            with self.subTest(field=field, value=value):
                changed = rewrite_manifest(
                    archive,
                    lambda manifest, field=field, value=value: manifest["images"][0].update(
                        {field: value}
                    ),
                )
                with self.assertRaises(InvalidProjectAsset):
                    self.transfer.preview(changed)

    def test_compressed_archive_limit_is_enforced_before_zip_parsing(self):
        _title, archive = self.transfer.export(self.created.id, "alice")
        with (
            patch.object(project_archive, "MAX_ARCHIVE_BYTES", len(archive) - 1),
            self.assertRaises(ProjectArchiveLimitExceeded),
        ):
            self.transfer.preview(archive)

    def test_failed_publication_leaves_catalog_unchanged(self):
        _title, archive = self.transfer.export(self.created.id, "alice")
        before = [world.id for world in self.worlds.list()]
        with (
            patch.object(os, "replace", side_effect=OSError("injected publish failure")),
            self.assertRaises(ProjectPublicationFailed),
        ):
            self.transfer.import_archive(archive, "alice")
        self.assertEqual([world.id for world in self.worlds.list()], before)
        self.assertEqual(list(self.paths.worlds.glob(".*.importing.sqlite3*")), [])


if __name__ == "__main__":
    unittest.main()
