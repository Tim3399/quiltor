"""Local SQLite safety backups and restore orchestration."""

from __future__ import annotations

import contextlib
import errno
import os
import sqlite3
from collections.abc import Callable, Iterator
from contextlib import closing, contextmanager, suppress
from dataclasses import dataclass
from datetime import datetime, timedelta
from fnmatch import fnmatchcase
from pathlib import Path
from typing import Any

from quiltor.application.backups.errors import BackupFileUnusable, RestoreTargetChanged
from quiltor.application.backups.types import CopyCheck, LocalBackup, RestoreRequest
from quiltor.application.errors import SchemaNewerThanSupported, is_drive_gone
from quiltor.application.server_time import wire_timestamp
from quiltor.infrastructure.persistence.backup_validation import validate_backup_documents
from quiltor.infrastructure.persistence.installing import set_orphans_aside
from quiltor.infrastructure.persistence.sqlite import (
    config,
    restore_receipts,
    revisions,
    writing_days,
)
from quiltor.infrastructure.persistence.sqlite.connection import (
    connect,
    connection,
    immutable_uri,
)
from quiltor.infrastructure.persistence.sqlite.copying import copy_database
from quiltor.infrastructure.persistence.sqlite.health import check_copy, is_damage
from quiltor.infrastructure.persistence.sqlite.schema import (
    SCHEMA_VERSION,
    holds_world,
    initialize,
)
from quiltor.infrastructure.persistence.sqlite.world_title import carry_title
from quiltor.infrastructure.platform.restore_staging import restore_staging

MAX_BACKUPS = 40
BACKUP_INTERVAL = 300
# Of the backups kept, the newest of each of the last days: damage no check can see must not
# take everything in one afternoon (D-340).
DAILY_BACKUPS = 7
DAMAGED_DIR = "damaged"
CHECKED_NAME = "checked"
# Names the newest backup a check found healthy. While checks cannot be made, backups rotate
# as ever, but never this one out.
VERIFIED_NAME = "verified"
_NAME_TRIES = 100


@dataclass(frozen=True, slots=True)
class StagedBackup:
    path: Path
    documents: dict[str, dict[str, Any]]


def _taken_at(path: Path) -> datetime | None:
    """When a backup was made, by its name: the file's own time changes with every copy."""
    try:
        return datetime.strptime(path.stem, "backup-%Y%m%d-%H%M%S-%f")
    except ValueError:
        return None


def expired_backups(files: list[Path], verified: Path | None = None) -> list[Path]:
    """The backups to remove so that MAX_BACKUPS stay; never the newest one nor `verified`.

    Kept are the newest, and among them room for the newest of each of the last DAILY_BACKUPS
    days that have one, so a pause costs nothing. Places no day needs go to the newest. A file
    whose name is not a backup's is left alone and takes no place.
    """

    dated = sorted(
        ((taken, path) for path in files if (taken := _taken_at(path)) is not None), reverse=True
    )
    if len(dated) <= MAX_BACKUPS:
        return []
    kept = {path for _, path in dated if path == verified}
    kept |= {path for _, path in dated[: MAX_BACKUPS - DAILY_BACKUPS - len(kept)]}
    days = set()
    for taken, path in dated:
        day = taken.date()
        if day not in days and len(days) < DAILY_BACKUPS:
            days.add(day)
            kept.add(path)
    for _, path in dated:
        if len(kept) >= MAX_BACKUPS:
            break
        kept.add(path)
    return [path for _, path in dated if path not in kept]


def _due(files: list[Path], marker: Path) -> bool:
    newest = [path.stat().st_mtime for path in (*files[-1:], marker) if path.exists()]
    return not newest or datetime.now().timestamp() - max(newest) >= BACKUP_INTERVAL


def _reserve_copy(folder: Path, kind: str) -> Path:
    """Make the empty `<kind>-<moment>.tmp` a copy is written to; no other call gets that name.

    Two processes can ask in the same tick of the clock (T-461). The target is looked for only
    once the name is reserved: until then the other process could still put its copy there.
    """

    moment = datetime.now()
    refused: PermissionError | None = None
    for step in range(_NAME_TRIES):
        name = f"{kind}-{moment + timedelta(microseconds=step):%Y%m%d-%H%M%S-%f}"
        temp = folder / f"{name}.tmp"
        try:
            os.close(os.open(temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644))
        except FileExistsError:
            continue
        except PermissionError as error:
            # What Windows answers while the other process is removing a file of that name.
            refused = error
            continue
        if not temp.with_suffix(".sqlite3").exists():
            return temp
        with suppress(OSError):
            temp.unlink()
    if refused is not None:
        # Not a PermissionError: the API answers that with 403, "you may not", and the client then
        # keeps no draft. What remains is a folder that takes no files (503, storage.read_only).
        raise OSError(
            errno.EROFS, "The folder for safety copies takes no files", str(folder)
        ) from refused
    raise FileExistsError(errno.EEXIST, "No free name for a safety copy", str(folder))


def keep_damaged(copy: Path, backups_dir: Path, *, complete: bool = True) -> None:
    """Put a damaged copy aside, outside the rotation: the first one found and the latest.

    Never in the way of a save: when it cannot be kept, or is not complete, the copy is dropped.
    The marker is the
    clock, so that a damaged world is not copied again at every save (F-439-5).
    """

    folder = backups_dir / DAMAGED_DIR
    with contextlib.suppress(OSError):
        folder.mkdir(parents=True, exist_ok=True)
        (folder / CHECKED_NAME).touch()
        if complete:
            first = folder / "first.sqlite3"
            os.replace(copy, folder / "latest.sqlite3" if first.exists() else first)
            return  # the name is free again, and may be another call's by now
    with contextlib.suppress(OSError):
        copy.unlink(missing_ok=True)


def keep_damaged_world(db_path: Path, backups_dir: Path) -> None:
    """Keep what a damaged world holds before a restore writes over it."""

    backups_dir.mkdir(parents=True, exist_ok=True)
    temp = _reserve_copy(backups_dir, "damaged")
    try:
        _copy(db_path, temp)
    except BaseException as error:
        with suppress(OSError):
            temp.unlink(missing_ok=True)
        if not (isinstance(error, sqlite3.Error) and is_damage(error)):
            raise
        return
    keep_damaged(temp, backups_dir)


def _copy(db_path: Path | None, target: Path) -> None:
    with (
        closing(connect(db_path, must_exist=True)) as source,
        closing(sqlite3.connect(target)) as destination,
        source,
        destination,
    ):
        source.backup(destination)


def backup_if_due(
    force: bool = False,
    db_path: Path | None = None,
    backups_dir: Path | None = None,
    report: Callable[[CopyCheck], None] | None = None,
    report_rotation: Callable[[OSError], None] | None = None,
) -> str | None:
    """Copy the world when it is time, and say how the copy is; None when nothing was copied.

    A damaged copy rotates nothing out; one that could not be checked never the last verified.
    An old backup that cannot be removed stays for the next rotation and never fails the save:
    the new one is in place by then (T-518). `report_rotation` hears of the first such error.
    """
    destination_dir = backups_dir or config.BACKUPS
    destination_dir.mkdir(parents=True, exist_ok=True)
    files = sorted(destination_dir.glob("backup-*.sqlite3"))
    if not force and not _due(files, destination_dir / DAMAGED_DIR / CHECKED_NAME):
        return None
    temp = _reserve_copy(destination_dir, "backup")
    target = temp.with_suffix(".sqlite3")
    complete = True
    try:
        try:
            _copy(db_path, temp)
            check = check_copy(temp)
        except sqlite3.Error as error:
            if not is_damage(error):
                raise
            check = CopyCheck("damaged", "copy", error)
            complete = False
        if report is not None:
            report(check)
        if check.health != "damaged":
            os.replace(temp, target)
    except BaseException:
        # As large as the world; what a crash leaves is swept at a later start (T-435). The
        # failure itself must not be hidden by one of the cleaning up.
        with suppress(OSError):
            temp.unlink(missing_ok=True)
        raise
    if check.health == "damaged":
        keep_damaged(temp, destination_dir, complete=complete)
        return check.health
    if check.health == "ok":
        _remember_verified(target)
    refused: OSError | None = None
    for old in expired_backups([*files, target], _last_verified(destination_dir)):
        try:
            old.unlink(missing_ok=True)
        except OSError as error:
            refused = refused or error
    if refused is not None and report_rotation is not None:
        report_rotation(refused)
    return check.health


def _remember_verified(backup: Path) -> None:
    with contextlib.suppress(OSError):
        (backup.parent / VERIFIED_NAME).write_text(backup.name, encoding="utf-8")


def _last_verified(backups_dir: Path) -> Path | None:
    try:
        return backups_dir / (backups_dir / VERIFIED_NAME).read_text(encoding="utf-8").strip()
    except (OSError, ValueError):
        return None


def list_backups(backups_dir: Path | None = None) -> list[LocalBackup]:
    source_dir = backups_dir or config.BACKUPS
    return [
        {
            "name": path.name,
            "created": wire_timestamp(path.stat().st_mtime),
            "size": path.stat().st_size,
        }
        for path in sorted(source_dir.glob("backup-*.sqlite3"), reverse=True)
    ]


def backup_names(backups_dir: Path) -> list[str]:
    """The backups in the rotation, or the error that keeps the folder from being listed.

    `Path.glob` answers such an error with an empty list, as if there were no backup (T-631).
    """
    try:
        names = os.listdir(backups_dir)
    except FileNotFoundError:
        return []
    return sorted(name for name in names if fnmatchcase(name, "backup-*.sqlite3"))


# What the disk says about itself, not about the chosen file (F-538-10, F-538-13): these rise
# with their storage code. A short read is a file cut off, the file's fault.
_STORAGE_CODES = frozenset(
    {
        sqlite3.SQLITE_FULL,
        sqlite3.SQLITE_READONLY,
        sqlite3.SQLITE_BUSY,
        sqlite3.SQLITE_LOCKED,
        sqlite3.SQLITE_IOERR,
        sqlite3.SQLITE_CANTOPEN,
        sqlite3.SQLITE_NOMEM,
    }
)
# The operating system's word that the chosen name or file is wrong, not the disk (F-538-13).
_FILE_ERRNOS = frozenset({errno.EINVAL, errno.ENAMETOOLONG})


def _is_storage(error: sqlite3.DatabaseError) -> bool:
    code = getattr(error, "sqlite_errorcode", 0)
    if code == sqlite3.SQLITE_IOERR_SHORT_READ:
        return False
    return (code & 0xFF) in _STORAGE_CODES


def _raise_if_drive_gone(folder: Path) -> None:
    """Raise what Windows says about the folder when its drive or share is gone (F-538-15).

    open() names no Win32 code, so a lost drive looks like a missing file; a stat of the
    folder does. Asked only after a failure, never on the way to a good restore.
    """

    try:
        os.stat(folder)
    except OSError as error:
        if is_drive_gone(error):
            raise
        # Anything else about the folder: the chosen file's fault, as before.


def _is_file_fault(error: OSError) -> bool:
    return (
        isinstance(error, (FileNotFoundError, IsADirectoryError, NotADirectoryError))
        or error.errno in _FILE_ERRNOS
    )


@contextmanager
def staged_backup(name: str, source_dir: Path) -> Iterator[StagedBackup]:
    """Inspect or restore an isolated, validated copy without modifying its source."""

    # Stage the selected snapshot before the safety backup rotates old files.
    # Keeping the source open through rotation would also prevent deletion on Windows.
    with restore_staging("quiltor-local-restore-") as directory:
        staged = Path(directory) / "world.sqlite3"
        try:
            documents = _check_chosen_file(name, source_dir, staged)
        except (BackupFileUnusable, SchemaNewerThanSupported):
            raise
        except OSError as exc:
            if not _is_file_fault(exc):
                # Full, read-only, refused, busy, gone stale: the disk, with its storage code
                # (F-538-13). A PermissionError is one of these.
                raise
            _raise_if_drive_gone(source_dir)
            # A file that is gone, a folder of that name, a name the system refuses.
            raise BackupFileUnusable("Backup is no usable Quiltor backup.") from exc
        except sqlite3.DatabaseError as exc:
            if _is_storage(exc):
                raise
            # Any other refusal while checking the chosen file is the file's fault: a
            # SQLite database that is no Quiltor backup (F-538-10).
            raise BackupFileUnusable("Backup is no usable Quiltor backup.") from exc
        except (ValueError, TypeError) as exc:
            # A version that is no number, a NUL in the name (F-538-10).
            raise BackupFileUnusable("Backup is no usable Quiltor backup.") from exc
        yield StagedBackup(staged, documents)


def _check_chosen_file(name: str, source_dir: Path, staged: Path) -> dict[str, dict[str, Any]]:
    """The check of the chosen file, from its name to its documents, on a staged copy."""

    if (
        len(name) > 200  # longer than any name Quiltor writes; a file system refuses it (N1)
        or Path(name).name != name
        or not name.startswith("backup-")
        or not name.endswith(".sqlite3")
    ):
        raise BackupFileUnusable("Invalid backup name.")
    source_path = source_dir / name
    if source_path.resolve().parent != source_dir.resolve():
        raise BackupFileUnusable("Backup path escapes its project directory.")
    if source_path.is_dir():
        # Windows refuses to open a folder as PermissionError, which would read as the disk's.
        raise BackupFileUnusable("Backup is a folder.")
    with source_path.open("rb") as handle:
        if handle.read(16) != b"SQLite format 3\x00":
            raise BackupFileUnusable("Backup is not a valid SQLite database.")

    # Read-only mode must never recreate a source that disappears before it is opened.
    # Safety snapshots are complete standalone databases. Immutable mode also
    # prevents SQLite from creating WAL/SHM sidecars beside a read-only source.
    # A network path needs file:////host/...; as_uri() puts the host where SQLite refuses it.
    source_uri = immutable_uri(source_path)
    with (
        closing(sqlite3.connect(source_uri, uri=True)) as source,
        closing(sqlite3.connect(staged)) as destination,
    ):
        if source.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
            raise BackupFileUnusable("Backup database failed its integrity check.")
        version = source.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()
        if version is None or int(version[0]) < 0:
            raise BackupFileUnusable("Backup database schema version is not supported.")
        if int(version[0]) > SCHEMA_VERSION:
            raise SchemaNewerThanSupported(int(version[0]), SCHEMA_VERSION)
        # Legacy snapshots may contain only one document family, but metadata
        # alone must not be turned into a newly initialized, empty world.
        if not holds_world(source):
            raise BackupFileUnusable("Backup database contains no world document tables.")
        source.backup(destination)

    # Migration failures affect only the staged copy, never the active world.
    initialize(staged)
    return validate_backup_documents(staged)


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
    report: Callable[[CopyCheck], None] | None = None,
    report_rotation: Callable[[OSError], None] | None = None,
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
        if not target.exists():
            # A log at the place of a file that was set aside belongs to no file; the copy would
            # open it and SQLite drop it, though it may hold text (N7).
            set_orphans_aside(target)

        def confirm() -> None:
            _refuse_changed_target(target, expected, request)

        # First without the lock, so that a refusal costs no safety backup.
        confirm()
        revisions.advance_restore_revisions(previous_revisions, db_path=staged.path)
        restore_receipts.carry_receipts(staged.path, target, request)
        writing_days.carry_writing_days(staged.path, target)
        carry_title(staged.path, target)
        # A world whose file was set aside (T-439-2) has nothing to keep: a copy of the missing
        # file would be an empty database, the newest backup (F-439-16).
        if target.is_file():
            backup_if_due(
                force=True,
                db_path=db_path,
                backups_dir=source_dir,
                report=report,
                report_rotation=report_rotation,
            )
        with closing(connect(staged.path)) as source, closing(connect(db_path)) as destination:
            copy_database(source, destination, confirm=confirm)


__all__ = [
    "StagedBackup",
    "backup_if_due",
    "backup_names",
    "keep_damaged_world",
    "list_backups",
    "restore_backup",
    "staged_backup",
]
