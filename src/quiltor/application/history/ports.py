"""Read-only version-history capability required by history use cases."""

from __future__ import annotations

from typing import Any, Protocol

from quiltor.application.history.types import (
    ChapterComparisonInputs,
    ChapterTextInputs,
    ChapterTimelineInputs,
    DiffInputs,
    HistoryContext,
)


class HistoryReader(Protocol):
    def history(self, context: HistoryContext, /, limit: int = 40) -> list[dict[str, Any]]: ...

    def diff_inputs(
        self,
        context: HistoryContext,
        /,
        ref: str,
        text_only: bool = True,
    ) -> DiffInputs: ...

    def render_diff(
        self,
        context: HistoryContext,
        /,
        inputs: DiffInputs,
        word_diff: bool = True,
    ) -> dict[str, Any]: ...

    def chapter_text_inputs(
        self,
        context: HistoryContext,
        /,
        ref: str,
        chapter_index: int,
        filename: str,
    ) -> ChapterTextInputs: ...

    def render_chapter_text(
        self, context: HistoryContext, /, inputs: ChapterTextInputs
    ) -> dict[str, Any]: ...

    def chapter_comparison_inputs(
        self,
        context: HistoryContext,
        /,
        ref: str,
    ) -> ChapterComparisonInputs: ...

    def render_chapter_comparison(
        self, context: HistoryContext, /, inputs: ChapterComparisonInputs, chapter_id: str
    ) -> dict[str, Any]: ...

    def chapter_timeline_inputs(
        self,
        context: HistoryContext,
        /,
        limit: int = 20,
        before: str = "",
    ) -> ChapterTimelineInputs: ...

    def render_chapter_timeline(
        self, context: HistoryContext, /, inputs: ChapterTimelineInputs, chapter_id: str
    ) -> dict[str, Any]: ...


__all__ = ["HistoryReader"]
