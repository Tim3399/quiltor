"""Names the server makes or takes are trimmed by the white space the client knows.

The client refuses a title that its `trim()` would still shorten. `str.strip()` leaves a
U+FEFF at the edge, so the server has to trim by the ECMAScript set.
"""

from __future__ import annotations

import io
import tempfile
import unittest
import zipfile
from pathlib import Path

import _isolation  # noqa: F401

from quiltor.application.errors import RequestInvalid
from quiltor.application.manuscript_export import ManuscriptExportUseCases
from quiltor.application.manuscript_import import InvalidManuscriptSelection
from quiltor.infrastructure.exporting.docx import ExportChapter
from quiltor.infrastructure.exporting.epub import EpubExportOptions, serialize_epub
from quiltor.infrastructure.importing.docx import parse_docx_units
from quiltor.infrastructure.persistence.manuscript_import import SQLiteManuscriptImportRepository
from quiltor.infrastructure.persistence.sqlite.config import SQLitePaths
from quiltor.infrastructure.persistence.sqlite.world_creation import normalize_create_arguments
from tests.python.test_manuscript_import import STYLES, document, docx, paragraph

BOM = "\ufeff"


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
        core = (
            '<cp:coreProperties xmlns:cp="urn:x" xmlns:dc="http://purl.org/dc/elements/1.1/">'
            f"<dc:title>{BOM}Roman</dc:title></cp:coreProperties>"
        ).encode()
        body = paragraph(f"{BOM}Hafen{BOM}", style="Heading1") + paragraph("Text")
        content = docx(document(body), styles=STYLES, extras={"docProps/core.xml": core})
        preview = self.repository.preview("Roman.docx", content)
        self.assertEqual(preview["title"], "Roman")
        self.assertEqual(preview["chapters"][0]["title"], "Hafen")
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


class ImportedNameLimitTests(unittest.TestCase):
    """A length limit counts what the client's `trim()` leaves, not what `str.strip()` leaves."""

    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        paths = SQLitePaths.from_data_directory(Path(self.temporary.name))
        self.repository = SQLiteManuscriptImportRepository(paths)

    def test_every_title_limit_counts_by_the_white_space_the_client_knows(self) -> None:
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
                # U+FEFF is trimmed away, so a name at the limit still fits.
                preview(BOM + "x" * limit)
                # U+0085 is kept, so the same name is one character too long.
                with self.assertRaises(InvalidManuscriptSelection):
                    preview("\u0085" + "x" * limit)


class MadeNameEdgeTests(unittest.TestCase):
    def test_the_book_metadata_loses_an_edge_byte_order_mark(self) -> None:
        metadata = ManuscriptExportUseCases._epub_metadata(
            {"bookLayout": {"bookTitle": f"{BOM}Buch{BOM}", "author": f"{BOM}Mara{BOM}"}}
        )
        self.assertEqual((metadata["title"], metadata["author"]), ("Buch", "Mara"))
        blank = ManuscriptExportUseCases._epub_metadata({"bookLayout": {"bookTitle": BOM}})
        self.assertEqual(blank["title"], "Manuskript")

    def test_a_book_title_the_client_takes_as_text_still_builds(self) -> None:
        state = {"bookLayout": {"bookTitle": "\u0085"}}
        metadata = ManuscriptExportUseCases._epub_metadata(state)
        self.assertEqual(metadata["title"], "\u0085")
        book = serialize_epub([ExportChapter("Eins", "Text")], EpubExportOptions(**metadata))
        self.assertTrue(zipfile.is_zipfile(io.BytesIO(book.content)))

    def test_a_new_world_is_not_named_by_a_byte_order_mark(self) -> None:
        self.assertEqual(normalize_create_arguments(f"{BOM} Hafen {BOM}", ""), ("Hafen", ""))
        with self.assertRaises(RequestInvalid):
            normalize_create_arguments(BOM, "")


if __name__ == "__main__":
    unittest.main()
