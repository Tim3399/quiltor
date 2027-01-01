"""Reading a history some of whose versions were thinned out (T-233 R3, R11)."""

from __future__ import annotations

import json
import os
import unittest

import _isolation  # noqa: F401

from quiltor.application.backup_manifest import SnapshotKind
from quiltor.application.history import HistoryComparisonUnavailable, HistoryRevisionNotFound
from tests.python.test_backup_snapshots import SnapshotStoreCase


class PrunedReadingTests(SnapshotStoreCase):
    def setUp(self):
        super().setUp()
        self.ctx = self._world("w1")

    def _version(self, text, kind: SnapshotKind = "periodic", message=None):
        self._write_chapter_row(self.ctx, "c", "Kapitel", text, 0)
        self._write(self.ctx, f"# Kapitel\n\n{text}")
        self.store.commit(self.ctx, text if message is None else message, False, kind=kind)
        return self.store.entries(self.ctx)[-1]["id"]

    def _prune(self, *gone):
        for blob in (self.ctx.root / "blobs").rglob("*"):
            if blob.is_file():
                os.utime(blob, (0, 0))
        stamp = self.store.history_stamp(self.ctx)
        self.assertTrue(self.store.apply_pruning(self.ctx, set(gone), stamp))

    def test_the_comparison_of_a_version_goes_back_past_what_was_thinned_out(self):
        first, middle, last = [self._version(text) for text in ("eins", "zwei", "drei")]
        self._prune(middle)
        diff = self.store.diff(self.ctx, last)["diff"]
        self.assertIn("eins", diff)
        chapter = self.store.chapter_comparison(self.ctx, last, "c")
        self.assertEqual("eins", chapter["previous"]["text"])
        timeline = self.store.chapter_timeline(self.ctx, "c")
        self.assertEqual(
            [(last, "edited"), (first, "created")],
            [(entry["hash"], entry["change"]) for entry in timeline["entries"]],
        )

    def test_a_chain_thinned_out_to_its_start_is_not_all_new(self):
        first, last = [self._version(text) for text in ("eins", "zwei")]
        self._prune(first)
        with self.assertRaises(HistoryComparisonUnavailable):
            self.store.diff(self.ctx, last)
        self.assertFalse(
            self.store.chapter_comparison(self.ctx, last, "c")["previous"]["available"]
        )
        [entry] = self.store.chapter_timeline(self.ctx, "c")["entries"]
        self.assertEqual("unknown", entry["change"])

    def test_the_names_of_changed_chapters_follow_a_pruned_parent(self):
        versions = [self._version(text, message="") for text in ("eins", "zwei", "drei")]
        # Only a periodic version may be thinned out; the others keep their generated names.
        labels = self.ctx.root / "labels.jsonl"
        said = [json.loads(line) for line in labels.read_text().splitlines()]
        for line in said:
            if line["id"] == versions[1]:
                line["kind"] = "periodic"
        labels.write_text("".join(json.dumps(line) + "\n" for line in said))
        self._prune(versions[1])
        newest = self.store.history(self.ctx)[0]
        changes = newest.get("changes")
        assert changes is not None
        self.assertEqual(["Kapitel"], changes["chapters"])

    def test_a_page_asked_from_a_thinned_version_goes_on_from_the_next(self):
        first, middle, _ = [self._version(text) for text in ("eins", "zwei", "drei")]
        self._prune(middle)
        page = self.store.chapter_timeline(self.ctx, "c", before=middle)
        self.assertEqual([first], [entry["hash"] for entry in page["entries"]])
        with self.assertRaises(HistoryRevisionNotFound):
            self.store.chapter_timeline(self.ctx, "c", before="0" * 64)

    def test_a_version_thinned_out_under_a_reader_is_gone_not_damaged(self):
        first, _ = [self._version(text) for text in ("eins", "zwei")]
        comparison = self.store.chapter_comparison_inputs(self.ctx, first)
        diff = self.store.diff_inputs(self.ctx, first)
        text = self.store.chapter_text_inputs(self.ctx, first, 1, "Kapitel")
        page = self.store.chapter_timeline_inputs(self.ctx)
        self._prune(first)
        for read in (
            lambda: self.store.render_chapter_comparison(self.ctx, comparison, "c"),
            lambda: self.store.render_diff(self.ctx, diff),
            lambda: self.store.render_chapter_text(self.ctx, text),
            lambda: self.store.render_chapter_timeline(self.ctx, page, "c"),
        ):
            with self.assertRaises(HistoryRevisionNotFound):
                read()

    def test_automatic_versions_never_push_a_kept_one_out_of_the_list(self):
        named = self._version("benannt", kind="manual")
        for number in range(45):
            self._version(f"Stand {number}", kind="periodic")
        listed = self.store.history(self.ctx)
        self.assertEqual(46, len(listed))
        self.assertEqual(named, listed[-1]["hash"])
        self.assertEqual({"automatic", "manual"}, {entry["kind"] for entry in listed})
        self.assertEqual(46, len(self.store.history(self.ctx, limit=2)))

    def test_the_list_sees_a_version_written_after_the_last_listing(self):
        self._version("eins")
        self.assertEqual(1, len(self.store.history(self.ctx)))
        self._version("zwei")
        self.assertEqual(2, len(self.store.history(self.ctx)))


if __name__ == "__main__":
    unittest.main()
