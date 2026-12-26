"""Values required by the read-only version-history boundary."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Protocol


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


__all__ = ["DiffFile", "DiffInputs", "HistoryContext"]
