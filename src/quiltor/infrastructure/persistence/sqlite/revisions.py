"""Optimistic document revisions and restore invalidation."""

from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal

from quiltor.domain.manuscript import StoryTimeAnchorIssue, story_time_anchor_issue
from quiltor.infrastructure.persistence.sqlite import (
    config,
    manuscript,
    place_map_images,
    story_world,
    storyboards,
)
from quiltor.infrastructure.persistence.sqlite.connection import connect, connection
from quiltor.infrastructure.persistence.sqlite.map_image_references import document_ids


class ConflictError(RuntimeError):
    def __init__(self, expected: int, actual: int) -> None:
        self.expected = expected
        self.actual = actual
        super().__init__(f"The document revision has changed ({expected} → {actual}).")


class StoryTimeConflictError(RuntimeError):
    def __init__(self, document: str, issue: StoryTimeAnchorIssue) -> None:
        self.document = document
        self.issue = issue
        super().__init__(f"The {document} document conflicts with the story timeline.")


DOCUMENT_KINDS = ("manuscript", "figures", "storyboards")


@dataclass(frozen=True)
class Writer:
    """Who sends a save: the page's own mark, and the marks a kept draft carries (T-428)."""

    writer: str
    seq: int
    continues: tuple[tuple[str, int], ...] = ()


@dataclass(frozen=True)
class Saved:
    revision: int
    # "stored": on the expected revision. "continued": the writer's own last save was the
    # current one, only its answer was lost. "repeated": the very same request, not written.
    outcome: Literal["stored", "continued", "repeated"]


def _receipt_key(kind: str) -> str:
    return f"{kind}_last_save"


def _receipt(kind: str, database: sqlite3.Connection) -> dict[str, Any] | None:
    """The receipt of the last save that named its writer; None when absent or unreadable."""

    row = database.execute("SELECT value FROM meta WHERE key=?", (_receipt_key(kind),)).fetchone()
    try:
        value = json.loads(row[0]) if row else None
    except (TypeError, ValueError):
        return None
    if (
        not isinstance(value, dict)
        or type(value.get("writer")) is not str
        or any(type(value.get(field)) is not int for field in ("seq", "base", "revision"))
    ):
        return None
    return value


def _own_save(
    receipt: dict[str, Any] | None, writer: Writer | None, expected: int, current: int
) -> Literal["continued", "repeated"] | None:
    """Whether the current revision is the writer's own last save (plan T-428, 3 and 5).

    The writer's own mark decides first: a repeated takeover must be recognised as repeated
    whatever its list of continued marks says.
    """

    if (
        receipt is None
        or writer is None
        or receipt["revision"] != current
        or receipt["base"] != expected
    ):
        return None
    if writer.writer == receipt["writer"]:
        if writer.seq == receipt["seq"]:
            return "repeated"
        # A smaller one arrived late: the text it carries is older than the stored one.
        return "continued" if writer.seq > receipt["seq"] else None
    if any(name == receipt["writer"] and seq >= receipt["seq"] for name, seq in writer.continues):
        return "continued"
    return None


def revision(
    kind: str,
    conn: sqlite3.Connection | None = None,
    db_path: Path | None = None,
) -> int:
    own = conn is None
    database = conn or connect(db_path)
    try:
        row = database.execute(
            "SELECT value FROM meta WHERE key=?", (f"{kind}_revision",)
        ).fetchone()
        return int(row[0]) if row else 0
    finally:
        if own:
            database.close()


def save_with_revision(
    kind: str,
    state: dict[str, Any],
    expected: int | None,
    db_path: Path | None = None,
    *,
    promote: bool = True,
) -> int:
    """`save_document` without a writer; returns the new revision."""

    return save_document(kind, state, expected, db_path, promote=promote).revision


def save_document(
    kind: str,
    state: dict[str, Any],
    expected: int | None,
    db_path: Path | None = None,
    *,
    promote: bool = True,
    writer: Writer | None = None,
) -> Saved:
    """Save one document and advance its revision, in one transaction.

    A save that names its `writer` leaves a receipt, and the writer may go on from its own
    last save when that save's answer never arrived. `base` stays the revision the first
    unanswered save expected, so any number of lost answers needs one receipt.

    With `promote` (every write a route makes) a preview of the example world becomes a real
    world in the same transaction: a write that fails or conflicts leaves it a preview. Only
    the server filling a fresh preview passes False.
    """
    with connection(db_path, must_exist=True) as database:
        database.execute("BEGIN IMMEDIATE")
        current = revision(kind, database)
        outcome: Literal["stored", "continued", "repeated"] = "stored"
        base = expected
        if expected is not None and expected != current:
            own = _own_save(_receipt(kind, database), writer, expected, current)
            if own is None:
                raise ConflictError(expected, current)
            if own == "repeated":
                return Saved(current, own)
            outcome = own
        if kind in {"manuscript", "figures"}:
            counterpart = (
                story_world.load(conn=database)
                if kind == "manuscript"
                else manuscript.load(conn=database)
            )
            issue = story_time_anchor_issue(
                state if kind == "manuscript" else counterpart,
                counterpart if kind == "manuscript" else state,
            )
            if issue is not None:
                raise StoryTimeConflictError(kind, issue)
        images_before = document_ids(database)
        if kind == "manuscript":
            manuscript.save(state, database)
        elif kind == "figures":
            story_world.save(state, database)
        elif kind == "storyboards":
            storyboards.save(state, database)
        else:
            raise ValueError("Unknown document type")
        dropped = images_before - document_ids(database) if images_before else set()
        if dropped:
            # Never removed in a save; their grace period starts here (D-781).
            place_map_images.note_dropped(database, dropped)
        updated = current + 1
        database.execute(
            "INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)",
            (f"{kind}_revision", str(updated)),
        )
        if writer is None or base is None:
            database.execute("DELETE FROM meta WHERE key=?", (_receipt_key(kind),))
        else:
            receipt = {
                "writer": writer.writer,
                "seq": writer.seq,
                "base": base,
                "revision": updated,
            }
            database.execute(
                "INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)",
                (_receipt_key(kind), json.dumps(receipt)),
            )
        if promote:
            database.execute("DELETE FROM meta WHERE key=?", (config.PREVIEW_KEY,))
        return Saved(updated, outcome)


def advance_restore_revisions(
    previous_revisions: dict[str, int],
    *,
    db_path: Path | None = None,
    older_state: bool = True,
) -> dict[str, int]:
    """Invalidate every ETag that could have existed before or in a backup.

    An older state that comes back starts the 30 days of its unused map images anew. The newer
    state of another device (`older_state=False`) keeps the times it carries (D-803).
    """

    updated: dict[str, int] = {}
    with connection(db_path) as destination:
        if older_state:
            destination.execute(
                "INSERT OR REPLACE INTO meta(key,value) VALUES('last_restore_at',?)",
                (datetime.now(UTC).isoformat(),),
            )
        for kind in DOCUMENT_KINDS:
            # A receipt in the restored file belongs to a save before the restore.
            destination.execute("DELETE FROM meta WHERE key=?", (_receipt_key(kind),))
            before = previous_revisions.get(kind, 0)
            if type(before) is not int or before < 0:
                raise ValueError("Invalid restore revision checkpoint.")
            value = max(before, revision(kind, destination)) + 1
            destination.execute(
                "INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)",
                (f"{kind}_revision", str(value)),
            )
            updated[kind] = value
    return updated


__all__ = [
    "ConflictError",
    "Saved",
    "StoryTimeConflictError",
    "Writer",
    "advance_restore_revisions",
    "revision",
    "save_document",
    "save_with_revision",
]
