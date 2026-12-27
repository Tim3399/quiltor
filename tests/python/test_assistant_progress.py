from __future__ import annotations

import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.bootstrap.application import ASSISTANT_PROGRESS_SECONDS, RELAY_DEADLINE_LIMITS
from quiltor.infrastructure.persistence.assistant_progress import (
    SQLiteAssistantProgressStore,
)
from quiltor.modules.assistant.batch import _PartCount, run_batches
from quiltor.modules.assistant.ports import InferenceUnavailableError
from tests.python.narrowing import present


class AssistantProgressStoreTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.path = Path(self.temp.name) / "progress.sqlite3"
        self.now = 1_000.0
        self.store = SQLiteAssistantProgressStore(self.path, clock=lambda: self.now)

    def tearDown(self) -> None:
        self.temp.cleanup()

    def test_chapter_titles_are_scoped_to_both_owner_and_world(self) -> None:
        self.store.start("alice", "world-a", "same-id", 2)
        self.store.update(
            "alice",
            "world-a",
            "same-id",
            1,
            "chapterGroupLabel",
            {"titles": "Alice's secret chapter"},
        )
        self.assertEqual(
            present(self.store.read("alice", "world-a", "same-id"))["labelParams"]["titles"],
            "Alice's secret chapter",
        )
        self.assertIsNone(self.store.read("bob", "world-a", "same-id"))
        self.assertIsNone(self.store.read("alice", "world-b", "same-id"))

    def test_progress_survives_runtime_reconstruction(self) -> None:
        self.store.start("alice", "world-a", "progress", 3)
        self.store.update("alice", "world-a", "progress", 2, "chapterGroupLabel", {"index": 2})
        restarted = SQLiteAssistantProgressStore(self.path, clock=lambda: self.now)
        self.assertEqual(present(restarted.read("alice", "world-a", "progress"))["done"], 2)

    def test_expired_progress_is_pruned_without_cross_scope_effects(self) -> None:
        self.store.start("alice", "world-a", "old", 1)
        self.now += 301
        self.assertIsNone(self.store.read("alice", "world-a", "old"))

    def test_expired_entries_leave_the_file_without_a_question_for_them(self) -> None:
        """By the daily prune and at a start (T-705): chapter titles have a time limit."""

        def reopen() -> None:
            SQLiteAssistantProgressStore(self.path, clock=lambda: self.now)

        for name, prune in (("daily", self.store.prune), ("start", reopen)):
            with self.subTest(prune=name):
                self.store.start("alice", "world-a", "old", 1)
                self.now += 301
                self.store.start("bob", "world-b", "fresh", 1)
                # `start` prunes too, so the old entry is put back as a failure leaves it.
                with closing(sqlite3.connect(self.path)) as connection, connection:
                    connection.execute(
                        "INSERT INTO assistant_progress SELECT 'alice', 'world-a', 'old', total, "
                        "done, label_key, label_params_json, started_at, ? FROM assistant_progress",
                        (self.now - 301,),
                    )
                prune()
                with closing(sqlite3.connect(self.path)) as connection:
                    kept = connection.execute("SELECT progress_id FROM assistant_progress")
                    self.assertEqual(kept.fetchall(), [("fresh",)])

    def test_a_held_file_does_not_stop_a_start(self) -> None:
        with patch.object(
            SQLiteAssistantProgressStore, "prune", side_effect=sqlite3.OperationalError("locked")
        ):
            store = SQLiteAssistantProgressStore(self.path, clock=lambda: self.now)
        store.start("alice", "world-a", "progress", 2)
        self.assertIsNotNone(store.read("alice", "world-a", "progress"))

    def test_an_update_corrects_the_estimated_total(self) -> None:
        self.store.start("alice", "world-a", "progress", 1)
        self.store.update("alice", "world-a", "progress", 1, "chapterGroupPartLabel", {}, 3)
        state = present(self.store.read("alice", "world-a", "progress"))
        self.assertEqual((state["done"], state["total"]), (1, 3))

    def test_an_expired_entry_of_an_ended_or_cancelled_job_never_comes_back(self) -> None:
        """Only `start` creates one (T-530): a late report of a job that is over is dropped."""
        for name, finished in (("finished", True), ("cancelled", False)):
            with self.subTest(job=name):
                self.store.start("alice", "world-a", name, 2)
                if finished:
                    self.store.finish("alice", "world-a", name)
                self.now += 301
                self.store.update("alice", "world-a", name, 1, "chapterGroupLabel", {}, 2)
                self.assertIsNone(self.store.read("alice", "world-a", name))

    def test_a_job_whose_world_goes_leaves_no_entry(self) -> None:
        """The removal cancels the job, then forgets the entry (T-705): wherever the job is
        then, it writes no chapter title again."""
        for name, at in (("before the first group", 0), ("during a group", 1)):
            with self.subTest(gone=name):
                groups: list[str] = []
                gone = {"now": at == 0}

                def complete(
                    *_args: object, groups: list[str] = groups, gone: dict = gone, **_kwargs: object
                ) -> dict:
                    groups.append(present(self.store.read("alice", "world-a", "p"))["labelKey"])
                    gone["now"] = True
                    self.store.forget("alice", "world-a")
                    return {"message": "", "proposals": []}

                with self.assertRaises(InferenceUnavailableError):
                    run_batches(
                        "Frage",
                        {"chapters": [{"id": c, "title": f"Titel {c}", "body": c} for c in "ab"]},
                        {"nodes": []},
                        None,
                        "p",
                        owner_sub="alice",
                        world_id="world-a",
                        complete=complete,
                        progress=self.store,
                        identity="test",
                        count_tokens=lambda _text: 2_000,
                        should_stop=lambda gone=gone: gone["now"],
                    )

                # Another group follows, so the report counts parts.
                self.assertEqual(groups, ["chapterGroupPartLabel"] * at)
                self.assertIsNone(self.store.read("alice", "world-a", "p"))

    def test_a_report_creates_no_entry_for_another_account(self) -> None:
        self.store.start("alice", "world-a", "progress", 2)
        self.store.update("bob", "world-a", "progress", 1, "chapterGroupLabel", {"titles": "x"}, 2)
        self.assertIsNone(self.store.read("bob", "world-a", "progress"))
        self.assertEqual(present(self.store.read("alice", "world-a", "progress"))["done"], 0)

    def test_the_product_keeps_the_entry_as_long_as_one_part_may_take(self) -> None:
        longest_part = RELAY_DEADLINE_LIMITS["QUILTOR_ASSISTANT_RELAY_JOB_MINUTES"][1] * 60
        store = SQLiteAssistantProgressStore(
            self.path, clock=lambda: self.now, ttl_seconds=ASSISTANT_PROGRESS_SECONDS
        )
        store.start("alice", "world-a", "long", 2)
        self.now += longest_part
        self.assertIsNotNone(store.read("alice", "world-a", "long"))
        store.update("alice", "world-a", "long", 1, "chapterGroupPartLabel", {}, 2)
        self.assertEqual(present(store.read("alice", "world-a", "long"))["done"], 1)


class PartCountTests(unittest.TestCase):
    """The reports of a job: finished parts over all chapters (T-530)."""

    def reports(self, *groups: list[tuple[int, int]]) -> list[tuple[int, int, str]]:
        seen: list[tuple[int, int, str]] = []
        count = _PartCount(lambda *report: seen.append(report), len(groups))
        for index, parts in enumerate(groups):
            count.open_group(f"K{index + 1}")
            for part, estimate in parts:
                count.part(part, estimate)
        return seen

    def test_one_part_is_never_reported_as_done(self) -> None:
        self.assertEqual(self.reports([(1, 1)]), [(0, 1, "K1")] * 2)

    def test_the_parts_of_one_chapter_count(self) -> None:
        self.assertEqual(
            self.reports([(1, 3), (2, 3), (3, 3)]),
            [(0, 1, "K1"), (0, 3, "K1"), (1, 3, "K1"), (2, 3, "K1")],
        )

    def test_the_parts_of_all_chapters_count_as_one_row(self) -> None:
        self.assertEqual(
            self.reports([(1, 2), (2, 2)], [(1, 2), (2, 2)]),
            [(0, 2, "K1"), (0, 3, "K1"), (1, 3, "K1"), (2, 3, "K2"), (2, 4, "K2"), (3, 4, "K2")],
        )

    def test_a_later_chapter_is_estimated_from_its_size_before_it_starts(self) -> None:
        # Three chapters of five parts each (N1): once the first says five, the others are
        # counted as five too, instead of one each and a bar that waits at 3 of 15.
        seen: list[tuple[int, int, str]] = []
        count = _PartCount(lambda *report: seen.append(report), 3, [500, 500, 500])
        for index in range(3):
            count.open_group(f"K{index + 1}")
            for part in range(1, 6):
                count.part(part, 5)
        totals = [total for _, total, _ in seen]
        self.assertEqual(totals[0], 3)
        self.assertEqual(set(totals[1:]), {15})
        done = [done for done, _, _ in seen]
        # Opening a chapter and its first estimate report the same count twice.
        self.assertEqual(done, sorted(done))
        self.assertEqual(sorted(set(done)), list(range(15)))

    def test_a_short_first_chapter_in_one_part_does_not_inflate_the_rest(self) -> None:
        # F-530-2: 300 tokens in one part say only that a part holds at least 300. Learnt from
        # them, three chapters of 30,000 looked like 100 parts each ("Teil 1 von etwa 301").
        seen: list[tuple[int, int, str]] = []
        count = _PartCount(
            lambda *report: seen.append(report), 4, [300, 30000, 30000, 30000], per_part=3500
        )
        count.open_group("Prolog")
        count.part(1, 1)
        self.assertEqual(seen[-1], (0, 28, "Prolog"))  # 1 + 3 x ceil(30000 / 3500)
        count.open_group("K1")
        count.part(1, 6)  # the first real estimate: 5000 tokens a part
        self.assertEqual(seen[-1], (1, 1 + 6 + 6 + 6, "K1"))

    def test_a_long_chapter_in_one_part_teaches_what_a_part_carries(self) -> None:
        # F-530-3: ten chapters of 5,000 tokens, each read in one part. Without learning from
        # them, each later one counted as two parts: 0/20 at the start instead of /10.
        seen: list[tuple[int, int, str]] = []
        count = _PartCount(lambda *report: seen.append(report), 10, [5000] * 10, per_part=3500)
        for index in range(10):
            count.open_group(f"K{index + 1}")
            count.part(1, 1)
        self.assertEqual({total for _, total, _ in seen[1:]}, {10}, seen)
        self.assertEqual([done for done, _, _ in seen[1::2]], list(range(10)))

    def test_the_first_group_reports_one_part_before_its_first_call(self) -> None:
        # F-530-4: one report per model call; nothing is guessed for the open group yet.
        seen: list[tuple[int, int, str]] = []
        count = _PartCount(lambda *report: seen.append(report), 1, [9000], per_part=3500)
        count.open_group("K1")
        self.assertEqual(seen, [(0, 1, "K1")])

    def test_a_later_group_opened_before_anything_was_learnt_keeps_its_estimate(self) -> None:
        # F-530-5: 300, 30,000, 30,000 tokens, a part carries 2,500. Opening the second group
        # fell from 19 to 11 until its first part reported.
        seen: list[tuple[int, int, str]] = []
        count = _PartCount(
            lambda *report: seen.append(report), 3, [300, 30000, 30000], per_part=3500
        )
        count.open_group("Prolog")
        count.part(1, 1)
        count.open_group("K1")
        count.part(1, 12)
        totals = [total for _, total, _ in seen]
        self.assertEqual(totals, [19, 19, 19, 25])
        self.assertEqual(totals, sorted(totals), "the total never falls")

    def test_the_size_estimate_leans_to_more_parts(self) -> None:
        seen: list[tuple[int, int, str]] = []
        count = _PartCount(lambda *report: seen.append(report), 2, [300, 450])
        count.open_group("K1")
        count.part(1, 3)
        # 100 tokens a part at most: the 450 of the second chapter count as five parts.
        self.assertEqual(seen[-1], (0, 8, "K1"))

    def test_the_running_part_never_exceeds_the_estimate(self) -> None:
        for done, total, _ in self.reports([(1, 2), (2, 2), (3, 2), (4, 3)], [(1, 1)]):
            self.assertLess(done, total)


if __name__ == "__main__":
    unittest.main()
