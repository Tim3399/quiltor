"""The rules the DOCX and EPUB exporters share, checked through both of them."""

from __future__ import annotations

import unittest
from collections import UserList
from collections.abc import Callable
from typing import Any
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.application.manuscript_export import ExportLimitExceeded, InvalidExportContent
from quiltor.domain.text_offsets import utf16_length
from quiltor.infrastructure.exporting import _manuscript as core
from quiltor.infrastructure.exporting._manuscript import ExportChapter
from quiltor.infrastructure.exporting.docx import serialize_docx
from quiltor.infrastructure.exporting.epub import serialize_epub

FORMATS: tuple[tuple[core.ExportFormat, str, Callable[[Any], Any]], ...] = (
    ("DOCX", "A DOCX", serialize_docx),
    ("EPUB", "An EPUB", serialize_epub),
)


def mark(start: Any, end: Any, kind: Any = "bold") -> dict[str, Any]:
    return {"from": start, "to": end, "kind": kind}


def chapter_with(*marks: Any, body: str = "text") -> list[ExportChapter]:
    return [ExportChapter("Title", body, marks)]


class ManuscriptExportCoreTests(unittest.TestCase):
    def assert_refused(self, chapters: Any, error: type[Exception], message: str) -> None:
        """Both exporters refuse with exactly this message; {name} and {a_name} differ."""
        for name, a_name, serialize in FORMATS:
            with self.subTest(name=name, message=message), self.assertRaises(error) as caught:
                serialize(chapters)
            self.assertIs(type(caught.exception), error)
            self.assertEqual(str(caught.exception), message.format(name=name, a_name=a_name))

    def test_malformed_chapters_are_refused_with_the_format_in_the_message(self):
        ordered = "{name} chapters must be an ordered sequence."
        text = "{name} chapter text must be a string."
        marks = "{name} marks must be an ordered sequence."
        for chapters, message in (
            ("chapters", ordered),
            (b"chapters", ordered),
            ({"title": "Title", "body": ""}, ordered),
            ([], "At least one chapter is required for {name} export."),
            (["chapter"], "{a_name} chapter is invalid."),
            ([{"title": "Title"}], "{a_name} chapter is invalid."),
            ([{"title": 1, "body": ""}], text),
            ([{"title": "Title", "body": None}], text),
            ([{"title": "Title", "body": "", "marks": "bold"}], marks),
            ([{"title": "Title", "body": "", "marks": b"bold"}], marks),
            ([{"title": "Title", "body": "", "marks": {}}], marks),
        ):
            self.assert_refused(chapters, InvalidExportContent, message)

    def test_unrepresentable_characters_are_refused_in_title_and_body(self):
        message = "{name} text contains an unrepresentable character."
        for character in ("\r", "\x00", "\x1f", "\ud800", "\udfff", "\ufffe", "\uffff"):
            for chapter in (ExportChapter(character, ""), ExportChapter("", character)):
                self.assert_refused([chapter], InvalidExportContent, message)
        allowed = ExportChapter("\t\n \ud7ff\ue000\ufffd", "\t\n \ud7ff\ue000\ufffd")
        for name, _a_name, serialize in FORMATS:
            with self.subTest(name=name):
                self.assertEqual(serialize([allowed]).counts["chapters"], 1)

    def test_malformed_marks_and_ranges_are_refused(self):
        for malformed in (
            "bold",
            5,
            ["from", "to", "kind"],
            {"from": 0, "to": 1},
            {**mark(0, 1), "id": "one"},
        ):
            self.assert_refused(
                chapter_with(malformed), InvalidExportContent, "{a_name} mark is invalid."
            )
        for start, end, kind in (
            (True, 2, "bold"),
            (0, True, "bold"),
            (0, 1, []),
            (0, 1, "underline"),
            (-1, 1, "bold"),
            (1, 1, "bold"),
            (2, 1, "bold"),
            (0, 5, "bold"),
        ):
            self.assert_refused(
                chapter_with(mark(start, end, kind)),
                InvalidExportContent,
                "{a_name} mark range is invalid.",
            )
        # The second unit of the rat is DC00, that of the skin tone DFFF: the ends of the range.
        for body in ("😀", "\U0001f400", "\U0001f3ff"):
            for start, end in ((1, 2), (0, 1)):
                self.assert_refused(
                    chapter_with(mark(start, end), body=body),
                    InvalidExportContent,
                    "{a_name} mark range is invalid.",
                )

    def test_limits_hold_across_chapters_and_are_reached_exactly(self):
        # Two chapters: 2 chapters, 10 characters, 6 paragraphs and 2 marks in all.
        chapters = chapter_with(mark(0, 1), body="a\n\nb") * 2
        chapters = [ExportChapter("T", chapter.body, chapter.marks) for chapter in chapters]
        for limit, reached, message in (
            ("MAX_CHAPTERS", 2, "The {name} export contains too many chapters."),
            ("MAX_TEXT_CHARS", 10, "The {name} export contains too much text."),
            ("MAX_PARAGRAPHS", 6, "The {name} export contains too many paragraphs."),
            ("MAX_MARKS", 2, "The {name} export contains too many marks."),
        ):
            for name, a_name, serialize in FORMATS:
                with self.subTest(limit=limit, name=name):
                    with patch.object(core, limit, reached):
                        self.assertEqual(serialize(chapters).counts["chapters"], 2)
                    with (
                        patch.object(core, limit, reached - 1),
                        self.assertRaises(ExportLimitExceeded) as caught,
                    ):
                        serialize(chapters)
                    self.assertEqual(
                        str(caught.exception), message.format(name=name, a_name=a_name)
                    )

    def test_an_empty_body_counts_as_one_paragraph(self):
        with patch.object(core, "MAX_PARAGRAPHS", 1):
            self.assert_refused(
                [ExportChapter("Title", "")],
                ExportLimitExceeded,
                "The {name} export contains too many paragraphs.",
            )

    def test_the_text_limit_counts_characters_and_comes_before_the_paragraph_limit(self):
        with patch.object(core, "MAX_TEXT_CHARS", 2):
            for name, _a_name, serialize in FORMATS:
                with self.subTest(name=name):
                    self.assertEqual(serialize([ExportChapter("😀", "😀")]).counts["chapters"], 1)
        with patch.object(core, "MAX_TEXT_CHARS", 1), patch.object(core, "MAX_PARAGRAPHS", 1):
            self.assert_refused(
                [ExportChapter("Title", "")],
                ExportLimitExceeded,
                "The {name} export contains too much text.",
            )

    def test_any_ordered_sequence_of_chapters_and_marks_is_accepted(self):
        chapter = {"title": "Title", "body": "text", "marks": UserList([mark(0, 1)])}
        for name, _a_name, _serialize in FORMATS:
            with self.subTest(name=name):
                (validated,) = core.validated_chapters(UserList([chapter]), name)
                self.assertEqual(validated.marks, (mark(0, 1),))

    def test_limit_values(self):
        self.assertEqual(
            (core.MAX_CHAPTERS, core.MAX_PARAGRAPHS, core.MAX_TEXT_CHARS, core.MAX_MARKS),
            (10_000, 100_000, 10_000_000, 500_000),
        )

    def test_limits_are_checked_before_mark_normalization(self):
        for limit in ("MAX_TEXT_CHARS", "MAX_PARAGRAPHS", "MAX_MARKS"):
            for name, _a_name, serialize in FORMATS:
                with (
                    self.subTest(limit=limit, name=name),
                    patch.object(core, limit, 1),
                    patch.object(core, "_merged_marks") as normalize_marks,
                    self.assertRaises(ExportLimitExceeded),
                ):
                    serialize(chapter_with(mark(0, 1), mark(1, 2), body="a\n\nb"))
                normalize_marks.assert_not_called()

    def test_overlapping_and_touching_marks_are_merged_per_kind(self):
        marks = (
            mark(6, 8),
            mark(3, 5),
            mark(0, 3),
            mark(1, 2),
            mark(4, 7, "italic"),
            mark(0, 1, "italic"),
        )
        for name, _a_name, _serialize in FORMATS:
            with self.subTest(name=name):
                (chapter,) = core.validated_chapters(chapter_with(*marks, body="abcdefgh"), name)
                self.assertEqual(
                    chapter.marks,
                    (mark(0, 5), mark(6, 8), mark(0, 1, "italic"), mark(4, 7, "italic")),
                )
                self.assertEqual((chapter.title, chapter.body), ("Title", "abcdefgh"))

    def test_marks_are_cut_to_consecutive_paragraphs(self):
        # The paragraphs are at 0-4, 6-6, 8-11 and 13-15.
        chapter = ExportChapter(
            "Title",
            "😀ab\n\n\n\ndef\n\ngh",
            (
                mark(0, 2),
                mark(3, 9),
                mark(10, 14),
                mark(4, 6, "italic"),
                mark(8, 11, "italic"),
            ),
        )
        self.assertEqual(
            list(core.marked_paragraphs(chapter)),
            [
                ("😀ab", (mark(0, 2), mark(3, 4))),
                ("", (mark(0, 0),)),
                ("def", (mark(0, 1), mark(2, 3), mark(0, 3, "italic"))),
                ("gh", (mark(0, 1),)),
            ],
        )

    def test_the_search_for_marks_continues_where_the_last_paragraph_ended(self):
        # Otherwise a long chapter is searched from its start for every paragraph.
        marks = {"bold": [mark(0, 1), mark(2, 6), mark(7, 8)], "italic": []}
        indexes = {"bold": 0, "italic": 0}
        core._marks_in_range(marks, indexes, 0, 3)
        self.assertEqual(indexes, {"bold": 1, "italic": 0})
        core._marks_in_range(marks, indexes, 5, 8)
        self.assertEqual(indexes, {"bold": 3, "italic": 0})

    def test_runs_change_where_a_mark_starts_or_ends(self):
        bold, italic, plain = frozenset({"bold"}), frozenset({"italic"}), frozenset()
        marks = (mark(2, 4), mark(5, 6), mark(3, 5, "italic"))
        self.assertEqual(
            list(core.formatted_runs("😀abcd", marks)),
            [
                ("😀", plain),
                ("a", bold),
                ("b", bold | italic),
                ("c", italic),
                ("d", bold),
            ],
        )
        self.assertEqual(list(core.formatted_runs("ab", ())), [("ab", plain)])
        self.assertEqual(
            list(core.formatted_runs("ab", (mark(0, 1),))), [("a", bold), ("b", plain)]
        )
        self.assertEqual(list(core.formatted_runs("", ())), [])

    def test_utf16_length_counts_as_javascript_does(self):
        for text, length in (
            ("", 0),
            ("aß中", 3),
            ("😀a", 3),
            ("\ud800", 1),
            ("\ude00😀\ud83d", 4),
        ):
            with self.subTest(text=ascii(text)):
                self.assertEqual(utf16_length(text), length)

    def test_utf16_primitives_preserve_sparse_and_nonboundary_offset_behavior(self):
        self.assertEqual(core._python_indexes("", {0, 1}), {0: 0})
        self.assertEqual(core._python_indexes("😀AB😀C", {0, 1, 3, 5, 7, 99}), {0: 0, 3: 2, 7: 5})
        self.assertEqual(core._python_indexes("\uff21b", {0, 1, 2}), {0: 0, 1: 1, 2: 2})
        encoded = "😀AB😀C".encode("utf-16-le")
        self.assertEqual(
            [core._utf16_boundary(encoded, offset) for offset in (-1, 0, 1, 2, 5, 7, 99)],
            [True, True, False, True, False, True, True],
        )
        # A full-width letter lies above the surrogates and is one unit.
        self.assertTrue(core._utf16_boundary("\uff21\uff22".encode("utf-16-le"), 1))


if __name__ == "__main__":
    unittest.main()
