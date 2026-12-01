"""Put a prepared world database in place of a world, so that no end of the process loses it.

A world that exists is written *into* (one transaction, see `sqlite/copying.py`); its file is
never renamed away, so there is no moment without a world, and a WAL beside it is SQLite's own
to replay. A world that does not exist is published under its name in one exclusive step.
Nothing here overwrites a world that appeared meanwhile, and a file that cannot be read as a
database is left exactly as it is (T-436).
"""

from __future__ import annotations

import contextlib
import logging
import os
import shutil
import sqlite3
import time
import uuid
from collections.abc import Callable
from contextlib import closing
from datetime import datetime
from functools import partial
from pathlib import Path

from quiltor.application.backup_manifest import BackupContractError
from quiltor.application.backups.errors import RestoreTargetChanged
from quiltor.application.worlds.errors import WorldRequestClaimed
from quiltor.infrastructure.persistence.sqlite.connection import connect
from quiltor.infrastructure.persistence.sqlite.copying import STALLED_AFTER_SECONDS, copy_database
from quiltor.infrastructure.persistence.world_request import publish_exclusively

_log = logging.getLogger(__name__)

_OPEN_SECONDS = 1.0


def restore_failed() -> BackupContractError:
    return BackupContractError(
        "backup_restore_failed", "Backup restore could not be completed safely."
    )


def install_world(
    staged: Path,
    target: Path,
    *,
    guard: Callable[[Path], None] | None = None,
    stalled_after: float = STALLED_AFTER_SECONDS,
    clock: Callable[[], float] = time.monotonic,
) -> None:
    """Make `target` hold what `staged` holds. `staged` is the caller's to clean up.

    `guard(target)` runs before an existing world is written, and once more when the copy holds
    its write lock; it raises to refuse: it checks whose world it is and that nobody changed it
    since it was kept as a version.
    """

    _settle(staged)
    if target.exists():
        _write_into(staged, target, guard, stalled_after, clock)
    else:
        _publish(staged, target)


def _settle(database: Path) -> None:
    """Everything in the one file: no WAL of its own is left to be forgotten."""

    with closing(connect(database, must_exist=True)) as connection:
        connection.execute("PRAGMA wal_checkpoint(TRUNCATE)")


def _page_size(connection: sqlite3.Connection) -> int:
    return int(connection.execute("PRAGMA page_size").fetchone()[0])


def _is_busy(error: sqlite3.Error) -> bool:
    code = getattr(error, "sqlite_errorcode", 0) & 0xFF
    return code in {sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED}


def is_damage(error: sqlite3.Error) -> bool:
    """Whether the error says that the file itself is broken."""

    code = getattr(error, "sqlite_errorcode", 0) & 0xFF
    # Text that is not UTF-8 surfaces as an OperationalError without a code of its own.
    return code in {sqlite3.SQLITE_CORRUPT, sqlite3.SQLITE_NOTADB} or (
        "Could not decode to UTF-8" in str(error)
    )


def _open_readable(target: Path) -> sqlite3.Connection:
    """A connection to a target that opens as a database; anything else is refused untouched.

    It need not be sound: every page is replaced, and restoring is how a damaged world that
    still opens is repaired.
    """

    with target.open("rb") as handle:
        if handle.read(16) != b"SQLite format 3\x00":
            raise restore_failed()
    connection: sqlite3.Connection | None = None
    try:
        # Its wait comes on top of the copy's own, all of it under the application lock.
        connection = connect(target, must_exist=True, timeout=_OPEN_SECONDS)
        return connection
    except BaseException as error:
        if connection is not None:
            connection.close()
        if isinstance(error, sqlite3.DatabaseError) and not _is_busy(error):
            raise restore_failed() from error
        raise


def _write_into(
    staged: Path,
    target: Path,
    guard: Callable[[Path], None] | None,
    stalled_after: float,
    clock: Callable[[], float],
) -> None:
    with closing(_open_readable(target)) as destination:
        prepared = staged
        page_size = _page_size(destination)
        with closing(sqlite3.connect(staged)) as source:
            if _page_size(source) != page_size:
                # A WAL database cannot change its page size, so the copy takes the target's.
                prepared = staged.with_name(f"{staged.name}.{uuid.uuid4().hex}.resized")
                source.execute(f"PRAGMA page_size = {page_size}")
                source.execute("VACUUM INTO ?", (str(prepared),))
        try:
            with closing(sqlite3.connect(prepared)) as source:
                if guard is not None:
                    guard(target)
                copy_database(
                    source,
                    destination,
                    stalled_after=stalled_after,
                    clock=clock,
                    confirm=None if guard is None else partial(guard, target),
                )
            # Only tidiness: the commit is durable in the WAL already.
            with contextlib.suppress(sqlite3.Error):
                destination.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        except sqlite3.DatabaseError as error:
            if is_damage(error):
                raise restore_failed() from error
            raise
        finally:
            if prepared is not staged:
                prepared.unlink(missing_ok=True)


def _publish(staged: Path, target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    beside = target.with_name(f".{target.stem}.{uuid.uuid4().hex}.importing.sqlite3")
    try:
        with staged.open("rb") as source, beside.open("xb") as destination:
            shutil.copyfileobj(source, destination)
            destination.flush()
            os.fsync(destination.fileno())
        # Copying took a while; a WAL beside a world that is there by now is that world's own.
        if target.exists():
            raise RestoreTargetChanged()
        _set_orphans_aside(target)
        try:
            published = publish_exclusively(beside, target)
        except WorldRequestClaimed as error:
            # The world's name is fixed, so there is no other key to turn to, and waiting does
            # not help: whoever made the claim is gone.
            _log.error("A leftover claim blocks restoring a world: .%s.claim", target.stem)
            raise restore_failed() from error
        if not published:
            raise RestoreTargetChanged()
        _sync_directory(target.parent)
    finally:
        beside.unlink(missing_ok=True)


def _set_orphans_aside(target: Path) -> None:
    """A WAL without its database would be replayed into the new one.

    It may be the last copy of somebody's text, so it is kept under another name; what cannot
    be moved stops the restore.
    """

    stamp = f"{datetime.now():%Y%m%d-%H%M%S-%f}"
    for suffix in ("-wal", "-journal"):
        orphan = Path(f"{target}{suffix}")
        if not orphan.exists():
            continue
        if orphan.stat().st_size == 0:
            orphan.unlink(missing_ok=True)
            continue
        aside = orphan.with_name(f"{orphan.name}.orphan-{stamp}")
        try:
            if aside.exists():
                raise FileExistsError(str(aside))
            os.rename(orphan, aside)
        except OSError as error:
            raise restore_failed() from error
    # Rebuilt from the WAL; it holds nothing of its own.
    Path(f"{target}-shm").unlink(missing_ok=True)


def _sync_directory(directory: Path) -> None:
    # Windows does not open a directory; there it is OSError as well.
    with contextlib.suppress(OSError):
        descriptor = os.open(directory, os.O_RDONLY)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)


__all__ = ["install_world", "is_damage", "restore_failed"]
