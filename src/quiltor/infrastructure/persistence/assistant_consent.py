"""Who agreed to which notice about the outside AI provider, and when (T-713).

One row per account, in a file of the data folder of its own. No text of the author's is
kept. A withdrawal marks the row and does not remove it, so that it stays known what was
agreed to.
"""

from __future__ import annotations

import sqlite3
from collections.abc import Iterator
from contextlib import closing, contextmanager
from pathlib import Path

from quiltor.modules.assistant.consent import ConsentRecord


class SQLiteConsentStore:
    def __init__(self, path: Path) -> None:
        self.path = path

    @contextmanager
    def _open(self) -> Iterator[sqlite3.Connection]:
        with closing(sqlite3.connect(self.path, timeout=10)) as connection, connection:
            connection.execute(
                "CREATE TABLE IF NOT EXISTS consent ("
                "owner_sub TEXT PRIMARY KEY, notice_version INTEGER NOT NULL, "
                "agreed_at TEXT NOT NULL, withdrawn_at TEXT)"
            )
            yield connection

    def read(self, owner_sub: str) -> ConsentRecord | None:
        with self._open() as connection:
            row = connection.execute(
                "SELECT notice_version, agreed_at, withdrawn_at FROM consent WHERE owner_sub = ?",
                (owner_sub,),
            ).fetchone()
        return None if row is None else ConsentRecord(*row)

    def agree(self, owner_sub: str, notice_version: int, at: str) -> None:
        with self._open() as connection:
            connection.execute(
                "INSERT OR REPLACE INTO consent VALUES (?, ?, ?, NULL)",
                (owner_sub, notice_version, at),
            )

    def withdraw(self, owner_sub: str, at: str) -> None:
        with self._open() as connection:
            connection.execute(
                "UPDATE consent SET withdrawn_at = ? WHERE owner_sub = ? AND withdrawn_at IS NULL",
                (at, owner_sub),
            )
