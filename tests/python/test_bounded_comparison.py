"""A comparison of earlier versions has a limit, in work and in places (T-692)."""

from __future__ import annotations

import contextlib
import difflib
import json
import random
import re
import sys
import threading
import time
import tracemalloc
import unittest
from types import SimpleNamespace
from typing import cast
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.application.history import HistoryComparisonBusy
from quiltor.application.history.comparison_slots import (
    COMPARISONS_AT_ONCE,
    ComparisonSlots,
)
from quiltor.application.history.types import DiffFile, DiffInputs, HistoryContext, HistoryDiff
from quiltor.infrastructure.backup import comparison
from quiltor.infrastructure.backup.comparison import (
    Effort,
    LineComparison,
    TooMuchWork,
    WordComparison,
)
from quiltor.infrastructure.backup.snapshots import SnapshotStore
from tests.python.test_audit268_identity_support import SESSION_COOKIE, HostedHarness

WAIT = 30
CHAPTER = 8 * 1024 * 1024


def prose(seed: int, words: int, vocabulary: int = 4000) -> str:
    """Words as often as in a language: few very frequent ones, many rare ones."""
    pick = random.Random(seed)
    known = [f"wort{number}" for number in range(vocabulary)]
    weights = [1 / (rank + 1) for rank in range(vocabulary)]
    chosen = pick.choices(known, weights, k=words)
    lines = [" ".join(chosen[at : at + 80]) for at in range(0, words, 80)]
    return "\n\n".join(lines)


def numbers(seed: int, lines: int) -> str:
    return "\n".join(random.Random(seed).choices([f"z{n}" for n in range(300)], k=lines))


def many_words(seed: int) -> str:
    """About 95,000 different words, close to the most that fits for two such texts."""
    first = 16**6 * seed
    words = random.Random(seed).choices(range(first, first + 95_000), k=CHAPTER // 8)
    return " ".join(f"{word:x}" for word in words)


def many_lines(seed: str) -> str:
    """Close to the most lines that fit for two texts, all different."""
    return "\n".join(f"{seed}{number:040} {seed}{number:043}" for number in range(99_000))


def exactly(old: str, new: str) -> int:
    """How many words and blanks `difflib` marks without any limit."""
    texts = [re.findall(r"\S+|\n|[^\S\n]+", text) for text in (old, new)]
    matcher = difflib.SequenceMatcher(None, *texts, autojunk=False)
    return sum(i2 - i1 + j2 - j1 for tag, i1, i2, j1, j2 in matcher.get_opcodes() if tag != "equal")


class ComparisonWork(unittest.TestCase):
    def compare(self, old: str, new: str) -> HistoryDiff:
        """The answer for one chapter, as the store renders it."""
        return self.compare_all([(old, new)])

    def compare_all(
        self, texts: list[tuple[str, str]], *, word_diff: bool = True, title: str = "A"
    ) -> HistoryDiff:
        blobs: dict[str, bytes] = {}
        files = []
        for number, (old, new) in enumerate(texts, 1):
            blobs[f"old {number}"], blobs[f"new {number}"] = old.encode(), new.encode()
            path = f"manuscripts/{number:02} - {title}.md"
            files.append(DiffFile(path, f"old {number}", f"new {number}", None))
        with patch.object(SnapshotStore, "_read_blob", lambda _store, _ctx, name: blobs[name]):
            return SnapshotStore.render_diff(
                SnapshotStore.__new__(SnapshotStore),
                cast(HistoryContext, None),
                DiffInputs(tuple(files)),
                word_diff,
            )

    def marks(self, diff: str) -> list[str]:
        return re.findall(r"\[-.*?-\]|\{\+.*?\+\}", diff)

    def test_a_few_changes_far_apart_are_shown_as_these_few(self) -> None:
        words = [f"wort{number % 4000}" for number in range(60_000)]
        changed = list(words)
        changed[100], changed[5_100], changed[55_100] = "Lena", "Mara", "Karl"
        marks = ["[-wort100-]", "{+Lena+}", "[-wort1100-]", "{+Mara+}", "[-wort3100-]", "{+Karl+}"]
        for blank in (" ", "\n\n"):
            with self.subTest(blank=blank):
                paragraphs = [
                    blank.join(" ".join(text[at : at + 40]) for at in range(0, len(text), 40))
                    for text in (words, changed)
                ]
                answer = self.compare(*paragraphs)
                self.assertEqual("word", answer["mode"])
                self.assertEqual(marks, self.marks(answer["diff"]))

    def test_words_never_mark_more_than_the_exact_comparison(self) -> None:
        pick = random.Random(5)
        for seed in range(20):
            old = prose(seed, 1200).split(" ")
            new = list(old)
            for _ in range(pick.randrange(1, 40)):
                at = pick.randrange(len(new) - 40)
                if pick.random() < 0.2:  # a passage was moved
                    passage = new[at : at + 30]
                    del new[at : at + 30]
                    at = pick.randrange(len(new))
                    new[at:at] = passage
                else:
                    new[at : at + pick.randrange(3)] = pick.choices(old, k=pick.randrange(3))
            texts = " ".join(old), " ".join(new)
            marked = WordComparison()("x", *texts)
            shown = [mark[2:-2].replace("¶", "\n") for mark in self.marks(marked)]
            count = sum(len(re.findall(r"\S+|\s+", text)) for text in shown)
            self.assertLessEqual(count, exactly(*texts), seed)

    @contextlib.contextmanager
    def counting(self):
        """The work of the comparisons in the block: steps that were taken, tokens that were cut."""
        work = {"steps": 0, "tokens": 0}
        search, cut = comparison._opcodes, comparison._TOKEN_RE

        def searched(old, new, steps):
            before = steps.left
            try:
                return search(old, new, steps)
            finally:
                work["steps"] += before - steps.left

        def tokens(*args):
            for token in cut.finditer(*args):
                work["tokens"] += 1
                yield token

        with (
            patch.object(comparison, "_opcodes", searched),
            patch.object(comparison, "_TOKEN_RE", SimpleNamespace(finditer=tokens)),
        ):
            yield work

    def test_every_text_stays_below_200_mb_and_within_its_work(self) -> None:
        few, other = (prose(seed, CHAPTER // 6)[:CHAPTER] for seed in (1, 2))
        large, half = CHAPTER * 15 // 16, CHAPTER // 2
        three = [
            (few[at : at + 6 * CHAPTER // 8], other[at:][: 6 * CHAPTER // 8]) for at in range(3)
        ]
        ends = "\n" * 2_900_000
        # What is expected: by words or by lines, roughly or exactly, or a file not compared at all.
        texts: dict[str, tuple[list[tuple[str, str]], str]] = {
            "few changes": ([(few, f"„Lena“ {few[:half]} Mara {few[half:-20]} Karl")], "word"),
            "rewritten": ([(few[: 6 * CHAPTER // 8], other[: 6 * CHAPTER // 8])], "word, rough"),
            "many different words": (
                [(many_words(1)[:large], many_words(2)[:large])],
                "word, rough",
            ),
            "added, one letter a line": ([("", "a\n" * 2_000_000)], "word"),
            "removed, one letter a line": ([("a\n" * 2_000_000, "")], "word"),
            "added empty lines": ([("", "\n" * 2_300_000)], "word"),
            "more empty lines": ([("", "\n" * 5_900_000)], "too large"),
            # One such letter makes Python keep two or four bytes for every letter.
            "added empty lines, one quote": ([("", "„" + "\n" * 1_150_000)], "word"),
            "added empty lines, one emoji": ([("", "😀" + "\n" * 580_000)], "word"),
            "more empty lines, one emoji": ([("", "😀" + "\n" * 5_900_000)], "too large"),
            "rewritten, one quote": (
                [(f"„{few[:3_900_000]}", f"„{other[:3_900_000]}")],
                "word, rough",
            ),
            "rewritten, one emoji": (
                [(f"😀{few[:1_900_000]}", f"😀{other[:1_900_000]}")],
                "word, rough",
            ),
            "too long, one emoji": (
                [(f"😀{few[:4_500_000]}", f"😀{other[:4_500_000]}")],
                "too large",
            ),
            "empty lines": ([("\n" * CHAPTER, "\n" * half + "a" + "\n" * half)], "word"),
            "many different lines": (
                [(many_lines("a")[:large], many_lines("b")[:large])],
                "line, rough",
            ),
            "one letter a word": ([("a b " * (large // 4), "b a c " * (large // 6))], "line"),
            "one letter a line": ([("a\n" * half, "b\na\n" * (half // 2))], "too large"),
            # The answer is one text, so a wide letter in one file or title widens all of it.
            "three rewritten": (three, "too large"),
            "three rewritten, titles with an emoji": (three, "too large"),
            "three rewritten, an emoji in a small file": ([*three, ("a", "😀")], "too large"),
            "two with empty lines": ([("", ends)] * 2, "too large"),
            "two with empty lines, titles with an emoji": ([("", ends)] * 2, "too large"),
            "more empty lines, title with an emoji": ([("", "\n" * 5_900_000)], "too large"),
        }
        for name, (files, expected) in texts.items():
            title = "😀" if "title" in name else "A"
            with self.subTest(name):
                started = time.monotonic()
                with self.counting() as work:
                    answer = self.compare_all(files, title=title)
                took = time.monotonic() - started
                kind = answer["mode"] + (", rough" if answer["rough"] else "")
                if " are too large to compare" in answer["diff"]:
                    kind = "too large"
                self.assertEqual(expected, kind)
                self.assertLessEqual(sys.getsizeof(answer["diff"]), comparison.ANSWER_BYTES + 100)
                # The same on every machine, unlike a time: 0.3 µs a step, 0.5 µs a token.
                most = comparison.WORD_STEPS + comparison.LINE_STEPS
                self.assertLessEqual(work["steps"], most)
                self.assertLessEqual(work["tokens"], 2 * comparison.TOKENS + 1)
                del answer
                # A traced search is some ten times slower. It is cut short here, and what it
                # would keep at most, four bytes a step, is added.
                kept = 4 * max(comparison.WORD_STEPS // 2, comparison.LINE_STEPS)
                with (
                    patch.object(comparison, "WORD_STEPS", comparison.WORD_STEPS // 20),
                    patch.object(comparison, "LINE_STEPS", comparison.LINE_STEPS // 20),
                ):
                    tracemalloc.start()
                    self.addCleanup(tracemalloc.stop)
                    answer = self.compare_all(files, title=title)
                    peak = kept + tracemalloc.get_traced_memory()[1]
                    tracemalloc.reset_peak()
                    json.dumps(answer, ensure_ascii=False).encode()
                    sending = tracemalloc.get_traced_memory()[1]
                    tracemalloc.stop()
                print(f"{name}: {took:.1f} s, {peak / 1e6:.0f} MB, JSON {sending / 1e6:.0f} MB")
                self.assertLess(max(peak, sending), 200e6)

    def test_the_place_in_the_list_makes_no_chapter_rougher(self) -> None:
        """Its second paragraph needs more steps than an equal share of what a second search has."""

        def paragraph(number: int, words: int, changed: int) -> tuple[str, str]:
            old = [f"p{number}w{at}" for at in range(words)]
            new = [
                f"neu{number}x{at}" if at < 2 * changed and at % 2 else w
                for at, w in enumerate(old)
            ]
            return " ".join(old), " ".join(new)

        parts = [paragraph(0, 900, 400), paragraph(1, 600, 260)]
        parts += [paragraph(number, 100, 32) for number in range(2, 60)]
        old, new = ("\n\n".join(part[side] for part in parts) for side in (0, 1))
        light = "Lena ging nach Hause.", "Mara ging nach Hause."
        marks = {}
        for before, after in ((0, 0), (2, 0), (11, 0), (0, 2)):
            with self.subTest(before=before, after=after):
                diff = self.compare_all([light] * before + [(old, new)] + [light] * after)["diff"]
                shown = diff.split("diff --git ")[before + 1]
                self.assertIn("{+neu1x1+}", shown)
                marks[before, after] = len(self.marks(shown))
        self.assertEqual(marks[0, 0], marks[2, 0])
        self.assertEqual(marks[0, 0], marks[11, 0])

    def test_a_second_search_has_more_steps_and_makes_nothing_rougher(self) -> None:
        pick = random.Random(11)
        kinds = ((WordComparison, "WORD_STEPS"), (LineComparison, "LINE_STEPS"))
        again = finer = 0
        for kind, limit in kinds:
            real = kind._compared
            had: dict[str, int] = {}

            def compared(self, path, old, new, second, real=real, had=had):
                share = self._steps.share(self._files).left
                assert second == (path in had), path
                assert share > had.get(path, -1), path
                had[path] = share
                return real(self, path, old, new, second)

            for _ in range(200):
                texts = {}
                for number in range(pick.randrange(1, 6)):
                    old = pick.choices("abcdef", k=pick.randrange(4, 60))
                    new = [w if pick.random() < 0.6 else pick.choice("xyz") for w in old]
                    blanks = pick.choices(" \n", (3, 1), k=60)
                    texts[str(number)] = tuple(
                        "".join(w + blank for w, blank in zip(words, blanks, strict=False))
                        for words in (old, new)
                    )
                had.clear()
                with (
                    patch.object(comparison, limit, pick.randrange(20, 4000)),
                    patch.object(kind, "_compared", compared),
                ):
                    compare = kind(list(texts))
                    for path, pair in texts.items():
                        compare(path, *pair)
                    rough = {path: changed for path, (_, changed) in compare._given_up.items()}
                    for path in compare.again():
                        again += 1
                        better = compare(path, *texts[path])
                        left = compare._given_up.get(path, (0, 0))[1]
                        self.assertEqual(bool(better), left < rough[path])
                        finer += bool(better)
        self.assertGreater(finer, 20)
        self.assertGreater(again, finer, "no second search was as rough as the first")

    def test_ordinary_chapters_with_a_few_changes_are_all_compared_by_words(self) -> None:
        texts = []
        for number in range(6):
            words = [f"wort{at}" for at in range(2000)]
            texts.append((" ".join(words), " ".join(["Lena", *words[1:-1], f"Mara{number}"])))
        answer = self.compare_all(texts)
        self.assertEqual(("word", False), (answer["mode"], answer["rough"]))
        expected = [
            ["[-wort0-]", "{+Lena+}", "[-wort1999-]", f"{{+Mara{number}+}}"] for number in range(6)
        ]
        self.assertEqual([mark for marks in expected for mark in marks], self.marks(answer["diff"]))

    def test_no_file_uses_up_the_steps_of_the_others(self) -> None:
        rewritten = [(prose(seed, 300), prose(seed + 50, 300)) for seed in range(6)]
        few = "eins zwei drei vier", "eins ZWEI drei vier"
        for word_diff, limit in ((True, "WORD_STEPS"), (False, "LINE_STEPS")):
            changed = ("[-zwei-]{+ZWEI+}",) if word_diff else ("\n+c",)
            last = few if word_diff else ("a\nb", "a\nc")
            lines = [(old.replace(" ", "\n"), new.replace(" ", "\n")) for old, new in rewritten]
            with self.subTest(limit), patch.object(comparison, limit, 3000):
                answer = self.compare_all(
                    [*(rewritten if word_diff else lines), last], word_diff=word_diff
                )
                self.assertTrue(answer["rough"])
                self.assertEqual("word" if word_diff else "line", answer["mode"])
                shown = answer["diff"].rsplit("diff --git", 1)[1]
                for mark in changed:
                    self.assertIn(mark, shown)
                self.assertNotIn("-a\n", shown)

    def test_the_one_revised_chapter_is_shown_word_by_word(self) -> None:
        """T-692: 200 chapters with a changed name leave their steps to the one that was revised."""
        revised = [[f"w{at}x{word}" for word in range(100)] for at in range(60)]
        new = [[f"neu{word}" if at % 2 else word for at, word in enumerate(p)] for p in revised]
        old_text, new_text = ("\n\n".join(map(" ".join, text)) for text in (revised, new))
        light = "Lena ging nach Hause.", "Mara ging nach Hause."
        for place in (0, 100, 200):
            with self.subTest(place=place):
                texts: list[tuple[str, str]] = [light] * 200
                texts.insert(place, (old_text, new_text))
                answer = self.compare_all(texts)
                self.assertEqual(("word", False), (answer["mode"], answer["rough"]))
                shown = answer["diff"].split("diff --git ")[place + 1]
                self.assertEqual(2 * 60 * 50, len(self.marks(shown)))
                self.assertIn("[-w0x1-]{+neuw0x1+}", shown)

    def test_a_second_search_keeps_every_file_once_and_in_its_place(self) -> None:
        many = prose(1, 60).replace(" ", "\n"), prose(2, 60).replace(" ", "\n")
        few = "a\nb", "a\nc"
        for word_diff, limit in ((True, "WORD_STEPS"), (False, "LINE_STEPS")):
            with self.subTest(limit), patch.object(comparison, limit, 20_000):
                answer = self.compare_all([few] * 30 + [many] + [few] * 30, word_diff=word_diff)
                self.assertFalse(answer["rough"])
                numbers = re.findall(r"^diff --git a/manuscripts/(\d+)", answer["diff"], re.M)
                self.assertEqual(list(range(1, 62)), [int(number) for number in numbers])

    def test_all_files_together_take_the_steps_of_one_comparison(self) -> None:
        lines = [prose(seed, 300).replace(" ", "\n") for seed in range(12)]
        texts = list(zip(lines[:6], lines[6:], strict=True))
        for word_diff, limit in ((True, "WORD_STEPS"), (False, "LINE_STEPS")):
            with (
                self.subTest(limit),
                patch.object(comparison, limit, 3000),
                self.counting() as work,
            ):
                self.assertTrue(self.compare_all(texts, word_diff=word_diff)["rough"])
                self.assertGreater(work["steps"], 1000)
                self.assertLessEqual(work["steps"], 3000)

    def test_a_text_with_too_many_words_is_not_cut_to_its_end(self) -> None:
        with (
            patch.object(comparison, "TOKENS", 10),
            self.counting() as work,
            self.assertRaises(TooMuchWork),
        ):
            WordComparison()("x", "", "a " * 1000)
        self.assertEqual(11, work["tokens"])

    def test_the_answer_has_a_limit_in_bytes(self) -> None:
        path = "manuscripts/01 - A.md"
        head = comparison._head_letters(path)
        for letter, width in (("a", 1), ("ü", 1), ("„", 2), ("😀", 4)):
            new = f"{letter}\n\n\n"
            with self.subTest(letter):
                size = len(WordComparison()("x", "", new)) + head
                with patch.object(comparison, "ANSWER_BYTES", size * width):
                    self.assertEqual("word", self.compare("", new)["mode"])
                with patch.object(comparison, "ANSWER_BYTES", size * width - 1):
                    self.assertEqual("line", self.compare("", new)["mode"])
                # The files share it, and the widest letter counts for all of them, by lines too.
                files = [("", "a" * 500), ("", letter), ("", "b")]
                lines = sum(len(LineComparison()(path, *file)) + head for file in files)
                with patch.object(comparison, "ANSWER_BYTES", lines * width):
                    diff = self.compare_all(files, word_diff=False)["diff"]
                    self.assertNotIn("too large", diff)
                with patch.object(comparison, "ANSWER_BYTES", lines * width - 1):
                    diff = self.compare_all(files, word_diff=False)["diff"]
                    self.assertEqual(1, diff.count("too large to compare"))
                    self.assertIn("/manuscripts/03 - A.md are too large", diff)
        # A title counts like a text.
        size = len(WordComparison()("x", "", "abc")) + head
        for title, width in (("A", 1), ("„", 2), ("😀", 4)):
            with self.subTest(title=title):
                with patch.object(comparison, "ANSWER_BYTES", size * width):
                    self.assertEqual("word", self.compare_all([("", "abc")], title=title)["mode"])
                with patch.object(comparison, "ANSWER_BYTES", size * width - 1):
                    self.assertEqual("line", self.compare_all([("", "abc")], title=title)["mode"])
        for old, new in (("a\nb\nc", "a\nB\nc\nd"), ("a\nb\nc\nd\ne", "a\nB\nc\nd\nE")):
            size = len(WordComparison()("x", old, new)) + head
            with patch.object(comparison, "ANSWER_BYTES", size):
                self.assertEqual("word", self.compare(old, new)["mode"])
            with patch.object(comparison, "ANSWER_BYTES", size - 1):
                self.assertEqual("line", self.compare(old, new)["mode"])

    def test_too_many_changes_are_searched_line_by_line(self) -> None:
        old, new, marks = [], [], []
        for number in range(40):
            words = [f"wort{number}x{at}" for at in range(8)]
            old += [" ".join(words), "gleich"]
            new += [" ".join(["neu", words[1]] * 4), "gleich"]
            for at in range(0, 8, 2):
                marks += [f"[-{words[at]}-]", "{+neu+}"]
                words[at + 1] = words[1]
            old[-2] = " ".join(words)
        texts = "\n".join(old), "\n".join(new)
        # At once these are 320 changes, more than 50,000 steps; by lines 80 changes come first.
        for steps in (200_000, 40_000):
            with self.subTest(steps=steps), patch.object(comparison, "WORD_STEPS", steps):
                answer = self.compare(*texts)
                self.assertEqual(("word", False), (answer["mode"], answer["rough"]))
                self.assertEqual(marks, self.marks(answer["diff"]))
        with (
            patch.object(comparison, "WORD_STEPS", 40_000),
            patch.object(comparison, "LINES", 100),
        ):
            answer = self.compare(*texts)
        self.assertEqual(("word", True), (answer["mode"], answer["rough"]))
        self.assertIn("[-gleich¶-]", answer["diff"])

    def test_every_round_of_a_search_is_paid(self) -> None:
        # Rounds of one, two and three ways, and 600 equal letters on one of them.
        old, new = "a" * 600 + "b", "c" + "a" * 600
        steps = Effort(1000)
        comparison._opcodes(old, new, steps)
        self.assertEqual(1000 - 1 - 2 - 600 - 3, steps.left)
        steps = Effort(500)
        with self.assertRaises(TooMuchWork):
            comparison._opcodes(old, new, steps)
        self.assertEqual(0, steps.left)

    def test_only_the_lines_between_equal_ends_are_cut_into_words(self) -> None:
        lines = [f"zeile {number}" for number in range(1000)]
        changed = [*lines[:500], "andere 500", *lines[501:]]
        with patch.object(comparison, "TOKENS", 6):
            answer = self.compare("\n".join(lines), "\n".join(changed))
        self.assertEqual("word", answer["mode"])
        self.assertEqual(["[-zeile-]", "{+andere+}"], self.marks(answer["diff"]))

    def test_a_version_too_large_to_compare_is_named_as_such(self) -> None:
        old, new = numbers(1, 150_000), numbers(2, 150_000)
        with patch.object(comparison, "TOKENS", 1000):
            answer = self.compare(old, new)
        path = "manuscripts/01 - A.md"
        self.assertEqual(
            f"diff --git a/{path} b/{path}\nFiles a/{path} and b/{path} are too large to compare",
            answer["diff"],
        )
        self.assertFalse(answer["rough"])

    def test_a_much_changed_chapter_is_compared_by_words(self) -> None:
        old = prose(1, 8000).split(" ")
        new = ["anders" if at % 12 == 0 else word for at, word in enumerate(old)]
        answer = self.compare(" ".join(old), " ".join(new))
        self.assertEqual("word", answer["mode"])
        self.assertIn("{+anders+}", answer["diff"])

    def test_out_of_steps_everything_is_shown_as_changed(self) -> None:
        old = "eins zwei drei vier fünf\ngleich\nsechs"
        new = "null zwei DREI vier sechs\ngleich\nsieben"
        self.assertFalse(self.compare(old, new)["rough"])
        with patch.object(comparison, "WORD_STEPS", 0):
            answer = self.compare(old, new)
        self.assertEqual(("word", True), (answer["mode"], answer["rough"]))
        self.assertIn("[-gleich¶-]", answer["diff"])
        answer = self.compare_all([(old, new)], word_diff=False)
        self.assertEqual(("line", False), (answer["mode"], answer["rough"]))
        self.assertIn("\n gleich\n-sechs\n+sieben", answer["diff"])
        with patch.object(comparison, "LINE_STEPS", 0):
            answer = self.compare_all([(old, new)], word_diff=False)
        self.assertEqual(("line", True), (answer["mode"], answer["rough"]))
        self.assertIn("\n-gleich\n", answer["diff"])

    def test_texts_too_long_for_words_are_compared_by_lines(self) -> None:
        for name, limit in {"TOKENS": 5, "DIFFERENT_TOKENS": 3}.items():
            with self.subTest(name), patch.object(comparison, name, limit):
                answer = self.compare("eins zwei drei", "vier fünf sechs")
                self.assertEqual("line", answer["mode"])
                self.assertIn("\n-eins zwei drei\n+vier fünf sechs", answer["diff"])

    def test_all_files_of_a_comparison_share_one_limit(self) -> None:
        old, new = "a b\nc", "d e\nf"
        size = sys.getsizeof(old) + sys.getsizeof(new)
        for name, limit in {"TOKENS": 10, "TEXT_BYTES": size}.items():
            with self.subTest(name, by="words"), patch.object(comparison, name, limit):
                self.assertEqual("word", self.compare(old, new)["mode"])
                self.assertEqual("line", self.compare_all([(old, new)] * 2)["mode"])
        for name, limit in {"LINES": 4, "TEXT_BYTES": size}.items():
            with self.subTest(name, by="lines"), patch.object(comparison, name, limit):
                diff = self.compare_all([(old, new)] * 2, word_diff=False)["diff"]
                self.assertIn("\n-a b\n-c\n+d e\n+f\n", diff)
                self.assertEqual(1, diff.count("too large to compare"))

    def test_a_mark_ends_with_its_line(self) -> None:
        self.assertEqual(
            "@@\neins\n\n{+zwei¶+}\n\n{+¶+}\n\n{+drei¶+}\n\nvier",
            WordComparison()("x", "eins\nvier", "eins\nzwei\n\ndrei\nvier"),
        )

    def test_joined_and_split_paragraphs_can_be_told_apart(self) -> None:
        two, one = "Erster Absatz.\n\nZweiter Absatz.", "Erster Absatz. Zweiter Absatz."
        self.assertEqual(
            "@@\nErster Absatz.[-¶-]\n\n[-¶-]\n\n{+ +}Zweiter Absatz.",
            WordComparison()("x", two, one),
        )
        self.assertEqual(
            "@@\nErster Absatz.[- -]{+¶+}\n\n{+¶+}\n\nZweiter Absatz.",
            WordComparison()("x", one, two),
        )

    def test_one_line_stands_around_the_changes(self) -> None:
        old = [f"z{number}" for number in range(12)]
        new = [{2: "b", 4: "c", 9: "d"}.get(at, line) for at, line in enumerate(old)]
        self.assertEqual(
            "@@\nz1\n\n[-z2-]{+b+}\n\nz3\n\n[-z4-]{+c+}\n\nz5\n\n@@\nz8\n\n[-z9-]{+d+}\n\nz10\n",
            WordComparison()("x", "\n".join(old), "\n".join(new)),
        )

    def test_the_answer_holds_both_texts(self) -> None:
        pick = random.Random(3)
        for _ in range(3000):
            old, new = ("".join(pick.choices("ab \n", k=pick.randrange(9))) for _ in range(2))
            steps = pick.choice((comparison.WORD_STEPS, pick.randrange(60)))
            with patch.object(comparison, "WORD_STEPS", steps):
                shown = WordComparison()("x", old, new) if old != new else "@@\n"
            if shown.count("@@") > 1:
                continue
            shown = shown.removeprefix("@@\n").replace("\n\n", "\n")
            kept = re.sub(r"\{\+[^¶+]*¶\+\}\n|\{\+.*?\+\}", "", shown)
            self.assertIn(re.sub(r"\[-|¶?-\]", "", kept), old)
            came = re.sub(r"\[-[^¶-]*¶-\]\n|\[-.*?-\]", "", shown)
            self.assertIn(re.sub(r"\{\+|¶?\+\}", "", came), new)

    def test_the_opcodes_turn_the_old_text_into_the_new_one(self) -> None:
        pick = random.Random(7)
        for _ in range(300):
            old, new = (pick.choices("abc", k=pick.randrange(9)) for _ in range(2))
            built: list[str] = []
            at = 0
            for tag, i1, i2, j1, j2 in comparison._opcodes(old, new, Effort(10_000)):
                self.assertEqual((at, len(built)), (i1, j1))
                if tag == "equal":
                    self.assertEqual(old[i1:i2], new[j1:j2])
                built += new[j1:j2]
                at = i2
            self.assertEqual((new, len(old)), (built, at))

    def test_lines_are_grouped_as_a_unified_diff(self) -> None:
        old = "\n".join(str(number) for number in range(1, 21))
        new = old.replace("\n3\n", "\ndrei\n").replace("\n20", "")
        self.assertEqual(
            LineComparison()("x", old, new).split("\n"),
            [
                *("--- a/x", "+++ b/x"),
                *("@@ -1,6 +1,6 @@", " 1", " 2", "-3", "+drei", " 4", " 5", " 6"),
                *("@@ -17,4 +17,3 @@", " 17", " 18", " 19", "-20"),
            ],
        )
        self.assertEqual(LineComparison()("x", "a", "a"), "")


class ComparisonPlaces(unittest.TestCase):
    def start(self, slots: ComparisonSlots, owner: str, order: list[str]):
        """Take a place on a thread of its own; returns the events 'inside' and 'leave'."""
        inside, leave = threading.Event(), threading.Event()

        def run() -> None:
            with slots.taking(owner):
                order.append(owner)
                inside.set()
                leave.wait(WAIT)

        thread = threading.Thread(target=run, daemon=True)
        thread.start()
        self.addCleanup(thread.join, WAIT)
        self.addCleanup(leave.set)
        return inside, leave

    def waiting(self, slots: ComparisonSlots, number: int) -> None:
        end = time.monotonic() + WAIT
        while len(slots._waiting) != number:
            self.assertLess(time.monotonic(), end)
            time.sleep(0.005)

    def test_one_account_never_holds_two_places(self) -> None:
        slots, order = ComparisonSlots(limit=2), []
        first, leave = self.start(slots, "ada", order)
        self.assertTrue(first.wait(WAIT))
        second, _ = self.start(slots, "ada", order)
        self.waiting(slots, 1)
        other, _ = self.start(slots, "bela", order)
        self.assertTrue(other.wait(WAIT), "an account waited for another one's comparisons")
        self.assertFalse(second.is_set())
        leave.set()
        self.assertTrue(second.wait(WAIT))

    def test_whoever_had_no_turn_yet_goes_first(self) -> None:
        slots, order = ComparisonSlots(limit=1), []
        first, leave = self.start(slots, "ada", order)
        self.assertTrue(first.wait(WAIT))
        # Bela asks before ada asks again: the newest request goes first within an account only.
        other, leave_other = self.start(slots, "bela", order)
        self.waiting(slots, 1)
        _, leave_again = self.start(slots, "ada", order)
        self.waiting(slots, 2)
        leave.set()
        self.assertTrue(other.wait(WAIT))
        self.assertEqual(order, ["ada", "bela"])
        leave_other.set()
        leave_again.set()

    def test_the_newest_request_of_an_account_goes_first(self) -> None:
        slots, order = ComparisonSlots(limit=1), []
        first, leave = self.start(slots, "ada", order)
        self.assertTrue(first.wait(WAIT))
        older, _ = self.start(slots, "ada", order)
        self.waiting(slots, 1)
        newer, leave_newer = self.start(slots, "ada", order)
        self.waiting(slots, 2)
        leave.set()
        self.assertTrue(newer.wait(WAIT))
        self.assertFalse(older.is_set())
        leave_newer.set()
        self.assertTrue(older.wait(WAIT))

    def test_two_accounts_compare_at_once_and_a_third_waits(self) -> None:
        slots = ComparisonSlots(wait=0.05)
        with slots.taking("ada"), slots.taking("bela"):
            with self.assertRaises(HistoryComparisonBusy), slots.taking("cy"):
                self.fail("a third comparison ran at once")

    def test_the_wait_ends_and_leaves_nothing_behind(self) -> None:
        slots = ComparisonSlots(limit=1, wait=0.05)
        with slots.taking("ada"):
            with self.assertRaises(HistoryComparisonBusy), slots.taking("bela"):
                self.fail("took a place that was not free")
        with slots.taking("bela"):
            pass
        self.assertEqual((slots._running, slots._waiting, slots._served), (set(), [], {}))

    def test_a_failed_comparison_gives_its_place_back(self) -> None:
        slots = ComparisonSlots(limit=1, wait=0.05)
        with self.assertRaises(ValueError), slots.taking("ada"):
            raise ValueError
        with slots.taking("ada"):
            pass


class ComparisonOfSeveralAccounts(HostedHarness):
    def test_a_second_account_is_not_blocked_by_the_first(self) -> None:
        sessions = {name: self.login(name) for name in ("alice", "bob", "carol")}
        paths = {
            name: f"/api/history/diff?ref=WORK&world={self.create_world(session)}"
            for name, session in sessions.items()
        }
        entered, release = threading.Semaphore(0), threading.Event()
        real = SnapshotStore.render_diff

        def held(*args, **kwargs):
            entered.release()
            release.wait(WAIT)
            return real(*args, **kwargs)

        answers: list[tuple[str, int]] = []

        def ask(name: str) -> None:
            status, *_ = self.request("GET", paths[name], cookies={SESSION_COOKIE: sessions[name]})
            answers.append((name, status))

        with patch.object(SnapshotStore, "render_diff", held):
            threads = [threading.Thread(target=ask, args=("alice",)) for _ in range(3)]
            for thread in threads:
                thread.start()
            self.assertTrue(entered.acquire(timeout=WAIT))
            self.assertFalse(entered.acquire(timeout=1), "alice compared twice at once")
            threads.append(threading.Thread(target=ask, args=("bob",)))
            threads[-1].start()
            self.assertTrue(entered.acquire(timeout=WAIT / 2), "bob waited for alice")
            self.assertEqual(2, COMPARISONS_AT_ONCE)
            threads.append(threading.Thread(target=ask, args=("carol",)))
            threads[-1].start()
            self.assertFalse(entered.acquire(timeout=1), "three comparisons ran at once")
            release.set()
            for thread in threads:
                thread.join(WAIT)
        self.assertEqual(sorted(answers), [("alice", 200)] * 3 + [("bob", 200), ("carol", 200)])


if __name__ == "__main__":
    unittest.main()
