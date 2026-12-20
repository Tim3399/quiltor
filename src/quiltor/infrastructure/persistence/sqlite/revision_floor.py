"""Where a restore of a set-aside damaged world starts counting revisions (T-439-2, F-439-18).

The world's file is gone when the restore reads its revisions, so they would be 0. The way back
writes the floor beside the set-aside file first, and every reading of the revisions of a missing
world takes it from there. Kept apart so that the receipts can read it without the rest.
"""

from __future__ import annotations

import json
from pathlib import Path

#: The folder T-439-1 keeps evidence in (`restore.DAMAGED_DIR`); a test holds both equal.
DAMAGED_DIR = "damaged"
REVISIONS_NAME = "revisions.json"
KINDS = ("manuscript", "figures", "storyboards")


def floor_path(database: Path) -> Path:
    """`<data>/worlds/<id>.sqlite3` → `<data>/backups/<id>/damaged/revisions.json`."""
    return database.parent.parent / "backups" / database.stem / DAMAGED_DIR / REVISIONS_NAME


def read_revision_floor(database: Path) -> dict[str, int] | None:
    """The floor for a missing world file; None when the file is there or none was written.
    An unreadable floor is a ValueError, never a zero."""

    if database.exists():
        return None
    try:
        raw = floor_path(database).read_text(encoding="utf-8")
    except FileNotFoundError:
        return None
    except OSError as error:
        raise ValueError("Unreadable revision floor.") from error
    value = json.loads(raw)
    if not isinstance(value, dict) or set(value) != set(KINDS):
        raise ValueError("Invalid revision floor.")
    if not all(type(number) is int and number >= 0 for number in value.values()):
        raise ValueError("Invalid revision floor.")
    return {kind: value[kind] for kind in KINDS}


__all__ = ["DAMAGED_DIR", "KINDS", "REVISIONS_NAME", "floor_path", "read_revision_floor"]
