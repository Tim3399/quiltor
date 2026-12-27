"""T-295: one rule for counting words, shared with the client by contracts/fixtures."""

import json
import tempfile
import unittest
from pathlib import Path

import _isolation  # noqa: F401
from test_manuscript_import import document, docx, paragraph

from quiltor.domain.white_space import word_count
from quiltor.infrastructure.importing.docx import parse_docx, parse_docx_units
from quiltor.infrastructure.importing.text_formats import parse_markdown_units, parse_text_units
from quiltor.infrastructure.persistence.manuscript_import import SQLiteManuscriptImportRepository
from quiltor.infrastructure.persistence.sqlite.config import SQLitePaths

FIXTURE = Path(__file__).parents[2] / "contracts" / "fixtures" / "word-count.v1.json"
VECTORS = json.loads(FIXTURE.read_text(encoding="utf-8"))["vectors"]


class WordCountTests(unittest.TestCase):
    def test_every_vector_counts_as_the_client_counts_it(self):
        for vector in VECTORS:
            with self.subTest(vector["name"]):
                self.assertEqual(word_count(vector["text"]), vector["words"])

    def test_every_import_counts_by_the_same_rule(self):
        # A dash between spaces is a word: four by this rule, three by the old letters-only one.
        text = "Anna \u2013 und Ben"
        word = docx(document(paragraph(text)))
        for name, parsed in (
            ("txt", parse_text_units("a.txt", text.encode())),
            ("markdown", parse_markdown_units("a.md", text.encode())),
            ("docx", parse_docx("a.docx", word)),
            ("docx units", parse_docx_units("a.docx", word)),
        ):
            with self.subTest(name):
                self.assertEqual(parsed.source_words, 4)

    def test_both_previews_count_the_imported_words_by_the_same_rule(self):
        word = docx(document(paragraph("Anna \u2013 und Ben")))
        with tempfile.TemporaryDirectory() as directory:
            repository = SQLiteManuscriptImportRepository(
                SQLitePaths.from_data_directory(Path(directory))
            )
            for name, preview in (("v1", repository.preview), ("v2", repository.preview_v2)):
                with self.subTest(name):
                    self.assertEqual(preview("a.docx", word)["counts"]["importedWords"], 4)


if __name__ == "__main__":
    unittest.main()
