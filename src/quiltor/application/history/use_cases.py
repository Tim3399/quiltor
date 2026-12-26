"""Context-owned reads over a world's local version history."""

from __future__ import annotations

import threading
from collections.abc import Callable, Generator
from contextlib import contextmanager
from typing import Any

from quiltor.application.history.ports import HistoryReader
from quiltor.application.history.types import DiffInputs, HistoryContext

# A comparison holds the files it compares in memory and renders them in Python: this many at once.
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

    def chapter_text(
        self,
        context: HistoryContext,
        ref: str,
        chapter_index: int,
        title: str,
    ) -> dict[str, Any]:
        return self._history.chapter_version(
            context,
            ref,
            chapter_index,
            self._sanitize_filename(title),
        )

    def chapter_comparison(
        self,
        context: HistoryContext,
        ref: str,
        chapter_id: str,
    ) -> dict[str, Any]:
        return self._history.chapter_comparison(context, ref, chapter_id)

    def chapter_timeline(
        self,
        context: HistoryContext,
        chapter_id: str,
        *,
        limit: int,
        before: str,
    ) -> dict[str, Any]:
        return self._history.chapter_timeline(context, chapter_id, limit, before)


__all__ = ["HistoryUseCases"]
