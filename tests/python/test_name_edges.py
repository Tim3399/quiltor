"""Names the server makes or takes are trimmed by the client's white space and by Python's.

The client refuses a title that its `trim()` would still shorten, and `str.strip()` leaves a
U+FEFF at the edge. The archive reader goes by `str.strip()`, which also takes U+0085 and
U+001C to U+001F, and the EPUB writer refuses a title with U+001C to U+001F in it.
"""

from __future__ import annotations

import copy
import hashlib
import io
import json
import tempfile
import unittest
import uuid
import zipfile
from pathlib import Path
from unittest.mock import Mock

import _isolation  # noqa: F401

from quiltor.application.errors import RequestInvalid
from quiltor.application.manuscript_export import InvalidExportContent, ManuscriptExportUseCases
from quiltor.application.manuscript_import import InvalidManuscriptSelection
from quiltor.domain.white_space import trimmed_name
from quiltor.infrastructure.exporting.docx import ExportChapter
from quiltor.infrastructure.exporting.epub import EpubExportOptions, serialize_epub
from quiltor.infrastructure.importing.docx import parse_docx_units
from quiltor.infrastructure.persistence.adapters.worlds import SQLiteWorldRepository
from quiltor.infrastructure.persistence.manuscript_import import SQLiteManuscriptImportRepository
from quiltor.infrastructure.persistence.project_archive import SQLiteProjectTransferRepository
from quiltor.infrastructure.persistence.sqlite.config import SQLitePaths
from quiltor.infrastructure.persistence.sqlite.world_creation import normalize_create_arguments
from tests.python.narrowing import present
from tests.python.test_manuscript_export_routes import manuscript
from tests.python.test_manuscript_import import STYLES, document, docx, paragraph

BOM = "\ufeff"
# White space to `str.strip()` only.
PYTHON_ONLY = ("\u0085", "\u001f", "\u001c\u001d")
WIRE = Path(__file__).resolve().parents[2] / "contracts/fixtures/application-api"


def core_title(title: str) -> dict[str, bytes]:
    return {
        "docProps/core.xml": (
            '<cp:coreProperties xmlns:cp="urn:x" xmlns:dc="http://purl.org/dc/elements/1.1/">'
            f"<dc:title>{title}</dc:title></cp:coreProperties>"
        ).encode()
    }


class ImportedNameEdgeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        paths = SQLitePaths.from_data_directory(Path(self.temporary.name))
        self.repository = SQLiteManuscriptImportRepository(paths)

    def test_a_title_read_from_a_text_file_loses_an_edge_byte_order_mark(self) -> None:
        source = f"# {BOM}Hafen{BOM}\n\nText".encode()
        preview = self.repository.preview_v2(f"{BOM}Roman{BOM}.md", source)
        self.assertEqual(preview["title"], "Roman")
        self.assertEqual(preview["chapters"][0]["title"], "Hafen")

    def test_a_heading_of_a_byte_order_mark_alone_is_no_title(self) -> None:
        preview = self.repository.preview_v2("Roman.md", f"# {BOM}\n\nText".encode())
        self.assertEqual(preview["chapters"][0]["title"], "Roman")
        # No title of its own, so the line stays in the text.
        self.assertIn(BOM, preview["chapters"][0]["body"])

    def test_the_titles_of_a_docx_lose_an_edge_byte_order_mark(self) -> None:
        body = paragraph(f"{BOM}Hafen{BOM}", style="Heading1") + paragraph("Text")
        content = docx(document(body), styles=STYLES, extras=core_title(f"{BOM}Roman"))
        preview = self.repository.preview("Roman.docx", content)
        self.assertEqual(preview["title"], "Roman")
        self.assertEqual(preview["chapters"][0]["title"], "Hafen")
        self.assertEqual(parse_docx_units("Roman.docx", content).title, "Roman")

    def test_a_docx_whose_own_title_is_blank_is_named_by_its_file(self) -> None:
        for blank in (BOM, "\u0085"):
            with self.subTest(blank=blank):
                content = docx(document(paragraph("Text")), styles=STYLES, extras=core_title(blank))
                self.assertEqual(parse_docx_units("Roman.docx", content).title, "Roman")

    def test_a_docx_named_by_its_file_loses_an_edge_byte_order_mark(self) -> None:
        content = docx(document(paragraph("Text")), styles=STYLES)
        self.assertEqual(parse_docx_units(f"{BOM}Roman.docx", content).title, "Roman")

    def test_chosen_titles_and_folders_are_trimmed_and_refused_like_the_client_does(self) -> None:
        def selection(title: str, chapter: str, folder: str) -> dict:
            return {
                "title": title,
                "chapters": [{"sourceIndexes": [0], "title": chapter, "folderPath": [folder]}],
            }

        preview = self.repository.preview_v2(
            "Roman.md", b"Text", selection(f"{BOM}A{BOM}", f"{BOM}B{BOM}", f"{BOM}C{BOM}")
        )
        chapter = preview["chapters"][0]
        self.assertEqual(
            (preview["title"], chapter["title"], chapter["folderPath"]), ("A", "B", ["C"])
        )
        for blank in (selection(BOM, "B", "C"), selection("A", BOM, "C"), selection("A", "B", BOM)):
            with self.subTest(selection=blank), self.assertRaises(InvalidManuscriptSelection):
                self.repository.preview_v2("Roman.md", b"Text", blank)

    def test_chosen_titles_of_a_docx_selection_are_trimmed_and_refused_alike(self) -> None:
        content = docx(document(paragraph("Text")), styles=STYLES)

        def selection(title: str, chapter: str) -> dict:
            return {"title": title, "chapters": [{"sourceIndexes": [0], "title": chapter}]}

        preview = self.repository.preview(
            "Roman.docx", content, selection(f"{BOM}A{BOM}", f"{BOM}B{BOM}")
        )
        self.assertEqual((preview["title"], preview["chapters"][0]["title"]), ("A", "B"))
        for blank in (selection(BOM, "B"), selection("A", BOM)):
            with self.subTest(selection=blank), self.assertRaises(InvalidManuscriptSelection):
                self.repository.preview("Roman.docx", content, blank)

    def test_a_title_cut_to_its_limit_does_not_end_in_white_space(self) -> None:
        body = docx(document(paragraph("Text")), styles=STYLES)
        name = "x" * 99
        titled = docx(document(paragraph("Text")), styles=STYLES, extras=core_title(f"{name} y"))
        for file_name, content in (
            (f"{name} y.md", b"Text"),
            (f"{name} y.txt", b"Text"),
            (f"{name} y.docx", body),
            ("Roman.docx", titled),
        ):
            with self.subTest(file=file_name[-6:]):
                self.assertEqual(self.repository.preview_v2(file_name, content)["title"], name)


class ImportedWorldRoundTripTests(unittest.TestCase):
    """A world made by an import can be imported again from its own export."""

    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        paths = SQLitePaths.from_data_directory(Path(self.temporary.name))
        SQLiteWorldRepository(paths).prepare()
        self.repository = SQLiteManuscriptImportRepository(paths)
        self.transfer = SQLiteProjectTransferRepository(paths)

    def round_trip(self, publish, file_name: str, content: bytes, title: str, chapters) -> str:
        world = publish(
            file_name,
            content,
            hashlib.sha256(content).hexdigest(),
            title,
            chapters,
            [],
            str(uuid.uuid4()),
            "alice",
        )
        _title, archive = self.transfer.export(world["id"], "alice")
        back = self.transfer.import_archive(archive, "alice").title
        self.assertEqual(world["title"], back, "the title before and after the archive")
        return back

    def test_a_world_named_by_a_blank_file_name_comes_back_from_its_archive(self) -> None:
        text = docx(document(paragraph("Text")), styles=STYLES)
        for name in PYTHON_ONLY:
            with self.subTest(version=2, name=name):
                file_name = f"{name}.md"
                title = self.repository.preview_v2(file_name, b"Text")["title"]
                chapters = [{"sourceIndexes": [0], "title": "Eins", "folderPath": []}]
                back = self.round_trip(
                    self.repository.publish_v2, file_name, b"Text", title, chapters
                )
                self.assertEqual(back, "Manuskript")
            with self.subTest(version=1, name=name):
                title = self.repository.preview(name, text)["title"]
                chapters = [{"sourceIndexes": [0], "title": "Eins"}]
                back = self.round_trip(self.repository.publish, name, text, title, chapters)
                self.assertEqual(back, "Manuskript")

    def test_a_chosen_title_is_the_same_before_and_after_the_archive(self) -> None:
        chapters = [{"sourceIndexes": [0], "title": "Eins", "folderPath": []}]
        for edge in PYTHON_ONLY:
            with self.subTest(edge=edge):
                back = self.round_trip(
                    self.repository.publish_v2, "a.md", b"Text", f"{edge}Roman{edge}", chapters
                )
                self.assertEqual(back, "Roman")
                selection = {"title": edge, "chapters": chapters}
                with self.assertRaisesRegex(InvalidManuscriptSelection, "project title"):
                    self.repository.preview_v2("a.md", b"Text", selection)


class ImportedNameLimitTests(unittest.TestCase):
    """A length limit counts what is left after both sets of white space are trimmed away."""

    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        paths = SQLitePaths.from_data_directory(Path(self.temporary.name))
        self.repository = SQLiteManuscriptImportRepository(paths)

    def test_every_title_limit_counts_the_trimmed_name(self) -> None:
        text_docx = docx(document(paragraph("Text")), styles=STYLES)

        def v1(title: str = "A", chapter: str = "B") -> dict:
            selection = {
                "title": title,
                "chapters": [{"sourceIndexes": [0], "title": chapter}],
            }
            return self.repository.preview("Roman.docx", text_docx, selection)

        def v2(title: str = "A", chapter: str = "B", folder: str = "C") -> dict:
            selection = {
                "title": title,
                "chapters": [{"sourceIndexes": [0], "title": chapter, "folderPath": [folder]}],
            }
            return self.repository.preview_v2("Roman.md", b"Text", selection)

        def heading(text: str) -> dict:
            body = paragraph(text, style="Heading1") + paragraph("Text")
            content = docx(document(body), styles=STYLES)
            return self.repository.preview_v2("Roman.docx", content)

        places = (
            ("v1 project title", 100, lambda name: v1(title=name)),
            ("v1 chapter title", 1000, lambda name: v1(chapter=name)),
            ("v2 project title", 100, lambda name: v2(title=name)),
            ("v2 chapter title", 1000, lambda name: v2(chapter=name)),
            ("heading as chapter title", 1000, heading),
            ("folder name", 1000, lambda name: v2(folder=name)),
        )
        for place, limit, preview in places:
            with self.subTest(place=place):
                # U+FEFF and U+0085 are trimmed away, so a name at the limit still fits.
                preview(f"{BOM}\u0085{BOM}" + "x" * limit)
                with self.assertRaises(InvalidManuscriptSelection):
                    preview("x" * (limit + 1))


class StoredNameTests(unittest.TestCase):
    """What an import stores is trimmed by both sets, and what is then blank is no name."""

    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        paths = SQLitePaths.from_data_directory(Path(self.temporary.name))
        self.repository = SQLiteManuscriptImportRepository(paths)

    def test_every_chosen_name_is_trimmed_and_a_blank_one_refused(self) -> None:
        text_docx = docx(document(paragraph("Text")), styles=STYLES)

        def v1(title: str = "A", chapter: str = "B") -> tuple[str, str]:
            selection = {
                "title": title,
                "chapters": [{"sourceIndexes": [0], "title": chapter}],
            }
            preview = self.repository.preview("Roman.docx", text_docx, selection)
            return preview["title"], preview["chapters"][0]["title"]

        def v2(title: str = "A", chapter: str = "B", folder: str = "C") -> tuple[str, str, str]:
            selection = {
                "title": title,
                "chapters": [{"sourceIndexes": [0], "title": chapter, "folderPath": [folder]}],
            }
            preview = self.repository.preview_v2("Roman.md", b"Text", selection)
            first = preview["chapters"][0]
            return preview["title"], first["title"], first["folderPath"][0]

        places = (
            ("v1 project title", lambda name: v1(title=name)[0]),
            ("v1 chapter title", lambda name: v1(chapter=name)[1]),
            ("v2 project title", lambda name: v2(title=name)[0]),
            ("v2 chapter title", lambda name: v2(chapter=name)[1]),
            ("folder name", lambda name: v2(folder=name)[2]),
        )
        for edge in PYTHON_ONLY:
            for place, stored in places:
                with self.subTest(place=place, edge=edge):
                    self.assertEqual(stored(f"{edge}Name{edge}"), "Name")
                    with self.assertRaises(InvalidManuscriptSelection):
                        stored(edge)

    def test_a_heading_is_trimmed_and_a_blank_one_is_no_title(self) -> None:
        # XML 1.0 and the text reader refuse U+001C to U+001F: U+0085 is what a file can carry.
        edge = "\u0085"

        def headed(heading: str) -> bytes:
            body = paragraph(heading, style="Heading1") + paragraph("Text")
            return docx(document(body), styles=STYLES)

        def first(preview: dict) -> dict:
            return preview["chapters"][0]

        named, blank = headed(f"{edge}Hafen{edge}"), headed(edge)
        self.assertEqual(first(self.repository.preview("Roman.docx", named))["title"], "Hafen")
        self.assertEqual(first(self.repository.preview("Roman.docx", blank))["title"], "Kapitel 1")
        self.assertEqual(first(self.repository.preview_v2("Roman.docx", named))["title"], "Hafen")
        untitled = first(self.repository.preview_v2("Roman.docx", blank))
        self.assertEqual(untitled["title"], "Roman")
        # No title of its own, so the line stays in the text.
        self.assertIn(edge, untitled["body"])
        for source, title in ((f"# {edge}Hafen{edge}", "Hafen"), (f"# {edge}", "Roman")):
            with self.subTest(markdown=source):
                preview = self.repository.preview_v2("Roman.md", f"{source}\n\nText".encode())
                self.assertEqual(first(preview)["title"], title)


class TrimmedNameTests(unittest.TestCase):
    def test_every_character_only_one_of_the_two_sets_takes_is_trimmed(self) -> None:
        for edge in "\ufeff\u0085\u001c\u001d\u001e\u001f":
            with self.subTest(edge=edge):
                self.assertEqual(trimmed_name(f"{edge}Name{edge}"), "Name")
                self.assertEqual(trimmed_name(edge), "")


class MadeNameEdgeTests(unittest.TestCase):
    def test_the_book_metadata_loses_an_edge_byte_order_mark(self) -> None:
        metadata = ManuscriptExportUseCases._epub_metadata(
            {"bookLayout": {"bookTitle": f"{BOM}Buch{BOM}", "author": f"{BOM}Mara{BOM}"}}
        )
        self.assertEqual((metadata["title"], metadata["author"]), ("Buch", "Mara"))
        blank = ManuscriptExportUseCases._epub_metadata({"bookLayout": {"bookTitle": BOM}})
        self.assertEqual(blank["title"], "Manuskript")

    def test_a_stored_book_title_and_author_with_a_control_character_at_the_edge_export(self):
        fixture = json.loads((WIRE / "manuscript/wire.v1.json").read_text(encoding="utf-8"))
        state = {**manuscript(), "bookLayout": fixture["payload"]["bookLayout"]}
        documents = Mock()
        documents.load.side_effect = lambda *_: copy.deepcopy(state)
        documents.revision.return_value = 1

        def write(chapters, metadata, _digest):
            return serialize_epub(chapters, EpubExportOptions(**metadata)).content

        service = ManuscriptExportUseCases(documents, Mock(), write)
        for title, shown in (("Buch\u001f", "Buch"), ("\u001f", "Manuskript")):
            with self.subTest(title=title):
                state["bookLayout"].update(bookTitle=title, author="Mara\u001f")
                preview = service.preview(Path("owned.sqlite"), "epub")
                named = present(preview.get("metadata"))
                self.assertEqual((named["title"], named["author"]), (shown, "Mara"))
                payload: dict[str, object] = {
                    key: preview[key] for key in ("preset", "revision", "sourceSha256")
                }
                payload["acknowledgedWarnings"] = [item["code"] for item in preview["warnings"]]
                _name, book = service.export(Path("owned.sqlite"), payload)
                self.assertTrue(zipfile.is_zipfile(io.BytesIO(book)))

    def test_the_epub_writer_refuses_a_title_that_is_blank_by_either_set(self) -> None:
        for title in (BOM, "\u0085"):
            with self.subTest(title=title), self.assertRaises(InvalidExportContent):
                serialize_epub([ExportChapter("Eins", "Text")], EpubExportOptions(title=title))

    def test_a_new_world_is_not_named_by_a_byte_order_mark(self) -> None:
        self.assertEqual(normalize_create_arguments(f"{BOM} Hafen {BOM}", ""), ("Hafen", ""))
        with self.assertRaises(RequestInvalid):
            normalize_create_arguments(BOM, "")


if __name__ == "__main__":
    unittest.main()
