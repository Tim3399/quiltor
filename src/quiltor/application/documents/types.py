"""Values crossing the document application boundary."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Literal, TypedDict

from quiltor.domain.json_values import JsonObject


@dataclass(frozen=True)
class DocumentLocation:
    database: Path
    backups: Path
    manuscript_mirrors: Path
    story_world_mirrors: Path


@dataclass(frozen=True)
class VersionedDocument:
    state: JsonObject
    revision: int


@dataclass(frozen=True)
class DocumentWriter:
    """The page that sends a save, and the marks of earlier pages whose draft it carries."""

    writer: str
    seq: int
    continues: tuple[tuple[str, int], ...] = ()


SaveOutcome = Literal["stored", "continued", "repeated"]


@dataclass(frozen=True)
class StoredDocument:
    revision: int
    # "continued": stored on top of the writer's own save whose answer was lost.
    # "repeated": the same request again, nothing was written.
    outcome: SaveOutcome = "stored"


@dataclass(frozen=True)
class DocumentSaveResult:
    revision: int
    warnings: tuple[str, ...] = ()
    # "ok" or "damaged" when this save made a backup and its copy was checked (T-439).
    health: str | None = None
    outcome: SaveOutcome = "stored"


class AssistantInteraction(TypedDict):
    """One question to the assistant and what came of it, as the audit lists it."""

    id: str
    createdAt: str
    question: str
    response: JsonObject | None
    status: Literal["completed", "failed"]
    error: str
    engine: str
    # The provider of an own key (T-264), empty for every other engine.
    provider: str


__all__ = [
    "AssistantInteraction",
    "DocumentLocation",
    "DocumentSaveResult",
    "DocumentWriter",
    "SaveOutcome",
    "StoredDocument",
    "VersionedDocument",
]
