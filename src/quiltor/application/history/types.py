"""Values required by the read-only version-history boundary."""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal, NotRequired, Protocol, TypedDict

from quiltor.application.backup_manifest import SaidKind, SnapshotKind, SnapshotManifest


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
    #: The versions it reads.
    versions: tuple[str, ...] = ()


@dataclass(frozen=True)
class ChapterComparisonInputs:
    """The version to show and the one it came from, as the index names them."""

    entry: SnapshotManifest
    parent: SnapshotManifest | None
    #: False for the first version. A named parent this machine lacks is True with no `parent`.
    has_parent: bool


@dataclass(frozen=True)
class ChapterTimelineInputs:
    """One page of the index, with what rendering it looks up."""

    page: tuple[SnapshotManifest, ...]
    by_id: dict[str, SnapshotManifest]
    labels: dict[str, SnapshotKind]
    next: str | None
    #: The parent of each version that was thinned out.
    pruned: dict[str, str] = field(default_factory=dict[str, str])


@dataclass(frozen=True)
class ChapterTextInputs:
    """The blob of the chapter's file in the version, None if the version has none."""

    digest: str | None
    #: The version it was read from, "" for none.
    version: str = ""


class ChangedTitles(TypedDict):
    chapters: list[str]
    profiles: list[str]


class VersionLine(TypedDict):
    """What every list of versions says about one."""

    hash: str
    shortHash: str
    date: str
    subject: str
    kind: SaidKind


class HistoryEntry(VersionLine):
    """A version as the history lists it (contracts/application-api/history)."""

    changes: NotRequired[ChangedTitles]


class HistoryDiff(TypedDict):
    ok: Literal[True]
    diff: str
    newFiles: list[str]
    mode: Literal["word", "line"]
    rough: bool


class ChapterText(TypedDict):
    ok: Literal[True]
    isNew: bool
    text: str


TextMark = TypedDict("TextMark", {"kind": Literal["bold", "italic"], "from": int, "to": int})


class ChapterRecord(TypedDict):
    """A chapter in one version; not `available` when the version cannot be read."""

    available: bool
    exists: bool
    text: str
    marks: list[TextMark]


class ChapterComparison(TypedDict):
    ok: Literal[True]
    selected: ChapterRecord
    previous: ChapterRecord


ChapterChange = Literal["created", "edited", "deleted", "unknown"]


class ChapterTimelineEntry(VersionLine):
    change: ChapterChange


class ChapterTimeline(TypedDict):
    """One page of a chapter's versions (contracts/application-api/history-chapter-timeline)."""

    ok: Literal[True]
    entries: list[ChapterTimelineEntry]
    skipped: int
    next: str | None


__all__ = [
    "ChangedTitles",
    "ChapterChange",
    "ChapterComparison",
    "ChapterComparisonInputs",
    "ChapterRecord",
    "ChapterText",
    "ChapterTextInputs",
    "ChapterTimeline",
    "ChapterTimelineEntry",
    "ChapterTimelineInputs",
    "DiffFile",
    "DiffInputs",
    "HistoryContext",
    "HistoryDiff",
    "HistoryEntry",
    "TextMark",
    "VersionLine",
]
