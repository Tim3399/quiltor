"""Validated chapters and mark ranges shared by the DOCX and EPUB exporters."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal

from quiltor.application.manuscript_export import ExportLimitExceeded, InvalidExportContent
from quiltor.infrastructure.exporting._utf16 import _utf16_boundary

MAX_CHAPTERS = 10_000
MAX_PARAGRAPHS = 100_000
MAX_TEXT_CHARS = 10_000_000
MAX_MARKS = 500_000

ExportFormat = Literal["DOCX", "EPUB"]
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
            character == "\r"
            or (codepoint < 0x20 and character not in {"\t", "\n"})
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
    by_kind: dict[str, list[tuple[int, int]]] = {"bold": [], "italic": []}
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
    for kind in ("bold", "italic"):
        merged: list[list[int]] = []
        for start, end in sorted(by_kind[kind]):
            if merged and start <= merged[-1][1]:
                merged[-1][1] = max(merged[-1][1], end)
            else:
                merged.append([start, end])
        result.extend({"from": start, "to": end, "kind": kind} for start, end in merged)
    return tuple(result)


def marks_in_range(
    marks_by_kind: Mapping[str, Sequence[Mapping[str, Any]]],
    indexes: dict[str, int],
    start: int,
    end: int,
) -> tuple[dict[str, Any], ...]:
    """Cut the marks to one paragraph, with offsets relative to its start.

    ``indexes`` keeps the position per kind between calls: ask for the paragraphs in order.
    """
    result = []
    for kind in ("bold", "italic"):
        marks = marks_by_kind[kind]
        at = indexes[kind]
        while at < len(marks) and marks[at]["to"] <= start:
            at += 1
        indexes[kind] = at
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
