"""A comparison of earlier versions has a limit, in work and in places (T-692)."""

from __future__ import annotations

import difflib
import random
import re
import sys
import threading
import time
import tracemalloc
import unittest
from typing import cast
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.application.history import HistoryComparisonBusy
from quiltor.application.history.comparison_slots import WAIT_SECONDS, ComparisonSlots
from quiltor.application.history.types import DiffFile, DiffInputs, HistoryContext
from quiltor.infrastructure.backup import comparison
from quiltor.infrastructure.backup.comparison import (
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


def exactly(old: str, new: str) -> int:
    """How many words and blanks `difflib` marks without any limit."""
    texts = [re.findall(r"\S+|\n|[^\S\n]+", text) for text in (old, new)]
    matcher = difflib.SequenceMatcher(None, *texts, autojunk=False)
    return sum(i2 - i1 + j2 - j1 for tag, i1, i2, j1, j2 in matcher.get_opcodes() if tag != "equal")


class ComparisonWork(unittest.TestCase):
    def compare(self, old: str, new: str) -> dict:
        """The answer for one chapter, as the store renders it."""
        blobs = {"old": old.encode(), "new": new.encode()}
        with patch.object(SnapshotStore, "_read_blob", lambda _store, _ctx, name: blobs[name]):
            return SnapshotStore.render_diff(
                SnapshotStore.__new__(SnapshotStore),
                cast(HistoryContext, None),
                DiffInputs((DiffFile("manuscripts/01 - A.md", "old", "new", None),)),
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
            with patch.object(comparison, "SEARCH_TOKENS", 0):
                marked = "\n".join(comparison.WordComparison()("x", *texts))
            shown = [mark[2:-2] for mark in self.marks(marked)]
            count = sum(len(re.findall(r"\S+|\s+", text)) for text in shown)
            self.assertLessEqual(count, exactly(*texts), seed)

    def test_two_chapters_of_8_mib_stay_below_30_seconds_and_200_mb(self) -> None:
        half = CHAPTER // 2
        few = prose(1, CHAPTER // 6)[:CHAPTER]
        texts = {
            "few changes": (few, f"„Lena“ {few[:half]} Mara {few[half:-20]} Karl", "word"),
            "all rewritten": (few, prose(2, CHAPTER // 6)[:CHAPTER], "line"),
            "empty lines": ("\n" * CHAPTER, "\n" * half + "a" + "\n" * half, "word"),
            "empty lines, changed at both ends": (
                "a" + "\n" * CHAPTER,
                "\n" * half + "a" + "\n" * half + "b",
                "line",
            ),
            "one letter a line": ("a\n" * half, "b\na\n" * (half // 2), "line"),
            "one letter a word": ("a b " * (half // 2), "b a c " * (CHAPTER // 6), "line"),
            "short lines": (*(numbers(seed, 2_000_000) for seed in (1, 2)), "line"),
        }
        for name, (old, new, mode) in texts.items():
            with self.subTest(name):
                self.assertGreater(min(len(old), len(new)), 0.9 * CHAPTER)
                started = time.monotonic()
                answer = self.compare(old, new)
                took = time.monotonic() - started
                self.assertEqual(mode, answer["mode"])
                self.assertIn("diff --git", answer["diff"])
                self.assertLess(took, WAIT_SECONDS)
                del answer
                tracemalloc.start()
                self.addCleanup(tracemalloc.stop)
                self.compare(old, new)
                peak = tracemalloc.get_traced_memory()[1]
                tracemalloc.stop()
                print(f"{name}: {took:.1f} s, {peak / 1e6:.0f} MB")
                self.assertLess(peak, 200e6)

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

    def test_out_of_steps_it_is_compared_by_lines_and_then_roughly(self) -> None:
        old = "eins zwei drei vier fünf\ngleich\nsechs"
        new = "null zwei DREI vier sechs\ngleich\nsieben"
        self.assertEqual("word", self.compare(old, new)["mode"])
        with patch.object(comparison, "WORD_STEPS", 0):
            answer = self.compare(old, new)
            self.assertEqual(("line", False), (answer["mode"], answer["rough"]))
            self.assertIn("\n gleich\n-sechs\n+sieben", answer["diff"])
            with patch.object(comparison, "LINE_STEPS", 0):
                answer = self.compare(old, new)
        self.assertEqual(("line", True), (answer["mode"], answer["rough"]))
        self.assertIn("\n-gleich\n", answer["diff"])

    def test_all_files_of_a_comparison_share_one_limit(self) -> None:
        limits = {"TOKENS": 3, "WORD_STEPS": 1, "TEXT_BYTES": 2 * sys.getsizeof("abc")}
        for name, limit in limits.items():
            with self.subTest(name), patch.object(comparison, name, limit):
                words = WordComparison()
                words("x", "abc", "xyz")
                with self.assertRaises(TooMuchWork):
                    words("x", "abc", "xyz")

    def test_a_mark_ends_with_its_line(self) -> None:
        self.assertEqual(
            ["@@", "eins\n", "{+zwei+}\n", "\n", "{+drei+}\n", "vier"],
            WordComparison()("x", "eins\nvier", "eins\nzwei\n\ndrei\nvier"),
        )

    def test_the_opcodes_turn_the_old_text_into_the_new_one(self) -> None:
        pick = random.Random(7)
        for _ in range(300):
            old, new = (pick.choices("abc", k=pick.randrange(9)) for _ in range(2))
            for tokens in (0, comparison.SEARCH_TOKENS):
                built: list[str] = []
                at = 0
                with patch.object(comparison, "SEARCH_TOKENS", tokens):
                    opcodes = comparison._opcodes(old, new, comparison.Effort(10_000))
                for tag, i1, i2, j1, j2 in opcodes:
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
            LineComparison()("x", old, new),
            [
                *("--- a/x", "+++ b/x"),
                *("@@ -1,6 +1,6 @@", " 1", " 2", "-3", "+drei", " 4", " 5", " 6"),
                *("@@ -17,4 +17,3 @@", " 17", " 18", " 19", "-20"),
            ],
        )
        self.assertEqual(LineComparison()("x", "a", "a"), [])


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
        _, leave_again = self.start(slots, "ada", order)
        self.waiting(slots, 1)
        other, leave_other = self.start(slots, "bela", order)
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


class ComparisonOfTwoAccounts(HostedHarness):
    def test_a_second_account_is_not_blocked_by_the_first(self) -> None:
        sessions = {name: self.login(name) for name in ("alice", "bob")}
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
            release.set()
            for thread in threads:
                thread.join(WAIT)
        self.assertEqual(sorted(answers), [("alice", 200)] * 3 + [("bob", 200)])


if __name__ == "__main__":
    unittest.main()
