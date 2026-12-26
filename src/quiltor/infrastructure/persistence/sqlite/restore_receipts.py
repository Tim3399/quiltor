"""What a world remembers of the restores that were asked for with a key (T-446).

A browser repeats a POST whose connection died, and a repeated restore would replace what another
tab saved in between. The receipt is written into the staged database, so it is the world's from
the very commit that puts the restored state in place. Receipts belong to the world that is
written over, never to the backup: a backup's own ones are dropped.
"""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path
from typing import Any

from quiltor.application.backups.errors import ConflictingRestoreRequest, RestoreAlreadyDone
from quiltor.application.backups.types import RestoreLookup, RestoreReceipt, RestoreRequest
from quiltor.application.errors import WorldDamaged
from quiltor.infrastructure.persistence.sqlite import config, revisions
from quiltor.infrastructure.persistence.sqlite.connection import connection
from quiltor.infrastructure.persistence.sqlite.health import is_damage
from quiltor.infrastructure.persistence.sqlite.revision_floor import read_revision_floor

RECEIPTS_KEY = "restore_receipts"
MAX_RECEIPTS = 8


def _valid(entry: Any) -> bool:
    return (
        isinstance(entry, dict)
        and all(isinstance(entry.get(field), str) for field in ("key", "what"))
        and isinstance(entry.get("answer"), dict)
    )


def _unreadable(error: sqlite3.DatabaseError) -> bool:
    """Nothing to read here, now or later; a lock is not that, it may hide a receipt."""

    return is_damage(error) or "no such table" in str(error)


def _entries(database: sqlite3.Connection) -> list[dict[str, Any]]:
    """The receipts of an open world; what cannot be read counts as none."""

    try:
        row = database.execute("SELECT value FROM meta WHERE key=?", (RECEIPTS_KEY,)).fetchone()
    except sqlite3.DatabaseError as error:
        if _unreadable(error):
            return []
        raise
    try:
        value = json.loads(row[0]) if row else []
    except (TypeError, ValueError):
        return []
    if not isinstance(value, list):
        return []
    return [entry for entry in value if _valid(entry)]


def _receipt(database: sqlite3.Connection, key: str) -> RestoreReceipt | None:
    for entry in _entries(database):
        if entry["key"] == key:
            return RestoreReceipt(entry["what"], entry["answer"], entry.get("promote") is True)
    return None


def find_restore(database: Path, key: str, owner_sub: str | None = None) -> RestoreLookup:
    """The receipt of a restore and the revisions beside it, both of one moment.

    With `owner_sub` another account's world answers as if it remembered nothing.
    """

    if not database.is_file():
        # A damaged world set aside for its restore starts above every revision it had (T-439-2).
        try:
            floor = read_revision_floor(database)
        except ValueError as error:
            raise WorldDamaged from error
        return RestoreLookup(None, floor or dict.fromkeys(revisions.DOCUMENT_KINDS, 0))
    if database.stat().st_size == 0:
        return RestoreLookup(None, None)
    try:
        with connection(database, must_exist=True) as opened:
            opened.execute("BEGIN")
            if owner_sub is not None:
                row = opened.execute("SELECT value FROM meta WHERE key='owner_sub'").fetchone()
                if (row[0] if row and row[0] else config.LOCAL_OWNER) != owner_sub:
                    return RestoreLookup(None, None)
            receipt = _receipt(opened, key)
            try:
                current = {
                    kind: revisions.revision(kind, opened) for kind in revisions.DOCUMENT_KINDS
                }
            except ValueError:
                return RestoreLookup(receipt, None)
            return RestoreLookup(receipt, current)
    except sqlite3.DatabaseError as error:
        if _unreadable(error):
            return RestoreLookup(None, None)
        raise


def refuse_if_done(database: sqlite3.Connection, request: RestoreRequest | None) -> None:
    """Stop a restore that another process finished meanwhile."""

    receipt = _receipt(database, request.key) if request is not None else None
    if request is None or receipt is None:
        return
    if receipt.what != request.what:
        raise ConflictingRestoreRequest()
    raise RestoreAlreadyDone(receipt)


def _entries_of(target: Path) -> list[dict[str, Any]]:
    if not target.is_file() or target.stat().st_size == 0:
        return []
    try:
        with connection(target, must_exist=True) as opened:
            return _entries(opened)
    except sqlite3.DatabaseError as error:
        if _unreadable(error):
            return []
        raise


def carry_receipts(staged: Path, target: Path, request: RestoreRequest | None) -> None:
    """Give the staged database the target's receipts and, with a request, its own."""

    entries = _entries_of(target)
    if request is not None:
        entries = [entry for entry in entries if entry["key"] != request.key]
        entries.append(
            {
                "key": request.key,
                "what": request.what,
                "answer": dict(request.answer),
                **({"promote": True} if request.promote else {}),
            }
        )
    with connection(staged) as database:
        database.execute("DELETE FROM meta WHERE key=?", (RECEIPTS_KEY,))
        if entries:
            database.execute(
                "INSERT INTO meta(key,value) VALUES(?,?)",
                (RECEIPTS_KEY, json.dumps(entries[-MAX_RECEIPTS:], ensure_ascii=False)),
            )


__all__ = ["MAX_RECEIPTS", "RECEIPTS_KEY", "carry_receipts", "find_restore", "refuse_if_done"]
