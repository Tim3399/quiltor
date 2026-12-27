"""Owning SQLite connection helpers with durable local settings."""

from __future__ import annotations

import sqlite3
from collections.abc import Iterator
from contextlib import closing, contextmanager
from pathlib import Path

from quiltor.infrastructure.persistence.sqlite import config

_DATABASE_HEADER = b"SQLite format 3\x00"


def has_database_header(path: Path) -> bool:
    """Whether a file starts like an SQLite database; read without opening it as one, since
    opening a damaged world for writing folds its log into it (T-439-2).

    A file that cannot be read raises its OSError: that is no answer, least of all "no" (T-522).
    """

    with path.open("rb") as file:
        return file.read(16) == _DATABASE_HEADER


def has_log(path: Path) -> bool:
    """Whether a write-ahead log with anything in it lies beside a database."""

    return holds_something_beside(path, "-wal")


def holds_something_beside(path: Path, suffix: str) -> bool:
    """Whether a log or journal of a database holds anything, at any of its places."""

    return any(holds_something(Path(f"{place}{suffix}")) for place in places_beside(path))


def places_beside(path: Path) -> tuple[Path, ...]:
    """The names a database's log and journal may lie beside. For a link, both places count:
    SQLite's Unix code keeps them beside the file the link leads to, on Windows they may lie
    beside the link."""

    return tuple(dict.fromkeys((path, path.resolve())))


def holds_something(file: Path) -> bool:
    """Whether a log or journal is there with content. An empty one is a clean close: SQLite
    3.54.0 (Apple's build) leaves it and the -shm behind after the last connection (T-604)."""

    try:
        return file.stat().st_size > 0
    except FileNotFoundError:
        return False


def immutable_uri(path: Path) -> str:
    """The address of a finished file that nothing writes; SQLite leaves nothing beside it.

    A network path becomes file:////host/share/...: SQLite refuses a host in the authority,
    which is where as_uri() puts it.
    """

    uri = path.resolve().as_uri()
    if not uri.startswith("file:///"):
        uri = "file:////" + uri.removeprefix("file://")
    return f"{uri}?mode=ro&immutable=1"


def read_only_uri(path: Path) -> str:
    """Read-only, but not immutable: a pending log is still read."""

    return immutable_uri(path).replace("&immutable=1", "")


def reading_uri(path: Path) -> str:
    """The address for reading a database that may have been closed without leaving a log.

    SQLite 3.54.0 (Apple's build) cannot open a WAL database read-only when its -wal and -shm
    are missing (T-598). Where neither a log nor a rollback journal holds anything, SQLite has
    nothing to fold into the file or to remove, so it is opened for writing and only read;
    `mode=rw` never makes the file. Otherwise it stays read-only, which leaves all of them as
    they are. `immutable=1` would not do: it ignores a log, and other processes write these
    files.
    """

    uri = read_only_uri(path)
    if has_log(path) or holds_something_beside(path, "-journal"):
        return uri
    return uri.replace("?mode=ro", "?mode=rw")


def connect(
    path: Path | None = None, *, must_exist: bool = False, timeout: float = 15
) -> sqlite3.Connection:
    """Open a database connection whose lifetime is owned by the caller.

    `must_exist` refuses to make the file: sqlite3 otherwise creates an empty database where
    there is none, which is how a world that was being removed came back as an orphan.

    `timeout` is how long a lock held by someone else is waited for; the default is long enough
    for a save, a caller that holds the application lock for a step asks for less.
    """

    database = config.DB if path is None else path
    if must_exist:
        uri = f"{Path(database).resolve().as_uri()}?mode=rw"
        conn = sqlite3.connect(uri, timeout=timeout, uri=True)
    else:
        conn = sqlite3.connect(database, timeout=timeout)
    try:
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("PRAGMA journal_mode = WAL")
        conn.execute("PRAGMA synchronous = FULL")
    except BaseException:
        conn.close()
        raise
    return conn


@contextmanager
def connection(
    path: Path | None = None, *, must_exist: bool = False, timeout: float = 15
) -> Iterator[sqlite3.Connection]:
    """Provide a transaction and always release its underlying file handle."""

    conn = connect(path, must_exist=must_exist, timeout=timeout)
    try:
        with conn:
            yield conn
    finally:
        conn.close()


@contextmanager
def image_connection(payload: bytes) -> Iterator[sqlite3.Connection]:
    """A database image, opened in memory; nothing is written to a disk (N3).

    In WAL mode header bytes 18 and 19 are 2, and SQLite does not open such an image from
    memory, so the copy gets 1 (rollback journal) there. The rows stay the same.
    """

    if len(payload) < 100 or payload[:16] != _DATABASE_HEADER:
        raise sqlite3.DatabaseError("The payload is no SQLite database.")
    image = bytearray(payload)
    image[18] = image[19] = 1
    with closing(sqlite3.connect(":memory:")) as database:
        database.deserialize(bytes(image))
        yield database


def delete_missing_rows(database: sqlite3.Connection, table: str, retained_ids: set[str]) -> None:
    """Delete the rows of `table` whose id is not among `retained_ids`."""

    removed = [
        (row[0],)
        for row in database.execute(f"SELECT id FROM {table}")  # noqa: S608 - table is a module constant
        if row[0] not in retained_ids
    ]
    if removed:
        database.executemany(f"DELETE FROM {table} WHERE id=?", removed)  # noqa: S608 - table is a module constant


__all__ = ["connect", "connection", "delete_missing_rows", "image_connection"]
