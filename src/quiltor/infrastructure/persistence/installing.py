"""Put a prepared world database in place of a world, so that no end of the process loses it.

A world that exists is written *into* (one transaction, see `sqlite/copying.py`); its file is
never renamed away, so there is no moment without a world, and a WAL beside it is SQLite's own
to replay. A world that does not exist is published under its name in one exclusive step.
Nothing here overwrites a world that appeared meanwhile, and a file that cannot be read as a
database is left exactly as it is (T-436).
"""

from __future__ import annotations

import contextlib
import errno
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
from quiltor.infrastructure.persistence.sqlite.connection import connect, places_beside
from quiltor.infrastructure.persistence.sqlite.copying import STALLED_AFTER_SECONDS, copy_database
from quiltor.infrastructure.persistence.sqlite.health import is_damage
from quiltor.infrastructure.persistence.sqlite.world_state import world_held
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


def _open_readable(target: Path) -> sqlite3.Connection:
    """A connection to a target that opens as a database; anything else is refused untouched.

    It need not be sound: every page is replaced, and restoring is how a damaged world that
    still opens is repaired.
    """

    with target.open("rb") as handle:
        if handle.read(16) != b"SQLite format 3\x00":
            raise restore_failed()
    try:
        # Its wait comes on top of the copy's own, all of it under the application lock.
        return connect(target, must_exist=True, timeout=_OPEN_SECONDS)
    except sqlite3.DatabaseError as error:
        if not _is_busy(error):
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
        set_orphans_aside(target)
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


def set_orphans_aside(target: Path) -> None:
    """A WAL without its database would be replayed into the new one.

    It may be the last copy of somebody's text, so it is kept under another name. All of it or
    nothing: a log another program holds is waited for a moment, then the restore stops as busy
    (503) with every log back under its own name (T-535). What else cannot be moved stops it.
    """

    stamp = f"{datetime.now():%Y%m%d-%H%M%S-%f}"
    moved: list[tuple[Path, Path]] = []
    try:
        # Through a link whose target is missing the new database is made at that target, on
        # Unix with whatever lies beside it (T-613).
        for orphan in (
            Path(f"{place}{suffix}")
            for place in places_beside(target)
            for suffix in ("-wal", "-journal")
        ):
            if not orphan.exists() or orphan.stat().st_size == 0:
                continue
            aside = orphan.with_name(f"{orphan.name}.orphan-{stamp}")
            if aside.exists():
                raise restore_failed() from FileExistsError(str(aside))
            try:
                _while_held(partial(os.rename, orphan, aside))
            except FileNotFoundError as error:
                # Gone between the look and the renaming: nothing left to keep (F-535-2).
                # A target name too long for Windows says the same while the log is still
                # there; it would be replayed into the new world (F-535-3).
                if orphan.exists():
                    raise restore_failed() from error
                continue
            moved.append((orphan, aside))
        # Empty, or rebuilt from the WAL: neither holds anything of its own.
        for suffix in ("-wal", "-journal", "-shm"):
            leftover = Path(f"{target}{suffix}")
            if suffix == "-shm" or (leftover.exists() and leftover.stat().st_size == 0):
                _while_held(partial(leftover.unlink, missing_ok=True))
    except BaseException:
        for orphan, aside in reversed(moved):
            with contextlib.suppress(OSError):
                os.rename(aside, orphan)
        raise


def _while_held(action: Callable[[], object]) -> None:
    """Again for a moment while another program holds the file, then busy (503, T-535)."""

    for delay in (*HELD_RETRY_DELAYS, None):
        try:
            action()
            return
        except OSError as error:
            # The system's refusal carries an errno; one without is Quiltor's own (T-518).
            if error.errno is None:
                raise restore_failed() from error
            # Only a file another program holds is worth waiting for; missing rights or a
            # read-only disk stay what they are and answer at once, as in T-518 (F-535-1).
            if not _held(error):
                raise
            if delay is None:
                raise world_held() from error
            time.sleep(delay)


def _held(error: OSError) -> bool:
    """EBUSY, or Windows' sharing and lock violations (32, 33): what the API calls locked."""

    return error.errno == errno.EBUSY or getattr(error, "winerror", None) in {32, 33}


def _sync_directory(directory: Path) -> None:
    # Windows does not open a directory; there it is OSError as well.
    with contextlib.suppress(OSError):
        descriptor = os.open(directory, os.O_RDONLY)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)


#: How long a restore waits for a log another program holds: about 1.55 s in all.
HELD_RETRY_DELAYS = (0.05, 0.1, 0.2, 0.4, 0.8)

__all__ = ["HELD_RETRY_DELAYS", "install_world", "restore_failed", "set_orphans_aside"]
