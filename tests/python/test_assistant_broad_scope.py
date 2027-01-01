from __future__ import annotations

import unittest

import _isolation  # noqa: F401

from quiltor.modules.assistant.batch import broad_scope_message, broad_scope_reply

# An en dash between word joiners (T-534): a range of minutes stays in one piece.
RANGE = "\u2060\u2013\u2060"


class BroadScopeMessageTests(unittest.TestCase):
    def test_the_minutes_range_does_not_break_at_its_dash(self) -> None:
        text = broad_scope_message(12)
        self.assertRegex(text, rf"lokal geschätzt \d+{RANGE}\d+ Minuten\.")
        self.assertNotRegex(text, r"\d+-\d+ Minuten")

    def test_it_ends_with_the_words_of_its_button(self) -> None:
        # The message ends with the label of the second button, so the reader knows which.
        text = broad_scope_message(12)
        self.assertIn("Teil für Teil lesen", text)
        ending = "Wähle einzelne Kapitel aus, oder lass mich alle Kapitel in Teilen lesen."
        self.assertTrue(text.endswith(ending), text)

    def test_a_book_of_one_chapter_is_not_told_of_all_its_chapters(self) -> None:
        text = broad_scope_message(1)
        self.assertTrue(text.startswith("Das betrifft dein ganzes Kapitel. "), text)
        self.assertTrue(text.endswith("oder lass mich das Kapitel in Teilen lesen."), text)
        self.assertRegex(text, rf"lokal geschätzt \d+{RANGE}\d+ Minuten\.")
        self.assertEqual(broad_scope_reply(1)["message"], text)

    def test_the_reply_carries_the_same_text(self) -> None:
        self.assertEqual(broad_scope_reply(12)["message"], broad_scope_message(12))


if __name__ == "__main__":
    unittest.main()
