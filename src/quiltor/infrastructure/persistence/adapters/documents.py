"""SQLite adapter for revisioned manuscript and story-world documents."""

from __future__ import annotations

import hashlib
import sqlite3
from pathlib import Path
from typing import Any

from quiltor.application.documents import (
    DocumentKind,
    DocumentWriter,
    InvalidChapterStoryTime,
    RevisionConflict,
    StoredDocument,
)
from quiltor.application.errors import WorldDamaged
from quiltor.infrastructure.persistence.sqlite import (
    assistant_history,
    manuscript,
    place_map_images,
    revisions,
    schema,
    story_world,
    storyboards,
)
from quiltor.infrastructure.persistence.sqlite.connection import connection
from quiltor.infrastructure.persistence.sqlite.health import is_damage


class SQLiteDocumentRepository:
    def exists(self, database: Path) -> bool:
        return database.is_file()

    def migrate(self, database: Path) -> None:
        schema.initialize(database)

    def revision_checkpoint(self, database: Path) -> dict[str, int]:
        if not database.is_file():
            return {"manuscript": 0, "figures": 0, "storyboards": 0}
        try:
            return {
                "manuscript": revisions.revision("manuscript", db_path=database),
                "figures": revisions.revision("figures", db_path=database),
                "storyboards": revisions.revision("storyboards", db_path=database),
            }
        except sqlite3.Error as error:
            # A restore reads these first: damage is damage here too, not a failed server (T-439).
            if is_damage(error):
                raise WorldDamaged from error
            raise

    def load(self, kind: DocumentKind, database: Path) -> dict[str, Any]:
        # Never makes the file: a read that found a preview just before it was left would
        # otherwise leave an empty database behind, and the discarded world came back (T-501).
        if not database.is_file():
            raise FileNotFoundError("This world does not exist.")
        with connection(database, must_exist=True) as conn:
            if kind == "manuscript":
                return manuscript.load(conn=conn)
            if kind == "figures":
                return story_world.load(conn=conn)
            return storyboards.load(conn=conn)

    def revision(self, kind: DocumentKind, database: Path) -> int:
        return revisions.revision(kind, db_path=database)

    def image_digests(self, database: Path) -> list[str]:
        digests: list[str] = []
        for image in place_map_images.catalog(database):
            content = place_map_images.content(image.id, database)
            if content is None or hashlib.sha256(content.data).hexdigest() != image.id:
                raise ValueError("Stored map image failed content verification.")
            digests.append(image.id)
        return sorted(digests)

    def save(
        self,
        kind: DocumentKind,
        state: dict[str, Any],
        expected_revision: int | None,
        database: Path,
        *,
        promote: bool = True,
        writer: DocumentWriter | None = None,
    ) -> StoredDocument:
        try:
            saved = revisions.save_document(
                kind,
                state,
                expected_revision,
                db_path=database,
                promote=promote,
                writer=None
                if writer is None
                else revisions.Writer(writer.writer, writer.seq, writer.continues),
            )
            return StoredDocument(saved.revision, saved.outcome)
        except revisions.ConflictError as exc:
            raise RevisionConflict(kind, exc.expected, exc.actual, str(exc)) from exc
        except revisions.StoryTimeConflictError as exc:
            params = {"document": exc.document, "reason": exc.issue.reason}
            if exc.issue.chapter_id:
                params["chapterId"] = exc.issue.chapter_id
            if exc.issue.moment_id:
                params["momentId"] = exc.issue.moment_id
            raise InvalidChapterStoryTime(
                "invalid chapter story-time reference", params=params
            ) from exc

    def log_assistant_interaction(
        self,
        question: str,
        response: dict[str, Any] | None,
        error: str,
        database: Path | None,
        engine: str = "server",
    ) -> str:
        return assistant_history.log_interaction(
            question, response, error=error, db_path=database, engine=engine
        )

    def list_assistant_interactions(self, database: Path, limit: int = 50) -> list[dict[str, Any]]:
        return assistant_history.list_interactions(limit=limit, db_path=database)


__all__ = ["SQLiteDocumentRepository"]
