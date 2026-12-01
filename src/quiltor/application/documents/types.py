"""Values crossing the document application boundary."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any


@dataclass(frozen=True)
class DocumentLocation:
    database: Path
    backups: Path
    manuscript_mirrors: Path
    story_world_mirrors: Path


@dataclass(frozen=True)
class VersionedDocument:
    state: dict[str, Any]
    revision: int


@dataclass(frozen=True)
class DocumentSaveResult:
    revision: int
    warnings: tuple[str, ...] = ()
    # "ok" or "damaged" when this save made a backup and its copy was checked (T-439).
    health: str | None = None


__all__ = ["DocumentLocation", "DocumentSaveResult", "VersionedDocument"]
