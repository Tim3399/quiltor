"""Context-owned reads over a world's local version history."""

from __future__ import annotations

import threading
from collections.abc import Callable, Generator
from contextlib import contextmanager
from typing import Any

from quiltor.application.history.ports import HistoryReader
from quiltor.application.history.types import (
    ChapterComparisonInputs,
    ChapterTextInputs,
    ChapterTimelineInputs,
    DiffInputs,
    HistoryContext,
)

# A comparison holds the files it compares in memory and renders them in Python; a chapter's
# comparison or timeline copies a version's database for each version it reads. This many at once.
_COMPARISONS_AT_ONCE = 2


class HistoryUseCases:
    def __init__(self, history: HistoryReader, sanitize_filename: Callable[[str], str]) -> None:
        self._history = history
        self._sanitize_filename = sanitize_filename
        self._comparisons = threading.BoundedSemaphore(_COMPARISONS_AT_ONCE)

    @contextmanager
    def comparison_slot(self) -> Generator[None]:
        """Wait until a comparison may run. Taken before the application's lock, never under it."""
        with self._comparisons:
            yield

    def entries(self, context: HistoryContext) -> list[dict[str, Any]]:
        return self._history.history(context)

    def diff_inputs(self, context: HistoryContext, ref: str, *, all_files: bool) -> DiffInputs:
        """Read what the comparison needs; the caller holds off saves only for this."""
        return self._history.diff_inputs(context, ref, text_only=not all_files)

    def render_diff(
        self, context: HistoryContext, inputs: DiffInputs, *, mode: str
    ) -> dict[str, Any]:
        return self._history.render_diff(context, inputs, word_diff=mode == "word")

    def chapter_text_inputs(
        self, context: HistoryContext, ref: str, chapter_index: int, title: str
    ) -> ChapterTextInputs:
        return self._history.chapter_text_inputs(
            context, ref, chapter_index, self._sanitize_filename(title)
        )

    def render_chapter_text(
        self, context: HistoryContext, inputs: ChapterTextInputs
    ) -> dict[str, Any]:
        return self._history.render_chapter_text(context, inputs)

    def chapter_comparison_inputs(
        self, context: HistoryContext, ref: str
    ) -> ChapterComparisonInputs:
        return self._history.chapter_comparison_inputs(context, ref)

    def render_chapter_comparison(
        self, context: HistoryContext, inputs: ChapterComparisonInputs, chapter_id: str
    ) -> dict[str, Any]:
        return self._history.render_chapter_comparison(context, inputs, chapter_id)

    def chapter_timeline_inputs(
        self, context: HistoryContext, *, limit: int, before: str
    ) -> ChapterTimelineInputs:
        return self._history.chapter_timeline_inputs(context, limit, before)

    def render_chapter_timeline(
        self, context: HistoryContext, inputs: ChapterTimelineInputs, chapter_id: str
    ) -> dict[str, Any]:
        return self._history.render_chapter_timeline(context, inputs, chapter_id)


__all__ = ["HistoryUseCases"]
