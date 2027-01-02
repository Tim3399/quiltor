from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Protocol

from quiltor.application.worlds.types import PublicWorld

MAX_DOCX_BYTES = 8 * 1024 * 1024
MAX_IMPORT_BYTES = MAX_DOCX_BYTES
WARNING_CODES = frozenset(
    {
        "images",
        "hyperlinks",
        "headers_footers",
        "footnotes_endnotes",
        "comments",
        "numbering",
        "fields",
        "formatting",
    }
)


@dataclass(frozen=True, slots=True)
class ImportChapter:
    source_index: int
    heading: str
    title: str
    body: str
    marks: tuple[dict[str, Any], ...]
    body_paragraphs: int


@dataclass(frozen=True, slots=True)
class ParsedManuscript:
    title: str
    chapters: tuple[ImportChapter, ...]
    source_words: int
    source_paragraphs: int
    warnings: tuple[dict[str, Any], ...]


@dataclass(frozen=True, slots=True)
class ImportUnit:
    index: int
    text: str
    marks: tuple[dict[str, Any], ...]
    is_heading: bool


@dataclass(frozen=True, slots=True)
class ParsedUnitManuscript:
    format: str
    title: str
    units: tuple[ImportUnit, ...]
    source_words: int
    source_paragraphs: int
    warnings: tuple[dict[str, Any], ...]
    # Changes of a Word file that the import accepted; no loss, so no warning (T-202).
    tracked_changes: int = 0


class ManuscriptImportRepository(Protocol):
    def preview(self, file_name: str, content: bytes, selection: Any = None) -> dict[str, Any]: ...

    def publish(
        self,
        file_name: str,
        content: bytes,
        source_sha256: str,
        title: str,
        chapters: Any,
        acknowledged_warnings: Any,
        request_id: str,
        owner_sub: str,
    ) -> PublicWorld: ...

    def exists(self, request_id: str, owner_sub: str) -> bool: ...

    def preview_v2(
        self, file_name: str, content: bytes, selection: Any = None
    ) -> dict[str, Any]: ...

    def publish_v2(
        self,
        file_name: str,
        content: bytes,
        source_sha256: str,
        title: str,
        chapters: Any,
        acknowledged_warnings: Any,
        request_id: str,
        owner_sub: str,
    ) -> PublicWorld: ...


__all__ = [
    "MAX_DOCX_BYTES",
    "MAX_IMPORT_BYTES",
    "WARNING_CODES",
    "ImportChapter",
    "ImportUnit",
    "ManuscriptImportRepository",
    "ParsedManuscript",
    "ParsedUnitManuscript",
]
