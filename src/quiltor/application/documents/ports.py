"""Ports required by document use cases."""

from __future__ import annotations

from pathlib import Path
from typing import Any, Literal, Protocol

from quiltor.application.documents.types import AssistantInteraction, DocumentWriter, StoredDocument
from quiltor.application.errors import ApplicationConflict
from quiltor.domain.json_values import JsonObject

DocumentKind = Literal["manuscript", "figures", "storyboards"]


class RevisionConflict(ApplicationConflict):
    """A write was based on an older revision of the document."""

    code = "document.revision_conflict"

    def __init__(
        self,
        document: DocumentKind,
        expected: int,
        actual: int,
        message: str = "",
    ) -> None:
        super().__init__(
            message or f"Document changed between revisions {expected} and {actual}.",
            params={
                "document": document,
                "expected": expected,
                "actual": actual,
            },
        )


class DocumentRepository(Protocol):
    def load(self, kind: DocumentKind, database: Path) -> JsonObject: ...

    def migrate(self, database: Path) -> None:
        """Bring a staged world database to the current schema before it is read."""
        ...

    def exists(self, database: Path) -> bool: ...

    def revision_checkpoint(self, database: Path) -> dict[str, int]: ...

    def revision(self, kind: DocumentKind, database: Path) -> int: ...

    def image_digests(self, database: Path) -> list[str]: ...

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
        """`promote=False` keeps a preview of the example world a preview (T-214-5a)."""
        ...

    def log_assistant_interaction(
        self,
        question: str,
        response: dict[str, Any] | None,
        error: str,
        database: Path | None,
        engine: str = "server",
        provider: str = "",
    ) -> str: ...

    def list_assistant_interactions(
        self, database: Path, limit: int = 50
    ) -> list[AssistantInteraction]: ...


__all__ = ["DocumentKind", "DocumentRepository", "RevisionConflict"]
