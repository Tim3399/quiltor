"""What one world extraction has read and what it has not, across its parts and groups (T-416).

A part that fails costs its own stretch of the manuscript, not the whole job. The state is kept
per job: a job fails only when not a single part was answered, and the rules that end it early
count across the borders of its chapter groups.
"""

from __future__ import annotations

import re
import traceback
from bisect import bisect_right
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import PurePath
from typing import Any

from quiltor.domain.story_world.knowledge import chapter_parts, scoped_chapters
from quiltor.modules.assistant.engines import ClientEngineFailure
from quiltor.modules.assistant.kept_parts import KeptParts
from quiltor.modules.assistant.ports import (
    ChapterTooLongError,
    ExtractionIncompleteError,
    ExtractionPartFailedError,
    IncompleteInferenceResponse,
    InferenceBusyError,
    InferenceConnectionLostError,
    InferenceContextTooLargeError,
    InferenceDeadlineError,
    InferenceRefusedError,
    InferenceTimeoutError,
    InferenceUnavailableError,
    InferenceValidationError,
)
from quiltor.modules.assistant.prompts import DEFAULT_ASSISTANT_LANGUAGE, UNTITLED_CHAPTER
from quiltor.modules.assistant.usage_meter import UsageRefused

#: Parts failing one after the other that end the whole job (D-291).
FAILURES_IN_A_ROW = 2
STARTS_WITH_WORDS = 8
STARTS_WITH_CHARS = 60
STOPPED = "stopped"

_VISIBLE = re.compile(r"\S")

# Positions in a chapter count its visible characters only: cutting a chapter into parts,
# joining the rest and cutting again moves whitespace and nothing else.
Positions = dict[str, list[int]]


def is_cancelled(exc: BaseException) -> bool:
    """The author cancelled, or the server stops: everything is discarded, as before."""
    if isinstance(exc, ClientEngineFailure):
        return exc.code == "cancelled"
    return isinstance(exc, InferenceUnavailableError) and str(exc) == "cancelled"


def may_retry(exc: Exception) -> bool:
    """Whether the same part can pass on a second try with the same input."""
    if is_cancelled(exc) or isinstance(
        exc,
        (
            InferenceConnectionLostError,
            InferenceDeadlineError,
            InferenceContextTooLargeError,
            InferenceRefusedError,
            UsageRefused,
        ),
    ):
        return False
    return not (isinstance(exc, ClientEngineFailure) and exc.code == "client_unavailable")


def ends_job(exc: Exception) -> bool:
    """Nothing after this part can go better: the engine is gone, or the usage limit
    reached (T-584: the run ends with what it has read). A busy engine is not gone (T-245)."""
    if isinstance(exc, InferenceBusyError):
        return False
    if isinstance(exc, ClientEngineFailure):
        return exc.code in {"engine_unavailable", "client_unavailable"}
    return isinstance(exc, (InferenceUnavailableError, UsageRefused))


def ends_group(exc: Exception) -> bool:
    """No engine error: the text of this group cannot be taken further, the next group may."""
    return isinstance(exc, (ChapterTooLongError, ExtractionIncompleteError))


def may_go_on(exc: Exception) -> bool:
    """Whether a later run with the same text and model can answer this part (T-346)."""
    return not isinstance(exc, InferenceContextTooLargeError)


def reason_of(exc: Exception) -> str:
    if isinstance(exc, UsageRefused):
        return STOPPED
    if isinstance(exc, InferenceTimeoutError):
        return "timeout"
    if isinstance(exc, (InferenceValidationError, IncompleteInferenceResponse)):
        return "validation"
    if isinstance(exc, ClientEngineFailure):
        if exc.code == "client_unavailable":
            return "not_picked_up"
        return "engine" if exc.code in {"engine_unavailable", "provider_error"} else "other"
    if isinstance(exc, (InferenceUnavailableError, InferenceConnectionLostError)):
        return "engine"
    if isinstance(exc, ExtractionIncompleteError):
        return "other"
    # The chapter takes too many parts: splitting it helps. A call that is too much for the
    # window of the AI is another matter: splitting does not reliably help (T-456).
    if isinstance(exc, ChapterTooLongError):
        return "too_long"
    return "context_too_large" if isinstance(exc, InferenceContextTooLargeError) else "other"


def is_expected(exc: BaseException) -> bool:
    """A failure of the engine or of the text. Anything else is a bug in a program."""
    return isinstance(
        exc,
        (
            ExtractionPartFailedError,
            IncompleteInferenceResponse,
            InferenceConnectionLostError,
            InferenceContextTooLargeError,
            InferenceRefusedError,
            InferenceTimeoutError,
            InferenceUnavailableError,
            InferenceValidationError,
            UsageRefused,
        ),
    )


def whereabouts(exc: BaseException) -> str:
    """Where an unexpected exception came from: types, places and the length of its text. Never
    the text itself, nor a source line: a KeyError or a decoder error quotes what it was given,
    and that can be the author's manuscript (F-416-8)."""
    chain: list[str] = []
    current: BaseException | None = exc
    while current is not None and len(chain) < 5:
        frames = traceback.extract_tb(current.__traceback__)[-12:]
        places = " < ".join(
            f"{PurePath(frame.filename).name}:{frame.lineno} {frame.name}"
            for frame in reversed(frames)
        )
        chain.append(f"{type(current).__name__} ({len(str(current))} characters) at {places}")
        current = current.__cause__ or current.__context__
    return " caused by ".join(chain)


def _size(text: object) -> int:
    return len(_VISIBLE.findall(str(text or "")))


def _cut(done: str, part: str) -> str:
    """The tail of ``part`` that follows ``done``, from its last whole word on."""
    return part[max(done.rfind(" "), 0) :].strip() if len(done) < len(part) else ""


def start_positions(manuscript: Mapping[str, object], chapter_ids: Sequence[str]) -> Positions:
    return {
        str(chapter.get("id")): list(range(_size(chapter.get("body"))))
        for chapter in scoped_chapters(manuscript, chapter_ids)
    }


def original_paragraphs(
    original: Mapping[str, object],
    current: Mapping[str, object],
    chapter_ids: Sequence[str],
    positions: Positions,
    repeated: Positions,
) -> dict[str, list[list[int]]]:
    """For every part the chapters of ``current`` are cut into, the parts of the original chapter
    it holds, in the order of the text. The word a cut repeats for its context (``repeated``)
    does not count: it was read with the part before."""
    starts: dict[str, list[int]] = {}
    for chapter in scoped_chapters(original, chapter_ids):
        sizes = [_size(part) for part in chapter_parts(str(chapter.get("body") or ""))]
        starts[str(chapter.get("id"))] = [sum(sizes[:index]) for index in range(len(sizes))]
    result: dict[str, list[list[int]]] = {}
    for chapter in scoped_chapters(current, chapter_ids):
        chapter_id = str(chapter.get("id"))
        held: list[list[int]] = []
        cursor = 0
        for part in chapter_parts(str(chapter.get("body") or "")):
            end = cursor + _size(part)
            here = positions[chapter_id][cursor:end]
            again = set(repeated.get(chapter_id, []))
            fresh = [position for position in here if position not in again] or here
            found = (bisect_right(starts[chapter_id], position) - 1 for position in fresh)
            held.append(list(dict.fromkeys(found)))
            cursor = end
        result[chapter_id] = held
    return result


def split_positions(
    manuscript: Mapping[str, object],
    chapter_ids: Sequence[str],
    sent: Sequence[Any],
    positions: Positions,
) -> tuple[Positions, Positions, Positions]:
    """The positions ``sent`` carried and those it left, per chapter; the cut is the one
    ``remaining_manuscript`` makes. The third are those of the left that it carried too."""
    texts = {chunk.id: chunk.text for chunk in sent}
    carried: Positions = {}
    left: Positions = {}
    repeated: Positions = {}
    for chapter in scoped_chapters(manuscript, chapter_ids):
        chapter_id = str(chapter.get("id"))
        known = positions.get(chapter_id, [])
        taken: list[int] = []
        rest: list[int] = []
        cursor = 0
        for index, part in enumerate(chapter_parts(str(chapter.get("body") or ""))):
            end = cursor + _size(part)
            done = texts.get(f"chapter:{chapter_id}:{index}")
            border = cursor if done is None else end - _size(_cut(done, part))
            taken += known[cursor:border]
            rest += known[border:end]
            if done is not None:
                both = known[border : cursor + _size(done)]
                # A word cut in half is sent again whole, and read only then.
                whole = len(done) < len(part) and part[len(done)].isspace()
                repeated.setdefault(chapter_id, []).extend(both if whole else [])
            cursor = end
        carried[chapter_id], left[chapter_id] = taken, rest
    return carried, left, repeated


def starts_with(body: str, first: int, end: int) -> str:
    """The first words of the visible characters ``first`` to ``end``: from the first whole word
    on, at most STARTS_WITH_WORDS words and STARTS_WITH_CHARS characters."""
    offsets = [match.start() for match in _VISIBLE.finditer(body)]
    start, stop = offsets[first], offsets[end - 1] + 1
    while stop < len(body) and not body[stop].isspace():
        stop += 1
    text = body[start:stop]
    words = text.split()
    if start > 0 and not body[start - 1].isspace() and len(words) > 1:
        words = words[1:]
    result = ""
    for word in words[:STARTS_WITH_WORDS]:
        longer = f"{result} {word}".strip()
        if len(longer) > STARTS_WITH_CHARS:
            break
        result = longer
    return result or words[0][:STARTS_WITH_CHARS]


@dataclass
class ExtractionRun:
    """One job. ``first_error`` is what the first failed part ended with, after its retry."""

    succeeded: int = 0
    failed_in_a_row: int = 0
    first_error: Exception | None = None
    stopped: bool = False
    _gaps: dict[str, list[tuple[int, int, str]]] = field(default_factory=dict)
    #: What every failed part ended with, by type and reason only (F-416-8).
    failures: list[dict[str, str]] = field(default_factory=list)
    _notes: dict[str, str] = field(default_factory=dict)
    #: The tempIds of the ambiguous creates kept so far: cards that wait for the author (T-397).
    open_choices: set[str] = field(default_factory=set)
    #: The finished parts, for a later run to go on from (T-346); None outside a stored job.
    kept: KeptParts | None = None

    def answered(self) -> None:
        self.succeeded += 1
        self.failed_in_a_row = 0

    def failed(self, exc: Exception, part: int) -> None:
        self.failures.append({"error": type(exc).__name__, "reason": reason_of(exc)})
        if self.first_error is None:
            self.first_error = exc
            if isinstance(exc, InferenceDeadlineError):
                # Each part has its time and the job has its time (D-238).
                self.first_error = ExtractionIncompleteError(f"part {part}: {exc}")
                self.first_error.__cause__ = exc

    def part_failed(self) -> None:
        """A failure of the engine, as opposed to one of the text."""
        self.failed_in_a_row += 1
        if self.failed_in_a_row >= FAILURES_IN_A_ROW:
            self.stopped = True

    def lost(self, positions: Positions, notes: Sequence[str], reason: str) -> None:
        """These positions, and the notes of these chapters, were not read."""
        for chapter_id, held in positions.items():
            gaps = self._gaps.setdefault(chapter_id, [])
            for position in held:
                if gaps and gaps[-1][1] == position and gaps[-1][2] == reason:
                    gaps[-1] = (gaps[-1][0], position + 1, reason)
                else:
                    gaps.append((position, position + 1, reason))
        for chapter_id in notes:
            self._notes.setdefault(chapter_id, reason)

    def lose_rest(
        self,
        manuscript: Mapping[str, object],
        chapter_ids: Sequence[str],
        positions: Positions,
        reason: str,
    ) -> None:
        """Everything still in ``manuscript`` stays unread."""
        notes = [
            str(chapter.get("id"))
            for chapter in scoped_chapters(manuscript, chapter_ids)
            if _size(chapter.get("note"))
        ]
        self.lost(positions, notes, reason)

    def skip(self, manuscript: Mapping[str, object], chapter_ids: Sequence[str]) -> None:
        """A group that was never begun."""
        positions = start_positions(manuscript, chapter_ids)
        self.lose_rest(manuscript, chapter_ids, positions, STOPPED)

    def missing(
        self, manuscript: Mapping[str, object], chapter_ids: Sequence[str] | None, language: str
    ) -> list[dict[str, str]]:
        """One entry per chapter and contiguous stretch, in the order of the book. ``startsWith``
        is the author's text: it belongs into the reply, never into a log or a trace."""
        untitled = UNTITLED_CHAPTER.get(language, UNTITLED_CHAPTER[DEFAULT_ASSISTANT_LANGUAGE])
        entries: list[dict[str, str]] = []
        for chapter in scoped_chapters(manuscript, chapter_ids):
            chapter_id = str(chapter.get("id"))
            title = chapter.get("title")
            base = {
                "chapterId": chapter_id,
                "chapterTitle": title if isinstance(title, str) and title else untitled,
            }
            body = str(chapter.get("body") or "")
            total = _size(body)
            gaps = sorted(self._gaps.get(chapter_id, []))
            whole = bool(gaps) and sum(end - first for first, end, _ in gaps) == total
            if whole:
                # Nothing of it was read, whatever the reasons: the first one began it. Its note
                # goes with it (F-416-7).
                entries.append({**base, "scope": "chapter", "reason": gaps[0][2]})
                gaps = []
            merged: list[tuple[int, int, str]] = []
            for first, end, reason in gaps:
                if merged and merged[-1][1] == first and merged[-1][2] == reason:
                    merged[-1] = (merged[-1][0], end, reason)
                else:
                    merged.append((first, end, reason))
            entries.extend(
                {
                    **base,
                    "scope": "from" if end == total else "range",
                    "startsWith": starts_with(body, first, end),
                    "reason": reason,
                }
                for first, end, reason in merged
            )
            if chapter_id in self._notes and not whole:
                entries.append({**base, "scope": "note", "reason": self._notes[chapter_id]})
        return entries


def partial_reply(count: int, language: str) -> dict[str, Any]:
    """No ``messageKey``: a client without the new one would fail on it, and shows ``message``
    instead (F-416-5). The client that knows partial results reads ``extraction.complete``."""
    if count:
        message = (
            f"{count} proposals prepared, but not everything was read. What is missing is in the "
            "note. Each proposal can be reviewed and applied individually."
            if language == "en"
            else f"{count} Vorschläge vorbereitet, aber nicht alles wurde gelesen. Was fehlt, steht "
            "im Hinweis. Jeder Vorschlag kann einzeln geprüft und übernommen werden."
        )
    else:
        message = (
            "Nothing new was found in the part that was read."
            if language == "en"
            else "Im gelesenen Teil wurde nichts Neues gefunden."
        )
    return {"message": message}


def failures_trace(failures: Sequence[Mapping[str, str]]) -> dict[str, Any]:
    return {"step": "extraction_failures", "failures": [dict(item) for item in failures]}


def missing_trace(missing: Sequence[Mapping[str, str]]) -> dict[str, Any]:
    return {
        "step": "extraction_missing",
        "missing": [
            {key: item[key] for key in ("chapterId", "scope", "reason")} for item in missing
        ],
    }


__all__ = ["ExtractionRun", "missing_trace", "partial_reply"]
