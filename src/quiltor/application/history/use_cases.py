"""Context-owned reads over a world's local version history."""

from __future__ import annotations

from collections.abc import Callable
from contextlib import AbstractContextManager

from quiltor.application.history.comparison_slots import ComparisonSlots
from quiltor.application.history.ports import HistoryReader
from quiltor.application.history.types import (
    ChapterComparison,
    ChapterComparisonInputs,
    ChapterText,
    ChapterTextInputs,
    ChapterTimeline,
    ChapterTimelineInputs,
    DiffInputs,
    HistoryContext,
    HistoryDiff,
    HistoryEntry,
)


class HistoryUseCases:
    def __init__(self, history: HistoryReader, sanitize_filename: Callable[[str], str]) -> None:
        self._history = history
        self._sanitize_filename = sanitize_filename
        self._comparisons = ComparisonSlots()

    def comparison_slot(self, owner: str) -> AbstractContextManager[None]:
        """Wait until `owner` may compare; `HistoryComparisonBusy` when that takes too long.
        Taken before the application's lock, never under it."""
        return self._comparisons.taking(owner)

    def entries(self, context: HistoryContext) -> list[HistoryEntry]:
        return self._history.history(context)

    def diff_inputs(self, context: HistoryContext, ref: str, *, all_files: bool) -> DiffInputs:
        """Read what the comparison needs; the caller holds off saves only for this."""
        return self._history.diff_inputs(context, ref, text_only=not all_files)

    def render_diff(self, context: HistoryContext, inputs: DiffInputs, *, mode: str) -> HistoryDiff:
        return self._history.render_diff(context, inputs, word_diff=mode == "word")

    def chapter_text_inputs(
        self, context: HistoryContext, ref: str, chapter_index: int, title: str
    ) -> ChapterTextInputs:
        return self._history.chapter_text_inputs(
            context, ref, chapter_index, self._sanitize_filename(title)
        )

    def render_chapter_text(
        self, context: HistoryContext, inputs: ChapterTextInputs
    ) -> ChapterText:
        return self._history.render_chapter_text(context, inputs)

    def chapter_comparison_inputs(
        self, context: HistoryContext, ref: str
    ) -> ChapterComparisonInputs:
        return self._history.chapter_comparison_inputs(context, ref)

    def render_chapter_comparison(
        self, context: HistoryContext, inputs: ChapterComparisonInputs, chapter_id: str
    ) -> ChapterComparison:
        return self._history.render_chapter_comparison(context, inputs, chapter_id)

    def chapter_timeline_inputs(
        self, context: HistoryContext, *, limit: int, before: str
    ) -> ChapterTimelineInputs:
        return self._history.chapter_timeline_inputs(context, limit, before)

    def render_chapter_timeline(
        self, context: HistoryContext, inputs: ChapterTimelineInputs, chapter_id: str
    ) -> ChapterTimeline:
        return self._history.render_chapter_timeline(context, inputs, chapter_id)


__all__ = ["HistoryUseCases"]
