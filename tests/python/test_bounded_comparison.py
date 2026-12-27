"""A comparison of earlier versions has a limit, in work and in places (T-692)."""

from __future__ import annotations

import random
import threading
import time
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


class ComparisonWork(unittest.TestCase):
    def compare(self, old: str, new: str) -> tuple[str, str]:
        """Mode and text of the comparison of one chapter, as the store renders it."""
        blobs = {"old": old.encode(), "new": new.encode()}
        with patch.object(SnapshotStore, "_read_blob", lambda _store, _ctx, name: blobs[name]):
            answer = SnapshotStore.render_diff(
                SnapshotStore.__new__(SnapshotStore),
                cast(HistoryContext, None),
                DiffInputs((DiffFile("manuscripts/01 - A.md", "old", "new", None),)),
            )
        return answer["mode"], answer["diff"]

    def test_two_chapters_of_8_mib_are_answered_by_lines_within_the_wait(self) -> None:
        texts = {
            "prose": [prose(seed, CHAPTER // 6)[:CHAPTER] for seed in (1, 2)],
            # Lines that come back too rarely to be left out as frequent ones: the worst case.
            "short lines": [
                "\n".join(random.Random(seed).choices([f"z{n}" for n in range(300)], k=2_000_000))
                for seed in (1, 2)
            ],
        }
        for name, (old, new) in texts.items():
            with self.subTest(name):
                self.assertGreater(min(len(old), len(new)), 0.9 * CHAPTER)
                started = time.monotonic()
                mode, diff = self.compare(old, new)
                took = time.monotonic() - started
                print(f"{name}: {took:.1f} s")
                self.assertEqual("line", mode)
                self.assertIn("\n-", diff)
                self.assertIn("\n+", diff)
                self.assertLess(took, WAIT_SECONDS)

    def test_a_rewritten_chapter_of_ordinary_length_is_compared_by_words(self) -> None:
        mode, diff = self.compare(prose(1, 8000), prose(2, 8000))
        self.assertEqual("word", mode)
        self.assertIn("[-", diff)

    def test_small_changes_in_a_long_text_are_shown_exactly(self) -> None:
        # Between equal ends only the change is searched, whatever the length.
        text = prose(1, 100_000)
        changed = text[:300_000] + " eingefügt " + text[300_000:]
        with patch.object(comparison, "EXACT_WORD_STEPS", 100):
            with patch.object(comparison, "WORD_STEPS", 0):
                mode, diff = self.compare(text, changed)
        self.assertEqual("word", mode)
        self.assertIn("eingefügt", diff)
        self.assertLess(len(diff), 5000)

    def test_out_of_exact_steps_words_are_still_compared_by_words(self) -> None:
        old = "eins zwei drei vier fünf"
        with patch.object(comparison, "EXACT_WORD_STEPS", 0):
            self.assertEqual("word", self.compare(old, "null zwei DREI vier sechs")[0])
            with patch.object(comparison, "WORD_STEPS", 0):
                mode, diff = self.compare(old, "null zwei DREI vier sechs")
        self.assertEqual("line", mode)
        self.assertIn(f"-{old}\n+null", diff)

    def test_all_files_of_a_comparison_share_one_limit(self) -> None:
        with patch.object(comparison, "WORD_CHARACTERS", 10):
            words = WordComparison()
            words("abc", "abd")
            with self.assertRaises(TooMuchWork):
                words("abc", "abd")

    def test_the_opcodes_turn_the_old_text_into_the_new_one(self) -> None:
        pick = random.Random(7)
        for _ in range(300):
            old, new = (pick.choices("abc", k=pick.randrange(9)) for _ in range(2))
            built: list[str] = []
            at = 0
            for tag, i1, i2, j1, j2 in comparison._opcodes(old, new, LineComparison()._search):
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
