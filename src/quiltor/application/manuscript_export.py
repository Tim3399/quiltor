"""Review and export a revision-bound manuscript without mutating its source."""

from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any, Literal, NotRequired, TypedDict

from quiltor.application.document_wire_v1 import InvalidDocumentWireV1, encode_document_v1
from quiltor.application.documents.ports import DocumentRepository
from quiltor.application.errors import ApplicationConflict, InvalidApplicationInput
from quiltor.domain.json_values import as_object
from quiltor.domain.manuscript import flatten_tree, structure_or_flat
from quiltor.domain.white_space import trimmed_name, word_count

Preset = Literal["editor", "normseite", "epub"]
WarningCode = Literal["notes", "references", "folders", "excluded_chapters", "extensions"]
ExportFileName = Literal[
    "Quiltor-Manuskript.docx", "Quiltor-Normseite.docx", "Quiltor-Manuskript.epub"
]
PRESETS: tuple[Preset, ...] = ("editor", "normseite", "epub")
WARNING_CODES: tuple[WarningCode, ...] = (
    "notes",
    "references",
    "folders",
    "excluded_chapters",
    "extensions",
)
DOCX_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
EPUB_MEDIA_TYPE = "application/epub+zip"
FILE_NAMES: dict[Preset, ExportFileName] = {
    "editor": "Quiltor-Manuskript.docx",
    "normseite": "Quiltor-Normseite.docx",
    "epub": "Quiltor-Manuskript.epub",
}


class ExportedChapter(TypedDict):
    id: str
    title: str
    words: int
    excerpt: str


class ExportCounts(TypedDict):
    manuscriptChapters: int
    manuscriptWords: int
    exportedChapters: int
    exportedWords: int


class ExportWarning(TypedDict):
    code: WarningCode
    count: int


class EpubMetadata(TypedDict):
    title: str
    author: str
    language: str


class ExportPreview(TypedDict):
    """What the author approves before the export (contracts/application-api/manuscript-export
    and manuscript-epub-export)."""

    preset: Preset
    revision: int
    sourceSha256: str
    fileName: ExportFileName
    chapters: list[ExportedChapter]
    counts: ExportCounts
    warnings: list[ExportWarning]
    # Only for the EPUB.
    metadata: NotRequired[EpubMetadata]


class InvalidExportRequest(InvalidApplicationInput):
    code = "manuscript_export.invalid_request"


class EmptyExportBook(InvalidApplicationInput):
    code = "manuscript_export.empty_book"


class InvalidExportContent(InvalidApplicationInput):
    code = "manuscript_export.invalid_content"


class ExportLimitExceeded(InvalidApplicationInput):
    code = "manuscript_export.limit_exceeded"


class ExportPreviewMismatch(ApplicationConflict):
    code = "manuscript_export.preview_mismatch"


class ExportWarningsUnacknowledged(InvalidApplicationInput):
    code = "manuscript_export.warnings_unacknowledged"


def validate_preset(preset: object) -> Preset:
    if not isinstance(preset, str) or preset not in PRESETS:
        raise InvalidExportRequest("Unknown manuscript export preset.")
    return preset


class ManuscriptExportUseCases:
    def __init__(
        self,
        documents: DocumentRepository,
        render: Callable[[list[dict[str, Any]], str], bytes],
        render_epub: Callable[[list[dict[str, Any]], EpubMetadata, str], bytes] | None = None,
    ) -> None:
        self._documents = documents
        self._render = render
        self._render_epub = render_epub

    @staticmethod
    def _epub_metadata(state: Mapping[str, object]) -> EpubMetadata:
        layout = as_object(state.get("bookLayout", {}))
        if layout is None:
            raise InvalidExportContent("The book metadata is invalid.")
        title = layout.get("bookTitle", "")
        author = layout.get("author", "")
        language = state.get("language", "de")
        if (
            not isinstance(title, str)
            or len(title) > 1_000
            or not isinstance(author, str)
            or len(author) > 1_000
            or not isinstance(language, str)
            or len(language) > 64
            or not re.fullmatch(r"[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*", language)
        ):
            raise InvalidExportContent("The book metadata is invalid.")
        return {
            "title": trimmed_name(title) or "Manuskript",
            "author": trimmed_name(author),
            "language": language,
        }

    def _snapshot(
        self, database: Path, requested: str
    ) -> tuple[ExportPreview, list[dict[str, Any]]]:
        preset = validate_preset(requested)
        state = self._documents.load("manuscript", database)
        revision = self._documents.revision("manuscript", database)
        try:
            state = encode_document_v1("manuscript", state, revision)["payload"]
        except InvalidDocumentWireV1 as error:
            raise InvalidExportContent("The saved manuscript cannot be exported.") from error
        chapters_by_id = {chapter["id"]: chapter for chapter in state["chapters"]}
        structure = structure_or_flat(chapters_by_id, state.get("structure"))
        chapters = [
            chapters_by_id[chapter_id]
            for chapter_id in flatten_tree(chapters_by_id, structure)
            if chapters_by_id[chapter_id].get("inBook", True)
        ]
        if not chapters:
            raise EmptyExportBook("The book contains no chapters.")
        digest = hashlib.sha256(
            json.dumps(
                {"state": state, "preset": preset},
                ensure_ascii=True,
                sort_keys=True,
                separators=(",", ":"),
                allow_nan=False,
            ).encode("ascii")
        ).hexdigest()
        known_chapter = {
            "id",
            "inBook",
            "title",
            "body",
            "note",
            "noteReferences",
            "noteMarks",
            "storyTime",
            "mentions",
            "marks",
            "wordTarget",
        }
        known_manuscript = {
            "chapters",
            "structure",
            "trash",
            "bookLayout",
            "language",
            "grammarMode",
            "words",
            "activeSymbols",
            "hiddenElements",
            "grammarGroupsOff",
            "styleGroupsOff",
            "styleThresholds",
            "styleWords",
            "styleIgnoredWords",
            "importSource",
            "writingGoal",
            "writingDays",
            "writingGarden",
        }
        counts: dict[WarningCode, int] = {
            "notes": sum(bool(chapter.get("note")) for chapter in chapters),
            "references": sum(
                len(chapter.get("mentions", [])) + bool(chapter.get("storyTime"))
                for chapter in chapters
            ),
            "folders": len(structure["folders"]),
            "excluded_chapters": len(state["chapters"]) - len(chapters),
            "extensions": len(state.keys() - known_manuscript)
            + sum(len(chapter.keys() - known_chapter) for chapter in chapters),
        }
        preview: ExportPreview = {
            "preset": preset,
            "revision": revision,
            "sourceSha256": digest,
            "fileName": FILE_NAMES[preset],
            "chapters": [
                {
                    "id": chapter["id"],
                    "title": chapter["title"],
                    "words": word_count(chapter["body"]),
                    "excerpt": chapter["body"][:280],
                }
                for chapter in chapters
            ],
            "counts": {
                "manuscriptChapters": len(state["chapters"]),
                "manuscriptWords": sum(
                    word_count(chapter["body"]) for chapter in state["chapters"]
                ),
                "exportedChapters": len(chapters),
                "exportedWords": sum(word_count(chapter["body"]) for chapter in chapters),
            },
            "warnings": [
                {"code": code, "count": counts[code]} for code in WARNING_CODES if counts[code]
            ],
        }
        if preset == "epub":
            preview["metadata"] = self._epub_metadata(state)
        return preview, chapters

    def _render_snapshot(self, preview: ExportPreview, chapters: list[dict[str, Any]]) -> bytes:
        if "metadata" in preview:
            if self._render_epub is None:
                raise InvalidExportRequest("EPUB export is unavailable.")
            return self._render_epub(chapters, preview["metadata"], preview["sourceSha256"])
        return self._render(chapters, preview["preset"])

    def preview(self, database: Path, preset: str) -> ExportPreview:
        preview, chapters = self._snapshot(database, preset)
        # Run the same bounded serializer before the author approves the preview.
        # No file, generated archive, or manuscript content is persisted here.
        self._render_snapshot(preview, chapters)
        return preview

    def export(self, database: Path, payload: dict[str, Any]) -> tuple[str, bytes]:
        preview, chapters = self._snapshot(database, payload["preset"])
        if (
            payload["revision"] != preview["revision"]
            or payload["sourceSha256"] != preview["sourceSha256"]
        ):
            raise ExportPreviewMismatch("The manuscript changed after the export preview.")
        required = {warning["code"] for warning in preview["warnings"]}
        if set(payload["acknowledgedWarnings"]) != required:
            raise ExportWarningsUnacknowledged("Review the current export warnings.")
        return preview["fileName"], self._render_snapshot(preview, chapters)
