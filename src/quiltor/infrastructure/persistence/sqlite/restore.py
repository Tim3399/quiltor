"""Local SQLite safety backups and restore orchestration."""

from __future__ import annotations

import os
import sqlite3
from collections.abc import Iterator
from contextlib import closing, contextmanager, suppress
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any

from quiltor.application.backups.errors import RestoreTargetChanged
from quiltor.application.backups.types import RestoreRequest
from quiltor.application.errors import SchemaNewerThanSupported
from quiltor.infrastructure.persistence.backup_validation import validate_backup_documents
from quiltor.infrastructure.persistence.sqlite import config, restore_receipts, revisions
from quiltor.infrastructure.persistence.sqlite.connection import connect, connection
from quiltor.infrastructure.persistence.sqlite.copying import copy_database
from quiltor.infrastructure.persistence.sqlite.schema import SCHEMA_VERSION, initialize
from quiltor.infrastructure.platform.restore_staging import restore_staging

MAX_BACKUPS = 40
BACKUP_INTERVAL = 300


@dataclass(frozen=True, slots=True)
class StagedBackup:
    path: Path
    documents: dict[str, dict[str, Any]]


def backup_if_due(
    force: bool = False,
    db_path: Path | None = None,
    backups_dir: Path | None = None,
) -> None:
    destination_dir = backups_dir or config.BACKUPS
    destination_dir.mkdir(parents=True, exist_ok=True)
    files = sorted(destination_dir.glob("backup-*.sqlite3"))
    if (
        not force
        and files
        and datetime.now().timestamp() - files[-1].stat().st_mtime < BACKUP_INTERVAL
    ):
        return
    target = destination_dir / f"backup-{datetime.now():%Y%m%d-%H%M%S-%f}.sqlite3"
    temp = target.with_suffix(".tmp")
    try:
        source = connect(db_path)
        try:
            with closing(sqlite3.connect(temp)) as destination, source, destination:
                source.backup(destination)
        finally:
            source.close()
        os.replace(temp, target)
    except BaseException:
        # As large as the world; what a crash leaves is swept at a later start (T-435). The
        # failure itself must not be hidden by one of the cleaning up.
        with suppress(OSError):
            temp.unlink(missing_ok=True)
        raise
    for old in files[: max(0, len(files) - MAX_BACKUPS + 1)]:
        old.unlink(missing_ok=True)


def list_backups(backups_dir: Path | None = None) -> list[dict[str, Any]]:
    source_dir = backups_dir or config.BACKUPS
    return [
        {
            "name": path.name,
            "created": datetime.fromtimestamp(path.stat().st_mtime).isoformat(),
            "size": path.stat().st_size,
        }
        for path in sorted(source_dir.glob("backup-*.sqlite3"), reverse=True)
    ]


@contextmanager
def staged_backup(name: str, source_dir: Path) -> Iterator[StagedBackup]:
    """Inspect or restore an isolated, validated copy without modifying its source."""

    if Path(name).name != name or not name.startswith("backup-") or not name.endswith(".sqlite3"):
        raise ValueError("Invalid backup name.")
    source_path = source_dir / name
    if source_path.resolve().parent != source_dir.resolve():
        raise ValueError("Backup path escapes its project directory.")
    with source_path.open("rb") as handle:
        if handle.read(16) != b"SQLite format 3\x00":
            raise ValueError("Backup is not a valid SQLite database.")

    # Stage the selected snapshot before the safety backup rotates old files.
    # Keeping the source open through rotation would also prevent deletion on Windows.
    # Read-only mode must never recreate a source that disappears before it is opened.
    with restore_staging("quiltor-local-restore-") as directory:
        staged = Path(directory) / "world.sqlite3"
        # Safety snapshots are complete standalone databases. Immutable mode also
        # prevents SQLite from creating WAL/SHM sidecars beside a read-only source.
        source_uri = f"{source_path.resolve().as_uri()}?mode=ro&immutable=1"
        with (
            closing(sqlite3.connect(source_uri, uri=True)) as source,
            closing(sqlite3.connect(staged)) as destination,
        ):
            if source.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
                raise ValueError("Backup database failed its integrity check.")
            version = source.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()
            if version is None or int(version[0]) < 0:
                raise ValueError("Backup database schema version is not supported.")
            if int(version[0]) > SCHEMA_VERSION:
                raise SchemaNewerThanSupported(int(version[0]), SCHEMA_VERSION)
            # Legacy snapshots may contain only one document family, but metadata
            # alone must not be turned into a newly initialized, empty world.
            if (
                source.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('chapters','figures')"
                ).fetchone()
                is None
            ):
                raise ValueError("Backup database contains no world document tables.")
            source.backup(destination)

        # Migration failures affect only the staged copy, never the active world.
        initialize(staged)
        yield StagedBackup(staged, validate_backup_documents(staged))


def _refuse_changed_target(
    target: Path, expected: dict[str, int], request: RestoreRequest | None
) -> None:
    """Refuse to write over what another process saved, or restored, meanwhile (T-446)."""

    if not target.is_file():
        return
    with connection(target, must_exist=True) as opened:
        # One moment: a restore that commits in between has a receipt and other revisions.
        opened.execute("BEGIN")
        restore_receipts.refuse_if_done(opened, request)
        try:
            current = {kind: revisions.revision(kind, opened) for kind in expected}
        except sqlite3.OperationalError as error:
            if "no such table" not in str(error):
                raise
            return  # no world here yet
    if current != expected:
        raise RestoreTargetChanged()


def restore_backup(
    name: str,
    db_path: Path | None = None,
    backups_dir: Path | None = None,
    previous_revisions: dict[str, int] | None = None,
    request: RestoreRequest | None = None,
) -> None:
    source_dir = backups_dir or config.BACKUPS
    with staged_backup(name, source_dir) as staged:
        if previous_revisions is None:
            initialize(db_path)
            previous_revisions = {
                kind: revisions.revision(kind, db_path=db_path)
                for kind in ("manuscript", "figures", "storyboards")
            }
        target = db_path or config.DB
        expected = previous_revisions

        def confirm() -> None:
            _refuse_changed_target(target, expected, request)

        # First without the lock, so that a refusal costs no safety backup.
        confirm()
        revisions.advance_restore_revisions(previous_revisions, db_path=staged.path)
        restore_receipts.carry_receipts(staged.path, target, request)
        backup_if_due(force=True, db_path=db_path, backups_dir=source_dir)
        with closing(connect(staged.path)) as source, closing(connect(db_path)) as destination:
            copy_database(source, destination, confirm=confirm)


__all__ = ["StagedBackup", "backup_if_due", "list_backups", "restore_backup", "staged_backup"]
