"""Values crossing the world catalogue boundary."""

from __future__ import annotations

from dataclasses import dataclass
from typing import NotRequired, TypedDict

from quiltor.application.documents.types import DocumentLocation


class PublicWorld(TypedDict):
    """A world in the catalogue, as the wire carries it."""

    id: str
    title: str
    backupUrl: str
    updated: str
    deletedAt: NotRequired[str]
    origin: NotRequired[str]
    preview: NotRequired[bool]
    # In the trash and its permanent removal has begun and stopped: its text is whole, older
    # versions and backups may be missing (T-435).
    purgeStarted: NotRequired[bool]
    # Its file is no readable database: it cannot be opened, only restored or removed (T-439-2).
    damaged: NotRequired[bool]
    # Damaged, and there is a local backup or a version to restore it from.
    restorable: NotRequired[bool]
    # Another program holds its file right now: it may be opened, nothing else (T-522).
    held: NotRequired[bool]


@dataclass(frozen=True)
class WorldSummary:
    id: str
    title: str
    backup_url: str
    updated: str
    deleted_at: str = ""
    # "example" for a world that came from the example world, for good (T-214, D-127).
    origin: str = ""
    # Still an unchanged preview of the example world: hidden from the list until a change.
    preview: bool = False
    purge_started: bool = False
    damaged: bool = False
    restorable: bool = False
    held: bool = False

    def public(self) -> PublicWorld:
        result: PublicWorld = {
            "id": self.id,
            "title": self.title,
            "backupUrl": self.backup_url,
            "updated": self.updated,
        }
        if self.deleted_at:
            result["deletedAt"] = self.deleted_at
        if self.origin:
            result["origin"] = self.origin
        if self.preview:
            result["preview"] = True
        if self.purge_started:
            result["purgeStarted"] = True
        if self.damaged:
            result["damaged"] = True
            result["restorable"] = self.restorable
        if self.held:
            result["held"] = True
        return result


@dataclass(frozen=True)
class WorldRestore:
    """What restoring a world did: `changed` is false when it was not in the trash already.
    `purge_interrupted` is true for the one call that took a begun permanent removal back."""

    changed: bool
    purge_interrupted: bool = False

    def __bool__(self) -> bool:
        return self.changed


@dataclass(frozen=True)
class WorldPaths:
    documents: DocumentLocation


@dataclass(frozen=True)
class OpenedWorld:
    summary: WorldSummary
    paths: WorldPaths


__all__ = ["OpenedWorld", "PublicWorld", "WorldPaths", "WorldRestore", "WorldSummary"]
