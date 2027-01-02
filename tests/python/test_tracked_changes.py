"""The DOCX import accepts tracked changes and says how many (T-202)."""

from __future__ import annotations

import json
import tempfile
import unittest
import uuid
from pathlib import Path
from xml.etree import ElementTree as ET

import _isolation  # noqa: F401

from quiltor.application.manuscript_import import (
    TrackedChangesManuscriptContent,
    UnsupportedManuscriptContent,
)
from quiltor.infrastructure.importing.docx import parse_docx, parse_docx_units
from quiltor.infrastructure.importing.tracked_changes import W, accept_tracked_changes
from quiltor.infrastructure.persistence.manuscript_import import SQLiteManuscriptImportRepository
from quiltor.infrastructure.persistence.sqlite import manuscript
from quiltor.infrastructure.persistence.sqlite.config import SQLitePaths
from tests.python.test_manuscript_import import (
    NOTES_WITH_ONE,
    STYLES,
    WORD_FIXTURES,
    document,
    docx,
    paragraph,
)

FIXTURE = WORD_FIXTURES / "tracked-changes.xml"
SHARED_PREVIEW = (
    Path(__file__).resolve().parents[2]
    / "contracts/fixtures/application-api/manuscript-import/preview-tracked-changes.v2.json"
)
ACCEPTED = [
    "Der Hafen",
    "Der Morgen lag sehr still über dem Hafen.",
    "Mara wartete, bis das Boot kam.",
    "Eine Möwe schrie.",
    "Niemand antwortete.",
    "Brot",
    "Wasser",
    "Halt! Sie blieb stehen.",
]


def run(text: str, look: str = "") -> str:
    return f'<w:r>{look}<w:t xml:space="preserve">{text}</w:t></w:r>'


def deleted_run(text: str) -> str:
    return f'<w:r><w:delText xml:space="preserve">{text}</w:delText></w:r>'


def change(kind: str, content: str, author: str = "L") -> str:
    return f'<w:{kind} w:id="1" w:author="{author}">{content}</w:{kind}>'


def block(content: str, *, mark: str = "", style: str = "") -> str:
    """A paragraph; `mark` names the change of its paragraph mark."""

    styled = f'<w:pStyle w:val="{style}"/>' if style else ""
    marked = f'<w:rPr><w:{mark} w:id="2" w:author="L"/></w:rPr>' if mark else ""
    return f"<w:p><w:pPr>{styled}{marked}</w:pPr>{content}</w:p>"


def read(body: str, **parts):
    return parse_docx_units("Roman.docx", docx(document(body), styles=STYLES, **parts))


def list_entry(text: str, change: str = "") -> str:
    """An entry of a list; `change` stands in its paragraph properties beside the list."""

    became = '<w:ins w:id="1" w:author="L"/>'
    numbering = f'<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/>{became}</w:numPr>'
    return f"<w:p><w:pPr>{numbering}{change}</w:pPr>{run(text)}</w:p>"


class CountedName(str):
    """A name that counts how often it is compared with another."""

    compared = 0
    __hash__ = str.__hash__

    def __eq__(self, other: object) -> bool:
        CountedName.compared += 1
        return str.__eq__(self, other)

    def __ne__(self, other: object) -> bool:
        CountedName.compared += 1
        return str.__ne__(self, other)


class TrackedChangesTests(unittest.TestCase):
    def assert_reads(self, body: str, texts: list[str], number: int):
        parsed = read(body)
        self.assertEqual([unit.text for unit in parsed.units], texts)
        self.assertEqual(parsed.tracked_changes, number)
        return parsed

    def fixture(self) -> bytes:
        return docx(FIXTURE.read_text(encoding="utf-8"), styles=STYLES)

    def test_a_file_with_changes_of_every_kind_reads_as_accepted(self):
        parsed = parse_docx_units("Roman.docx", self.fixture())
        self.assertEqual([unit.text for unit in parsed.units], ACCEPTED)
        self.assertEqual(parsed.tracked_changes, 9)
        self.assertEqual(parsed.units[1].marks, ({"from": 20, "to": 26, "kind": "italic"},))
        self.assertEqual(parsed.units[7].marks, ({"from": 0, "to": 5, "kind": "bold"},))
        # Changes are no loss: only the list and the comments are.
        self.assertEqual(
            {warning["code"] for warning in parsed.warnings}, {"comments", "numbering"}
        )

    def test_a_file_without_changes_counts_none(self):
        self.assert_reads(paragraph("Der Morgen."), ["Der Morgen."], 0)

    def test_inserted_and_deleted_text(self):
        body = block(
            run("A ") + change("ins", run("neu ")) + change("del", deleted_run("alt ")) + run("Z")
        )
        self.assert_reads(body, ["A neu Z"], 2)
        # Inserted by one person and deleted by another: only the deletion is left to accept.
        body = block(run("A") + change("ins", change("del", deleted_run(" weg"), "B")))
        self.assert_reads(body, ["A"], 1)

    def test_a_change_inside_a_link_or_a_content_control(self):
        inner = change("ins", run("neu")) + change("del", deleted_run("alt"))
        for wrapped in (
            f"<w:hyperlink>{inner}</w:hyperlink>",
            f"<w:sdt><w:sdtContent>{inner}</w:sdtContent></w:sdt>",
        ):
            with self.subTest(wrapped=wrapped):
                self.assert_reads(block(run("A ") + wrapped), ["A neu"], 2)
        gone = block(run("A") + f"<w:hyperlink>{change('del', deleted_run('Link'))}</w:hyperlink>")
        self.assertEqual(self.assert_reads(gone, ["A"], 1).warnings, ())

    def test_deleted_images_and_fields_are_no_loss(self):
        body = block(run("A") + change("del", "<w:r><w:drawing/></w:r><w:r><w:fldChar/></w:r>"))
        self.assertEqual(self.assert_reads(body, ["A"], 1).warnings, ())

    def test_a_move_counts_once_and_stands_only_in_its_new_place(self):
        body = (
            block(change("moveFrom", run("Zuerst.")), mark="moveFrom")
            + block(run("Danach."))
            + block(change("moveTo", run("Zuerst.")), mark="moveTo")
        )
        self.assert_reads(body, ["Danach.", "Zuerst."], 1)
        # Together with an insertion (F-413-1).
        self.assert_reads(
            body + block(change("ins", run("Neu.")), mark="ins"), ["Danach.", "Zuerst.", "Neu."], 2
        )
        within = block(change("moveFrom", run("Er ")) + run("ging ") + change("moveTo", run("Er ")))
        self.assert_reads(within, ["ging Er "], 1)

    def test_a_piece_over_several_paragraphs_counts_once_and_one_person_at_a_time(self):
        piece = block(change("ins", run("Eins.")), mark="ins") + block(
            change("ins", run("Zwei.")), mark="ins"
        )
        self.assert_reads(piece, ["Eins.", "Zwei."], 1)
        parted = block(change("ins", run("a")) + run("b") + change("ins", run("c")))
        self.assert_reads(parted, ["abc"], 2)
        two = block(change("ins", run("a"), "A") + change("ins", run("b"), "B"))
        self.assert_reads(two, ["ab"], 2)

    def test_each_name_is_compared_once_per_change(self):
        def comparisons(runs: int) -> int:
            root = ET.fromstring(
                document(block(change("ins", run("a")) + change("ins", run("b") * runs)))
            )
            for element in root.iter(f"{W}ins"):
                element.set(f"{W}author", CountedName("Lektorat"))
            body = root.find(f"{W}body")
            assert body is not None
            CountedName.compared = 0
            self.assertEqual(accept_tracked_changes(body), 1)
            return CountedName.compared

        few = comparisons(3)
        self.assertGreater(few, 0)
        self.assertEqual(comparisons(300), few)

    def test_insertions_within_insertions(self):
        inner = change("ins", run("b") + change("ins", run("c"), "C") + run("d"), "B")
        self.assert_reads(block(run("a") + change("ins", inner + run("e"))), ["abcde"], 4)

    def test_neighbouring_list_entries_are_one_piece(self):
        entries = "".join(list_entry(text) for text in ("Brot", "Salz", "Wein"))
        self.assert_reads(entries, ["Brot", "Salz", "Wein"], 1)
        self.assert_reads(
            entries + paragraph("Danach.") + list_entry("Öl"),
            ["Brot", "Salz", "Wein", "Danach.", "Öl"],
            2,
        )
        # The same with an unchanged paragraph that has properties of its own.
        between = list_entry("Brot") + block(run("Danach.")) + list_entry("Öl")
        self.assert_reads(between, ["Brot", "Danach.", "Öl"], 2)
        former = '<w:pPrChange w:id="2" w:author="L"><w:pPr/></w:pPrChange>'
        self.assert_reads(list_entry("Brot", former) + list_entry("Salz"), ["Brot", "Salz"], 1)
        layout = f"<w:p><w:pPr>{former}</w:pPr>{run('Salz')}</w:p>"
        self.assert_reads(layout + list_entry("Brot"), ["Salz", "Brot"], 1)

    def test_two_people_on_one_stretch_count_once_each(self):
        former = '<w:pPrChange w:id="2" w:author="A"><w:pPr/></w:pPrChange>'
        entries = "".join(list_entry(text, former) for text in ("Brot", "Salz", "Wein"))
        self.assert_reads(entries, ["Brot", "Salz", "Wein"], 2)

        def look(author: str) -> str:
            return (
                f'<w:rPr><w:rPrChange w:id="1" w:author="{author}"><w:rPr/></w:rPrChange></w:rPr>'
            )

        def bold(text: str, mark: str) -> str:
            return f"<w:p><w:pPr>{mark}</w:pPr>{run(text, look('A'))}</w:p>"

        for mark, number in ((look("B"), 2), (look("A"), 1), ("", 1)):
            with self.subTest(mark=mark):
                self.assert_reads(bold("a", mark) + bold("b", mark), ["a", "b"], number)
        # What lies between two pieces of one person separates them, on the mark as well.
        other = block(run("b", look("B")))
        self.assert_reads(bold("a", look("A")) + other + bold("c", ""), ["a", "b", "c"], 3)
        self.assert_reads(
            bold("a", look("B")) + paragraph("b") + bold("c", look("B")), ["a", "b", "c"], 4
        )
        # An earlier mark is continued by the first run of the next paragraph only.
        in_turn = "".join(run(text, look(author)) for text, author in ("bA", "cB", "dA"))
        self.assert_reads(bold("a", look("A")) + block(in_turn), ["a", "bcd"], 3)

    def test_deleted_paragraph_marks_join_paragraphs(self):
        self.assert_reads(block(run("Der "), mark="del") + block(run("Hafen.")), ["Der Hafen."], 1)
        three = block(run("a"), mark="del") + block(run("b"), mark="del") + block(run("c"))
        # The text between the two marks stays, so these are two deletions.
        self.assert_reads(three, ["abc"], 2)
        # A whole deleted paragraph leaves nothing, not even an empty one.
        whole = (
            paragraph("A") + block(change("del", deleted_run("weg")), mark="del") + paragraph("Z")
        )
        self.assert_reads(whole, ["A", "Z"], 1)
        # Only its text was deleted: the empty paragraph is there, as in Word.
        self.assert_reads(paragraph("A") + block(change("del", deleted_run("weg"))), ["A", ""], 1)
        # Inserted by one and deleted by another.
        both = '<w:p><w:pPr><w:rPr><w:ins w:id="1" w:author="A"/><w:del w:id="2" w:author="B"/>'
        self.assert_reads(f"{both}</w:rPr></w:pPr>{run('a')}</w:p>" + block(run("b")), ["ab"], 1)

    def test_the_mark_that_stays_decides_whether_it_is_a_heading(self):
        parsed = self.assert_reads(
            block(run("Der "), mark="del") + block(run("Hafen"), style="Heading1"), ["Der Hafen"], 1
        )
        self.assertTrue(parsed.units[0].is_heading)

    def test_a_deleted_mark_at_the_end_keeps_the_text_before_it(self):
        self.assert_reads(paragraph("A") + block(run("Ende."), mark="del"), ["A", "Ende."], 1)
        gone = paragraph("A") + block(change("del", deleted_run("Ende.")), mark="del")
        self.assert_reads(gone, ["A"], 1)
        comment = '<w:r><w:commentReference w:id="0"/></w:r>'
        self.assert_reads(paragraph("A") + block(comment, mark="del"), ["A"], 1)
        # What is left need not be text.
        for content, text, code in (
            ("<w:drawing/>", "", "images"),
            ('<w:sym w:font="Wingdings" w:char="F04A"/>', "\ufffd", "formatting"),
            ('<w:footnoteReference w:id="1"/>', "", "footnotes_endnotes"),
        ):
            with self.subTest(content=content):
                body = paragraph("A") + block(f"<w:r>{content}</w:r>", mark="del")
                parsed = self.assert_reads(body, ["A", text], 1)
                self.assertEqual({warning["code"] for warning in parsed.warnings}, {code})

    def test_a_changed_look_keeps_the_new_one_and_is_no_loss(self):
        look = '<w:rPr><w:b/><w:rPrChange w:id="1" w:author="L"><w:rPr><w:i/></w:rPr></w:rPrChange></w:rPr>'
        parsed = self.assert_reads(block(run("Halt!", look)), ["Halt!"], 1)
        self.assertEqual(parsed.units[0].marks, ({"from": 0, "to": 5, "kind": "bold"},))
        self.assertEqual(parsed.warnings, ())
        layout = (
            '<w:p><w:pPr><w:pStyle w:val="Heading1"/><w:pPrChange w:id="1" w:author="L"><w:pPr/>'
            f"</w:pPrChange></w:pPr>{run('Der Hafen')}</w:p>"
        )
        parsed = self.assert_reads(layout, ["Der Hafen"], 1)
        self.assertTrue(parsed.units[0].is_heading)
        self.assertEqual(parsed.warnings, ())
        section = '<w:sectPr><w:sectPrChange w:id="1" w:author="L"><w:sectPr/></w:sectPrChange></w:sectPr>'
        body = document(paragraph("A")).replace("<w:sectPr/>", section)
        self.assertEqual(parse_docx_units("A.docx", docx(body)).tracked_changes, 1)
        # Word sets it on the run of a comment mark too, which holds no text.
        mark = f"<w:r>{look}<w:commentReference w:id='0'/></w:r>"
        self.assert_reads(block(run("A") + mark), ["A"], 0)

    def test_changes_in_a_footnote_are_part_of_the_lost_note(self):
        changed = NOTES_WITH_ONE.replace(
            b"<w:r><w:t>Anmerkung</w:t></w:r>", change("ins", run("Neu")).encode()
        )
        self.assertNotEqual(changed, NOTES_WITH_ONE)
        body = block(run("A") + '<w:r><w:footnoteReference w:id="1"/></w:r>')
        parsed = read(body, extras={"word/footnotes.xml": changed})
        self.assertEqual(parsed.tracked_changes, 0)
        self.assertEqual({w["code"] for w in parsed.warnings}, {"footnotes_endnotes"})

    def test_a_note_whose_reference_was_deleted_is_no_loss(self):
        reference = '<w:r><w:footnoteReference w:id="1"/></w:r>'
        note = {"word/footnotes.xml": NOTES_WITH_ONE}
        parsed = read(block(run("A") + change("del", reference)), extras=note)
        self.assertEqual((parsed.tracked_changes, parsed.warnings), (1, ()))
        # Moved, or referred to a second time, the note is still there.
        for kept in (
            change("moveFrom", reference) + run("B") + change("moveTo", reference),
            change("del", reference) + reference,
        ):
            with self.subTest(kept=kept):
                parsed = read(block(run("A") + kept), extras=note)
                self.assertEqual({w["code"] for w in parsed.warnings}, {"footnotes_endnotes"})

    def test_a_deleted_note_is_told_from_the_other_kind_with_the_same_number(self):
        """Word numbers footnotes and endnotes on their own."""
        parts = {
            "word/footnotes.xml": NOTES_WITH_ONE,
            "word/endnotes.xml": NOTES_WITH_ONE.replace(b"footnote", b"endnote"),
        }
        foot, end = (
            f'<w:r><w:{kind}Reference w:id="1"/></w:r>' for kind in ("footnote", "endnote")
        )
        for name, content, count in (
            ("both kept", foot + end, 2),
            ("the footnote deleted", change("del", foot) + end, 1),
            ("the endnote deleted", foot + change("del", end), 1),
            ("both deleted", change("del", foot + end), 0),
        ):
            with self.subTest(name):
                parsed = read(block(run("A") + content), extras=parts)
                counts = [w["count"] for w in parsed.warnings if w["code"] == "footnotes_endnotes"]
                self.assertEqual(sum(counts), count)

    def test_a_comment_counts_once_and_a_deleted_one_not_at_all(self):
        parts = {f"word/comments{name}.xml": b"<comments/>" for name in ("", "Extended", "Ids")}
        start = '<w:commentRangeStart w:id="{0}"/>'
        end = '<w:commentRangeEnd w:id="{0}"/><w:r><w:commentReference w:id="{0}"/></w:r>'
        word = start + run("A") + end
        for name, body, count in (
            ("one on a word", block(word.format(1)), 1),
            ("one over two paragraphs", start.format(1) + block(run("A") + end.format(1)), 1),
            ("two", block(word.format(1) + word.format(2)), 2),
            ("one of two deleted", block(word.format(1) + change("del", word.format(2))), 1),
            ("deleted", block(run("A") + change("del", word.format(1))), 0),
            ("in the part only", block(run("A")), 1),
        ):
            with self.subTest(name):
                counts = [w["count"] for w in read(body, extras=parts).warnings]
                self.assertEqual(counts, [count] if count else [])

    def test_a_table_of_contents_is_refused_as_one_whatever_was_changed_in_it(self):
        for inner in (
            change("ins", run("Kapitel 1")),
            change("moveTo", run("Kapitel 1")),
            run("Kapitel 1"),
        ):
            contents = f"<w:sdt><w:sdtContent>{block(inner)}</w:sdtContent></w:sdt>"
            with (
                self.subTest(inner=inner),
                self.assertRaises(UnsupportedManuscriptContent) as raised,
            ):
                read(contents + paragraph("A"))
            self.assertEqual(raised.exception.code, "manuscript_import.unsupported_content")

    def test_a_table_is_refused_as_a_table_whatever_was_changed_in_it(self):
        cell = block(change("ins", run("Zelle")))
        table = (
            '<w:tbl><w:tr><w:trPr><w:ins w:id="1" w:author="L"/></w:trPr>'
            f"<w:tc><w:tcPr><w:cellIns w:id='2' w:author='L'/></w:tcPr>{cell}</w:tc></w:tr></w:tbl>"
        )
        with self.assertRaises(UnsupportedManuscriptContent) as raised:
            read(paragraph("A") + table)
        self.assertEqual(raised.exception.code, "manuscript_import.unsupported_content")

    def test_a_change_that_cannot_be_settled_is_refused_and_named(self):
        for name, body in {
            "paragraphs inside a change": change("ins", block(run("A"))),
            "a moved paragraph as a whole": change("moveFrom", block(run("A"))),
            "deleted text without a deletion": block(deleted_run("alt")),
            "a change in the look of a run": block(run("A", '<w:rPr><w:ins w:id="1"/></w:rPr>')),
        }.items():
            with self.subTest(name), self.assertRaises(TrackedChangesManuscriptContent) as raised:
                read(paragraph("Z") + body)
            self.assertEqual(raised.exception.code, "manuscript_import.tracked_changes")

    def test_the_first_contract_goes_on_refusing(self):
        """Its answer has no place for the number, and nothing is accepted in silence."""

        with self.assertRaises(UnsupportedManuscriptContent):
            parse_docx("Roman.docx", self.fixture())

    def test_the_shared_preview_is_what_the_server_answers(self):
        """The client reads the same file (manuscriptImport.test.ts)."""

        expected = json.loads(SHARED_PREVIEW.read_text(encoding="utf-8"))["preview"]
        body = block(run("Der Hafen"), style="Heading1") + block(
            run("Der Morgen lag ")
            + change("ins", run("still "))
            + change("del", deleted_run("ruhig "))
            + run("über dem Hafen.")
        )
        content = docx(document(body), styles=STYLES)
        with tempfile.TemporaryDirectory() as folder:
            paths = SQLitePaths.from_data_directory(Path(folder))
            answer = SQLiteManuscriptImportRepository(paths).preview_v2("Hafenroman.docx", content)
        # The hash belongs to the packed bytes, which carry the time of packing.
        del answer["sourceSha256"], expected["sourceSha256"]
        self.assertEqual(json.loads(json.dumps(answer)), expected)

    def test_the_preview_says_the_number_and_the_new_project_holds_the_accepted_text(self):
        with tempfile.TemporaryDirectory() as folder:
            paths = SQLitePaths.from_data_directory(Path(folder))
            repository = SQLiteManuscriptImportRepository(paths)
            content = self.fixture()
            preview = repository.preview_v2("Roman.docx", content)
            self.assertEqual(preview["trackedChanges"], 9)
            self.assertNotIn(
                "trackedChanges",
                repository.preview_v2("Roman.docx", docx(document(paragraph("A")))),
            )
            world = repository.publish_v2(
                "Roman.docx",
                content,
                preview["sourceSha256"],
                preview["title"],
                [
                    {key: chapter[key] for key in ("sourceIndexes", "title", "folderPath")}
                    for chapter in preview["chapters"]
                ],
                [warning["code"] for warning in preview["warnings"]],
                str(uuid.uuid4()),
                "alice",
            )
            stored = manuscript.load(paths.worlds / f"{world['id']}.sqlite3")
        self.assertEqual(stored["chapters"][0]["body"], "\n\n".join(ACCEPTED[1:]))


if __name__ == "__main__":
    unittest.main()
