"""T-295: one rule for counting words, shared with the client by contracts/fixtures."""

import json
import unittest
from pathlib import Path

import _isolation  # noqa: F401

from quiltor.domain.white_space import word_count
from quiltor.infrastructure.importing.text_formats import parse_text_units

FIXTURE = Path(__file__).parents[2] / "contracts" / "fixtures" / "word-count.v1.json"
VECTORS = json.loads(FIXTURE.read_text(encoding="utf-8"))["vectors"]


class WordCountTests(unittest.TestCase):
    def test_every_vector_counts_as_the_client_counts_it(self):
        for vector in VECTORS:
            with self.subTest(vector["name"]):
                self.assertEqual(word_count(vector["text"]), vector["words"])

    def test_an_import_counts_by_the_same_rule(self):
        parsed = parse_text_units("a.txt", "Anna \u2013 und Ben, z.B. heute.".encode())
        self.assertEqual(parsed.source_words, 6)


if __name__ == "__main__":
    unittest.main()
