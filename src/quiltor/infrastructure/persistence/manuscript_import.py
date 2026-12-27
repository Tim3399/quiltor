from __future__ import annotations

import hashlib
import json
import sqlite3
import uuid
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from quiltor.application.document_wire_v1 import encode_document_v1
from quiltor.application.manuscript_import import (
    MAX_IMPORT_BYTES,
    WARNING_CODES,
    ConflictingManuscriptRequest,
    InvalidManuscriptFile,
    InvalidManuscriptSelection,
    ManuscriptLimitExceeded,
    ManuscriptPreviewMismatch,
    ManuscriptPublicationFailed,
    ManuscriptWarningsUnacknowledged,
    ParsedManuscript,
    ParsedUnitManuscript,
)
from quiltor.application.worlds import WorldSummary
from quiltor.application.worlds.errors import WorldRequestClaimed
from quiltor.application.worlds.types import PublicWorld
from quiltor.domain.manuscript.tree import flatten_tree, validate_tree
from quiltor.domain.text_offsets import utf16_length
from quiltor.domain.white_space import trimmed_name, word_count
from quiltor.infrastructure.importing.docx import parse_docx, parse_docx_units
from quiltor.infrastructure.importing.text_formats import parse_markdown_units, parse_text_units
from quiltor.infrastructure.persistence.sqlite import (
    manuscript,
    schema,
    story_world,
    storyboards,
    world_catalog,
)
from quiltor.infrastructure.persistence.sqlite.config import SQLitePaths
from quiltor.infrastructure.persistence.sqlite.connection import connection
from quiltor.infrastructure.persistence.world_request import publish_exclusively


class SQLiteManuscriptImportRepository:
    def __init__(self, paths: SQLitePaths) -> None:
        self.paths = paths

    def preview(self, file_name: str, content: bytes, selection: Any = None) -> dict:
        return _reviewed(1, file_name, content, selection)[0]

    def exists(self, request_id: str, owner_sub: str) -> bool:
        """Whether the world of this request id is already there, for this account.

        Only a yes or no: `publish` decides what to do with it, with the data in hand. A
        request id that is no UUID has no world; `publish` refuses it.
        """
        try:
            normalized = _normalize_request_id(request_id)
        except ValueError:
            return False
        world_id = _world_id_of_request(owner_sub, normalized)
        return world_catalog.world_db_path(world_id, paths=self.paths).exists()

    def preview_v2(self, file_name: str, content: bytes, selection: Any = None) -> dict:
        return _reviewed(2, file_name, content, selection)[0]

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
    ) -> PublicWorld:
        return self._publish(
            1,
            file_name,
            content,
            source_sha256,
            title,
            chapters,
            acknowledged_warnings,
            request_id,
            owner_sub,
        )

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
    ) -> PublicWorld:
        return self._publish(
            2,
            file_name,
            content,
            source_sha256,
            title,
            chapters,
            acknowledged_warnings,
            request_id,
            owner_sub,
        )

    def _publish(
        self,
        protocol_version: int,
        file_name: str,
        content: bytes,
        source_sha256: str,
        title: str,
        chapters: Any,
        acknowledged_warnings: Any,
        request_id: str,
        owner_sub: str,
    ) -> PublicWorld:
        digest, normalized_request_id = _reviewed_request(content, source_sha256, request_id)
        preview, selected = _reviewed(
            protocol_version,
            file_name,
            content,
            {"title": title, "chapters": chapters},
            require_selection=True,
        )
        selected_title = preview["title"]
        acknowledged = _acknowledgments(acknowledged_warnings, preview["warnings"])
        fingerprint = _fingerprint(
            {
                **({"protocolVersion": 2} if protocol_version == 2 else {}),
                "fileName": file_name,
                "sourceSha256": digest,
                "title": selected_title,
                "chapters": chapters,
                "acknowledgedWarnings": acknowledged,
            }
        )
        world_id = _world_id_of_request(owner_sub, normalized_request_id)
        self.paths.worlds.mkdir(parents=True, exist_ok=True)
        final = world_catalog.world_db_path(world_id, paths=self.paths)
        if final.exists():
            return self._existing(final, owner_sub, normalized_request_id, fingerprint).public()
        staged = self.paths.worlds / f".{world_id}.{uuid.uuid4().hex}.importing.sqlite3"
        imported_at = datetime.now(UTC).isoformat().replace("+00:00", "Z")
        chapter_records = [
            {
                "id": uuid.uuid4().hex,
                "title": chapter["title"],
                "body": chapter["body"],
                "note": "",
                "marks": chapter["marks"],
            }
            for chapter in selected
        ]
        state = {
            "chapters": chapter_records,
            "importSource": {
                "version": protocol_version,
                "fileName": file_name,
                "format": preview["format"],
                "sourceSha256": digest,
                "importedAt": imported_at,
                "counts": preview["counts"],
                "warnings": preview["warnings"],
            },
        }
        if protocol_version == 2:
            state["structure"] = _build_structure(
                selected, [chapter["id"] for chapter in chapter_records]
            )
        try:
            _write_checked(
                staged,
                state,
                {
                    "world_title": selected_title,
                    "owner_sub": owner_sub,
                    "manuscript_import_request_id": normalized_request_id,
                    "manuscript_import_fingerprint": fingerprint,
                    "manuscript_import_created_at": imported_at,
                },
            )
            # A hard link where there is one; where there is none a rename or an exclusive
            # claim (`world_request`). Never a write onto a world that exists.
            try:
                published = publish_exclusively(staged, final)
            except WorldRequestClaimed:
                # Without hard links another publisher holds the claim; it may have finished
                # meanwhile, so look for its world before giving up.
                if not final.exists():
                    raise
                published = False
            if not published:
                return self._existing(final, owner_sub, normalized_request_id, fingerprint).public()
        except (
            WorldRequestClaimed,
            ConflictingManuscriptRequest,
            InvalidManuscriptSelection,
            ManuscriptPreviewMismatch,
            ManuscriptWarningsUnacknowledged,
        ):
            raise
        except Exception as error:
            raise ManuscriptPublicationFailed(
                "Could not publish the imported manuscript."
            ) from error
        finally:
            for candidate in (Path(f"{staged}-wal"), Path(f"{staged}-shm"), staged):
                candidate.unlink(missing_ok=True)
        return WorldSummary(world_id, selected_title, "", imported_at).public()

    def _existing(
        self, path: Path, owner_sub: str, request_id: str, fingerprint: str
    ) -> WorldSummary:
        try:
            with connection(path) as database:
                values = dict(
                    database.execute(
                        "SELECT key,value FROM meta WHERE key IN ("
                        "'world_title','owner_sub','manuscript_import_request_id',"
                        "'manuscript_import_fingerprint','manuscript_import_created_at',"
                        "'deleted_at')"
                    ).fetchall()
                )
        except sqlite3.Error as error:
            raise ManuscriptPublicationFailed(
                "The existing imported project cannot be opened."
            ) from error
        if (
            values.get("owner_sub") != owner_sub
            or values.get("manuscript_import_request_id") != request_id
            or values.get("manuscript_import_fingerprint") != fingerprint
        ):
            raise ConflictingManuscriptRequest(
                "This request id was already used for different import data."
            )
        if values.get("deleted_at"):
            # The author has put the world in the trash since: answering with it would hand
            # back a world that cannot be opened. The client takes a new request id (T-431).
            raise WorldRequestClaimed("The world of this request is in the trash.")
        updated = (
            values.get("manuscript_import_created_at")
            or datetime.fromtimestamp(path.stat().st_mtime, UTC).isoformat()
        )
        return WorldSummary(path.stem, values.get("world_title", ""), "", updated)


def _write_checked(staged: Path, state: dict[str, Any], metadata: dict[str, str]) -> None:
    """Write the new world beside the others and read it back: it is published only when it is
    sound and holds what the author reviewed."""
    schema.initialize(staged)
    manuscript.save(state, db_path=staged)
    with connection(staged) as database:
        database.executemany("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)", metadata.items())
        database.execute("DELETE FROM meta WHERE key='backup_endpoint'")
        database.execute("DELETE FROM meta WHERE key='deleted_at'")
        database.execute("DELETE FROM meta WHERE key='purge_started'")
        integrity = database.execute("PRAGMA quick_check").fetchall()
        if [row[0] for row in integrity] != ["ok"]:
            raise RuntimeError("Staged manuscript database failed integrity validation.")
        if database.execute("PRAGMA foreign_key_check").fetchall():
            raise RuntimeError("Staged manuscript database failed foreign-key validation.")
    with connection(staged) as database:
        database.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    loaded = manuscript.load(staged)
    encode_document_v1("manuscript", loaded)
    encode_document_v1("figures", story_world.load(staged))
    encode_document_v1("storyboards", storyboards.load(staged))
    if (
        loaded.get("importSource") != state["importSource"]
        or _contents(loaded.get("chapters", [])) != _contents(state["chapters"])
        or ("structure" in state and loaded.get("structure") != state["structure"])
    ):
        raise RuntimeError("Staged manuscript did not round trip.")


def _contents(chapters: list[dict]) -> list[tuple]:
    return [
        (chapter.get("title", ""), chapter.get("body", ""), chapter.get("marks", []))
        for chapter in chapters
    ]


def _normalize_request_id(request_id: Any) -> str:
    """The one spelling of a request id, which is a UUID: ValueError when it is none."""
    try:
        return str(uuid.UUID(request_id))
    except (AttributeError, TypeError, ValueError) as error:
        raise ValueError("The request id must be a UUID string.") from error


def _reviewed_request(content: bytes, source_sha256: Any, request_id: Any) -> tuple[str, str]:
    """The digest of the source, which is the one the preview showed, and the request's id."""
    digest = hashlib.sha256(content).hexdigest()
    if not isinstance(source_sha256, str) or source_sha256 != digest:
        raise ManuscriptPreviewMismatch("The source digest differs from the reviewed preview.")
    try:
        return digest, _normalize_request_id(request_id)
    except ValueError as error:
        raise InvalidManuscriptSelection("The request id must be a UUID string.") from error


def _world_id_of_request(owner_sub: str, normalized_request_id: str) -> str:
    """The id of the world a request makes. exists and publish both ask here, so they cannot
    drift apart (T-431)."""
    return hashlib.sha256(f"{owner_sub}\0{normalized_request_id}".encode()).hexdigest()[:32]


def _reviewed(
    protocol_version: int,
    file_name: str,
    content: bytes,
    selection: Any,
    *,
    require_selection: bool = False,
) -> tuple[dict, list[dict]]:
    """What the author sees of the file, and the chapters behind it as they are stored."""
    digest = hashlib.sha256(content).hexdigest()
    if protocol_version == 1:
        parsed = parse_docx(file_name, content)
        title, chosen = _selection(parsed, selection, require_selection=require_selection)
        own: dict = {"format": "docx"}
    else:
        parsed = _parse_v2(file_name, content)
        title, chosen = _selection_v2(parsed, selection, require_selection=require_selection)
        _build_structure(chosen, [f"preview-{index}" for index in range(len(chosen))])
        own = _units_preview(parsed)
    headings = [chapter["title"] for chapter in chosen if chapter["_representedHeading"]]
    preview = {
        **own,
        "fileName": file_name,
        "sourceSha256": digest,
        "title": title,
        "chapters": [
            {key: value for key, value in chapter.items() if not key.startswith("_")}
            for chapter in chosen
        ],
        "counts": {
            "sourceWords": parsed.source_words,
            "sourceParagraphs": parsed.source_paragraphs,
            "importedWords": sum(
                word_count(text) for text in [*(chapter["body"] for chapter in chosen), *headings]
            ),
            "importedParagraphs": sum(chapter["_paragraphs"] for chapter in chosen) + len(headings),
        },
        "warnings": list(parsed.warnings),
    }
    return preview, chosen


def _title_and_groups(value: Any) -> tuple[str, list]:
    """The project's title and the chapters the author chose, not looked into yet."""
    if not isinstance(value, dict) or set(value) != {"title", "chapters"}:
        raise InvalidManuscriptSelection("The import selection fields are invalid.")
    title = value["title"]
    groups = value["chapters"]
    if not _valid_title(title, 100):
        raise InvalidManuscriptSelection("The project title is invalid.")
    if not isinstance(groups, list) or not groups:
        raise InvalidManuscriptSelection("At least one chapter is required.")
    return trimmed_name(title), groups


def _valid_title(value: Any, longest: int) -> bool:
    return isinstance(value, str) and 0 < len(trimmed_name(value)) <= longest


def _next_indexes(indexes: Any, expected: int, total: int) -> bool:
    """Whether a chapter goes on in the source where the one before it ended."""
    return (
        isinstance(indexes, list)
        and bool(indexes)
        and all(type(index) is int for index in indexes)
        and indexes == list(range(expected, expected + len(indexes)))
        and expected + len(indexes) <= total
    )


def _selection(parsed: ParsedManuscript, value: Any, *, require_selection: bool = False):
    if value is None and not require_selection:
        return parsed.title, [
            _merge_group(parsed, [chapter.source_index], chapter.title)
            for chapter in parsed.chapters
        ]
    title, groups = _title_and_groups(value)
    expected = 0
    result = []
    for group in groups:
        if not isinstance(group, dict) or set(group) != {"sourceIndexes", "title"}:
            raise InvalidManuscriptSelection("A selected chapter is invalid.")
        indexes = group["sourceIndexes"]
        chapter_title = group["title"]
        if not _next_indexes(indexes, expected, len(parsed.chapters)) or not _valid_title(
            chapter_title, 1000
        ):
            raise InvalidManuscriptSelection(
                "Chapter source indexes must be contiguous and ordered."
            )
        expected += len(indexes)
        result.append(_merge_group(parsed, indexes, trimmed_name(chapter_title)))
    if expected != len(parsed.chapters):
        raise InvalidManuscriptSelection("Chapter source indexes must partition the preview.")
    return title, result


def _merge_group(parsed: ParsedManuscript, indexes: list[int], title: str) -> dict:
    pieces: list[tuple[str, Any]] = []
    paragraph_count = 0
    for position, index in enumerate(indexes):
        source = parsed.chapters[index]
        if position and source.heading:
            pieces.append((source.heading, ()))
            paragraph_count += 1
        if source.body_paragraphs:
            pieces.append((source.body, source.marks))
            paragraph_count += source.body_paragraphs
    body, marks = _joined(pieces)
    return {
        "sourceIndexes": list(indexes),
        "title": title,
        "body": body,
        "marks": marks,
        "_paragraphs": paragraph_count,
        "_representedHeading": bool(parsed.chapters[indexes[0]].heading),
    }


def _joined(pieces: list[tuple[str, Any]]) -> tuple[str, list[dict]]:
    """The pieces as one text with a blank line between them, and their marks moved along."""
    marks: list[dict] = []
    offset = 0
    for text, own in pieces:
        marks.extend(
            {"from": mark["from"] + offset, "to": mark["to"] + offset, "kind": mark["kind"]}
            for mark in own
        )
        offset += utf16_length(text) + 2
    return "\n\n".join(text for text, _ in pieces), _canonical_marks(marks)


def _parse_v2(file_name: str, content: bytes) -> ParsedUnitManuscript:
    if len(content) > MAX_IMPORT_BYTES:
        raise ManuscriptLimitExceeded("The decoded manuscript exceeds 8 MiB.")
    suffix = Path(file_name).suffix.casefold()
    if suffix == ".docx":
        return parse_docx_units(file_name, content)
    if suffix in {".md", ".markdown"}:
        return parse_markdown_units(file_name, content)
    if suffix == ".txt":
        return parse_text_units(file_name, content)
    raise InvalidManuscriptFile("The manuscript format is not supported.")


def _selection_v2(parsed: ParsedUnitManuscript, value: Any, *, require_selection: bool = False):
    if value is None and not require_selection:
        groups = []
        start = 0
        for index, unit in enumerate(parsed.units):
            if unit.is_heading and index > start:
                groups.append(
                    _merge_units(
                        parsed,
                        list(range(start, index)),
                        _default_unit_title(parsed, start, len(groups)),
                        [],
                    )
                )
                start = index
        groups.append(
            _merge_units(
                parsed,
                list(range(start, len(parsed.units))),
                _default_unit_title(parsed, start, len(groups)),
                [],
            )
        )
        return parsed.title, groups
    title, groups = _title_and_groups(value)
    expected = 0
    result = []
    for group in groups:
        if not isinstance(group, dict) or set(group) != {
            "sourceIndexes",
            "title",
            "folderPath",
        }:
            raise InvalidManuscriptSelection("A selected chapter is invalid.")
        indexes = group["sourceIndexes"]
        chapter_title = group["title"]
        folder_path = group["folderPath"]
        if (
            not _next_indexes(indexes, expected, len(parsed.units))
            or not _valid_title(chapter_title, 1000)
            or not _valid_folder_path(folder_path)
        ):
            raise InvalidManuscriptSelection(
                "Chapter source indexes, title, or folder path are invalid."
            )
        expected += len(indexes)
        result.append(
            _merge_units(
                parsed,
                indexes,
                trimmed_name(chapter_title),
                [trimmed_name(component) for component in folder_path],
            )
        )
    if expected != len(parsed.units):
        raise InvalidManuscriptSelection("Chapter source indexes must partition the preview.")
    _validate_folder_sequence(result)
    return title, result


def _default_unit_title(parsed: ParsedUnitManuscript, start: int, chapter_index: int) -> str:
    unit = parsed.units[start]
    if unit.is_heading and trimmed_name(unit.text):
        if len(trimmed_name(unit.text)) > 1000:
            raise InvalidManuscriptSelection("A source heading exceeds the title limit.")
        return trimmed_name(unit.text)
    return parsed.title if chapter_index == 0 else f"Kapitel {chapter_index + 1}"


def _merge_units(parsed, indexes, title, folder_path):
    first = parsed.units[indexes[0]]
    represented_heading = first.is_heading and bool(trimmed_name(first.text))
    body_units = [parsed.units[index] for index in indexes[1 if represented_heading else 0 :]]
    body, marks = _joined([(unit.text, unit.marks) for unit in body_units])
    return {
        "sourceIndexes": list(indexes),
        "title": title,
        "folderPath": list(folder_path),
        "body": body,
        "marks": marks,
        "_paragraphs": len(body_units),
        "_representedHeading": represented_heading,
    }


def _units_preview(parsed: ParsedUnitManuscript) -> dict:
    """What the preview says on top since the author can cut the file at every unit."""
    return {
        "format": parsed.format,
        "units": [
            {
                "index": unit.index,
                "text": unit.text,
                "marks": list(unit.marks),
                "isHeading": unit.is_heading,
            }
            for unit in parsed.units
        ],
        **({"trackedChanges": parsed.tracked_changes} if parsed.tracked_changes else {}),
    }


def _valid_folder_path(value):
    return (
        isinstance(value, list)
        and len(value) <= 8
        and all(_valid_title(component, 1000) for component in value)
    )


def _validate_folder_sequence(chapters):
    previous: tuple[str, ...] = ()
    closed: set[tuple[str, ...]] = set()
    for chapter in chapters:
        current = tuple(chapter["folderPath"])
        common = 0
        while common < min(len(previous), len(current)) and previous[common] == current[common]:
            common += 1
        for depth in range(common + 1, len(previous) + 1):
            closed.add(previous[:depth])
        if any(current[:depth] in closed for depth in range(1, len(current) + 1)):
            raise InvalidManuscriptSelection("A folder path cannot be re-entered after leaving it.")
        previous = current


def _build_structure(chapters, chapter_ids):
    _validate_folder_sequence(chapters)
    folders = []
    items = []
    folder_ids: dict[tuple[str, ...], str] = {}
    positions: dict[str | None, int] = {}

    def next_position(parent):
        value = positions.get(parent, 0)
        positions[parent] = value + 1
        return value

    for chapter, chapter_id in zip(chapters, chapter_ids, strict=True):
        parent = None
        prefix: tuple[str, ...] = ()
        for component in chapter["folderPath"]:
            prefix += (component,)
            folder_id = folder_ids.get(prefix)
            if folder_id is None:
                folder_id = uuid.uuid4().hex
                folder_ids[prefix] = folder_id
                folders.append({"id": folder_id, "title": component})
                item = {
                    "id": f"folder:{folder_id}",
                    "kind": "folder",
                    "folderId": folder_id,
                    "position": next_position(parent),
                }
                if parent is not None:
                    item["parentFolderId"] = parent
                items.append(item)
            parent = folder_id
        item = {
            "id": f"chapter:{chapter_id}",
            "kind": "chapter",
            "chapterId": chapter_id,
            "position": next_position(parent),
        }
        if parent is not None:
            item["parentFolderId"] = parent
        items.append(item)
    structure = {"folders": folders, "items": items}
    validate_tree(chapter_ids, structure)
    if flatten_tree(chapter_ids, structure) != list(chapter_ids):
        raise InvalidManuscriptSelection("Folder paths do not preserve chapter order.")
    return structure


def _acknowledgments(value: Any, warnings) -> list[str]:
    """The acknowledged codes, sorted: exactly those of the warnings the preview showed."""
    if (
        not isinstance(value, list)
        or any(not isinstance(code, str) or code not in WARNING_CODES for code in value)
        or len(value) != len(set(value))
    ):
        raise ManuscriptWarningsUnacknowledged("Warning acknowledgments are invalid.")
    warning_codes = {warning["code"] for warning in warnings}
    missing = sorted(warning_codes - set(value))
    unexpected = sorted(set(value) - warning_codes)
    if missing or unexpected:
        raise ManuscriptWarningsUnacknowledged(
            "Warning acknowledgments do not match the preview.",
            params={"warnings": missing, "unexpected": unexpected},
        )
    return sorted(value)


def _canonical_marks(marks: list[dict]) -> list[dict]:
    ordered = sorted(marks, key=lambda mark: (mark["from"], mark["to"], mark["kind"]))
    result = []
    for mark in ordered:
        if result and result[-1]["kind"] == mark["kind"] and mark["from"] <= result[-1]["to"]:
            result[-1]["to"] = max(result[-1]["to"], mark["to"])
        else:
            result.append(dict(mark))
    return result


def _fingerprint(value: dict) -> str:
    canonical = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


__all__ = ["SQLiteManuscriptImportRepository"]
