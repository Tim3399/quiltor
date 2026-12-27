"""Values required by the read-only version-history boundary."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol


class HistoryContext(Protocol):
    """Structural world context accepted by history adapters.

    The backup and history slices may share one runtime value without either
    application slice importing the other's port or concrete data class.
    """

    # Read-only, so the frozen WorldBackupContext dataclass satisfies it.
    @property
    def root(self) -> Path: ...

    @property
    def database(self) -> Path: ...

    @property
    def manuscripts(self) -> Path: ...

    @property
    def profiles(self) -> Path: ...

    @property
    def title(self) -> str: ...


@dataclass(frozen=True)
class DiffFile:
    """One file whose two sides differ: each a blob by its digest, or the bytes of the world as it
    stands. None on a side that does not have the file."""

    path: str
    old: str | None
    new: str | None = None
    payload: bytes | None = None


@dataclass(frozen=True)
class DiffInputs:
    """What a comparison has to render, read while no save could change it (T-549)."""

    files: tuple[DiffFile, ...]


@dataclass(frozen=True)
class ChapterComparisonInputs:
    """The version to show and the one it came from, as the index names them."""

    entry: dict[str, Any]
    parent: dict[str, Any] | None
    #: False for the first version. A named parent this machine lacks is True with no `parent`.
    has_parent: bool


@dataclass(frozen=True)
class ChapterTimelineInputs:
    """One page of the index, with what rendering it looks up."""

    page: tuple[dict[str, Any], ...]
    by_id: dict[str, dict[str, Any]]
    #: Kind and later name by version; without an entry the stored name says both.
    labels: Mapping[str, tuple[str, str]]
    next: str | None


@dataclass(frozen=True)
class ChapterTextInputs:
    """The blob of the chapter's file in the version, None if the version has none."""

    digest: str | None


__all__ = [
    "ChapterComparisonInputs",
    "ChapterTextInputs",
    "ChapterTimelineInputs",
    "DiffFile",
    "DiffInputs",
    "HistoryContext",
]
