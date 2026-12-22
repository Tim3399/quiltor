"""Validated chapters, their paragraphs and formatted runs, shared by DOCX and EPUB."""

from __future__ import annotations

from collections.abc import Iterator, Mapping, Sequence, Set
from dataclasses import dataclass
from itertools import pairwise
from typing import Any, Literal

from quiltor.application.manuscript_export import ExportLimitExceeded, InvalidExportContent
from quiltor.domain.text_offsets import utf16_length

MAX_CHAPTERS = 10_000
MAX_PARAGRAPHS = 100_000
MAX_TEXT_CHARS = 10_000_000
MAX_MARKS = 500_000

ExportFormat = Literal["DOCX", "EPUB"]
_KINDS = ("bold", "italic")
_ARTICLES: dict[ExportFormat, str] = {"DOCX": "A", "EPUB": "An"}


@dataclass(frozen=True, slots=True)
class ExportChapter:
    title: str
    body: str
    marks: tuple[dict[str, Any], ...] = ()


def validated_chapters(value: Any, export_format: ExportFormat) -> tuple[ExportChapter, ...]:
    if isinstance(value, (str, bytes)) or not isinstance(value, Sequence):
        raise InvalidExportContent(f"{export_format} chapters must be an ordered sequence.")
    if not value:
        raise InvalidExportContent(f"At least one chapter is required for {export_format} export.")
    if len(value) > MAX_CHAPTERS:
        raise ExportLimitExceeded(f"The {export_format} export contains too many chapters.")
    result = []
    text_chars = paragraphs = mark_count = 0
    for item in value:
        if isinstance(item, ExportChapter):
            chapter = item
        elif isinstance(item, Mapping) and {"title", "body"} <= set(item):
            chapter = ExportChapter(item["title"], item["body"], item.get("marks", ()))
        else:
            raise InvalidExportContent(
                f"{_ARTICLES[export_format]} {export_format} chapter is invalid."
            )
        if not isinstance(chapter.title, str) or not isinstance(chapter.body, str):
            raise InvalidExportContent(f"{export_format} chapter text must be a string.")
        validate_text(chapter.title, export_format)
        validate_text(chapter.body, export_format)
        text_chars += len(chapter.title) + len(chapter.body)
        paragraphs += 1 + len(chapter.body.split("\n\n"))
        if text_chars > MAX_TEXT_CHARS:
            raise ExportLimitExceeded(f"The {export_format} export contains too much text.")
        if paragraphs > MAX_PARAGRAPHS:
            raise ExportLimitExceeded(f"The {export_format} export contains too many paragraphs.")
        if isinstance(chapter.marks, (str, bytes)) or not isinstance(chapter.marks, Sequence):
            raise InvalidExportContent(f"{export_format} marks must be an ordered sequence.")
        mark_count += len(chapter.marks)
        if mark_count > MAX_MARKS:
            raise ExportLimitExceeded(f"The {export_format} export contains too many marks.")
        marks = _merged_marks(chapter.body, chapter.marks, export_format)
        result.append(ExportChapter(chapter.title, chapter.body, marks))
    return tuple(result)


def validate_text(value: str, export_format: ExportFormat) -> None:
    for character in value:
        codepoint = ord(character)
        if (
            (codepoint < 0x20 and character not in {"\t", "\n"})
            or 0xD800 <= codepoint <= 0xDFFF
            or codepoint in {0xFFFE, 0xFFFF}
        ):
            raise InvalidExportContent(
                f"{export_format} text contains an unrepresentable character."
            )


def _merged_marks(
    text: str, value: Sequence[Any], export_format: ExportFormat
) -> tuple[dict[str, Any], ...]:
    encoded = text.encode("utf-16-le")
    length = len(encoded) // 2
    by_kind: dict[str, list[tuple[int, int]]] = {kind: [] for kind in _KINDS}
    for mark in value:
        if not isinstance(mark, Mapping) or set(mark) != {"from", "to", "kind"}:
            raise InvalidExportContent(
                f"{_ARTICLES[export_format]} {export_format} mark is invalid."
            )
        start, end, kind = mark["from"], mark["to"], mark["kind"]
        if (
            type(start) is not int
            or type(end) is not int
            or not isinstance(kind, str)
            or kind not in by_kind
            or start < 0
            or start >= end
            or end > length
            or not _utf16_boundary(encoded, start)
            or not _utf16_boundary(encoded, end)
        ):
            raise InvalidExportContent(
                f"{_ARTICLES[export_format]} {export_format} mark range is invalid."
            )
        by_kind[kind].append((start, end))
    result = []
    for kind in _KINDS:
        merged: list[list[int]] = []
        for start, end in sorted(by_kind[kind]):
            if merged and start <= merged[-1][1]:
                merged[-1][1] = max(merged[-1][1], end)
            else:
                merged.append([start, end])
        result.extend({"from": start, "to": end, "kind": kind} for start, end in merged)
    return tuple(result)


def marked_paragraphs(
    chapter: ExportChapter,
) -> Iterator[tuple[str, tuple[dict[str, Any], ...]]]:
    """Yield each paragraph of the body with its marks, relative to the paragraph's start."""
    marks_by_kind = {
        kind: [mark for mark in chapter.marks if mark["kind"] == kind] for kind in _KINDS
    }
    indexes = dict.fromkeys(_KINDS, 0)
    start = 0
    for text in chapter.body.split("\n\n"):
        end = start + utf16_length(text)
        yield text, _marks_in_range(marks_by_kind, indexes, start, end)
        start = end + 2


def _marks_in_range(
    marks_by_kind: Mapping[str, Sequence[Mapping[str, Any]]],
    indexes: dict[str, int],
    start: int,
    end: int,
) -> tuple[dict[str, Any], ...]:
    """Cut the marks to one paragraph, with offsets relative to its start.

    ``indexes`` keeps the position per kind between calls: ask for the paragraphs in order.
    """
    result = []
    for kind in _KINDS:
        marks = marks_by_kind[kind]
        at = indexes[kind]
        while at < len(marks) and marks[at]["to"] <= start:
            at += 1
        while at < len(marks) and marks[at]["from"] < end:
            mark = marks[at]
            result.append(
                {
                    "from": max(mark["from"], start) - start,
                    "to": min(mark["to"], end) - start,
                    "kind": kind,
                }
            )
            if mark["to"] > end:
                break
            at += 1
        indexes[kind] = at
    return tuple(result)


def formatted_runs(
    text: str, marks: Sequence[Mapping[str, Any]]
) -> Iterator[tuple[str, frozenset[str]]]:
    """Yield the text in pieces of one format each, with the kinds that are on in the piece.

    The marks of one kind neither overlap nor touch, as ``validated_chapters`` leaves them, so
    every start and end of a mark switches its kind.
    """
    switches: dict[int, set[str]] = {0: set(), utf16_length(text): set()}
    for mark in marks:
        for offset in (mark["from"], mark["to"]):
            switches.setdefault(offset, set()).add(mark["kind"])
    indexes = _python_indexes(text, switches.keys())
    active: frozenset[str] = frozenset()
    for start, end in pairwise(sorted(switches)):
        active ^= switches[start]
        yield text[indexes[start] : indexes[end]], active


def _utf16_boundary(encoded: bytes, offset: int) -> bool:
    if offset <= 0 or offset >= len(encoded) // 2:
        return True
    previous = int.from_bytes(encoded[(offset - 1) * 2 : offset * 2], "little")
    current = int.from_bytes(encoded[offset * 2 : (offset + 1) * 2], "little")
    return not (0xD800 <= previous <= 0xDBFF and 0xDC00 <= current <= 0xDFFF)


def _python_indexes(value: str, wanted: Set[int]) -> dict[int, int]:
    result = {}
    offset = 0
    for index, character in enumerate(value):
        if offset in wanted:
            result[offset] = index
        offset += 2 if ord(character) > 0xFFFF else 1
    if offset in wanted:
        result[offset] = len(value)
    return result
