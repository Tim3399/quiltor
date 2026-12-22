"""Usage ledger of the server engine: one row per model call, per user (T-584).

The ledger is a server-wide database, `assistant-usage.sqlite3` in the data folder, one per
host. It lives beside the queue database and not inside it: the queue keeps jobs for days,
the ledger keeps usage for months and is read by the operator report while the server runs.
Same connection style as the queue store: WAL, a busy timeout, `BEGIN IMMEDIATE` for writes.

Schema. `meta.schema_version` and a forward-only chain of its own, from version 1 (a file
that carries only `meta`). The chain is the contract `persistence.assistant-usage`
(`contracts/fixtures/persistence/assistant-usage-migration-chain.v1.json`).

* `usage_calls`: one row per model call. `state` is `open` (held, the call runs),
  `settled` or `abandoned` (the process that held it ended; the hold stays its cost).
  `cost_micro` equals `held_micro` while the row is open. Token columns are NULL when the
  provider reported no usage. `runner` is the queue's runner token of the process that
  holds the call. No column holds prompt text, answer text, a world id or a chapter title.
* `usage_periods`: one total per `(period_start, owner_sub, host, model)` for periods whose
  detail rows were folded (`fold`). Token sums count the known token counts.

Times are UTC, stored in one fixed-width form, so text order is time order. Every window
start and period boundary is given by the caller: the limits (anchor day) are not this
module's business.

Ledger API (fixed by D-584-a; parts b, c and g build on it):

* `reserve(...)`: one `BEGIN IMMEDIATE` transaction. Sums the scope totals of
  `UsageWindows` (user's day, user's period, host's period; open rows count with their
  hold), calls `admit(totals)`, and either returns the refusal without inserting a row or
  inserts an `open` row and returns its id. `before_insert`, when set, runs between the sum
  and the insert inside the transaction (a test hook for the race test of part c).
  `windows=None` records a call without limits: no sum, `admit` is not called.
* `settle(call_id, tokens, cost_micro, outcome)`: an open row becomes `settled`.
* `abandon_runner(runner)`: open rows of a runner that has ended become `abandoned`
  (used with the queue's `release_ended`, which knows which runners ended).
  `abandon_open(alive_runner)`: open rows of every other runner become `abandoned`; only
  for a process that runs alone on the data folder (the queue's `recover_on_start`).
  Neither touches a row of a runner that is alive.
* `totals(owner_sub, host, windows)`: the read `reserve` uses.
* `user_totals(owner_sub, day_start, period_start)`: one account's day and period, for the
  usage route; reads no other account's rows.
* `fold(before_period_start, keep_totals_months, now, period_start_of)`: detail rows that
  started before `before_period_start` are added to `usage_periods` and deleted; totals of
  periods before the one that holds `now` minus `keep_totals_months` months are deleted.
  Rows are folded in batches of `FOLD_BATCH_ROWS`, each in a transaction of its own, so
  other calls write between them and no more than one batch is held in memory.
* `connect_read_only(path)`: a `mode=ro` connection for the operator report.

A ledger that cannot be used. A newer schema version or a damaged file raises at the open.
With `on_unavailable` it does not: the ledger reports the reason once and then refuses
`reserve`, `totals` and `user_totals` with `UsageRefused(USAGE_UNAVAILABLE)`, records
nothing and leaves the file alone. A database error of those three calls after a good open
is refused and reported the same way.
"""

from __future__ import annotations

import calendar
import sqlite3
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

from quiltor.infrastructure.persistence.start_retry import retry_colliding_start
from quiltor.modules.assistant.usage_cost import UsageTokens
from quiltor.modules.assistant.usage_meter import USAGE_UNAVAILABLE, UsageRefused

FILE_NAME = "assistant-usage.sqlite3"

#: The tip of the migration chain; the contract fixture's `currentSchemaVersion`.
SCHEMA_VERSION = 2
#: A database that carries only `meta` has this version.
BASELINE_SCHEMA_VERSION = 1

OPEN = "open"
SETTLED = "settled"
ABANDONED = "abandoned"
OUTCOMES = frozenset({"ok", "incomplete", "timeout", "error"})

#: Detail rows one transaction of `fold` moves into the period totals.
FOLD_BATCH_ROWS = 1000
#: The longest keep of period totals `fold` computes with: a longer one keeps them all, and
#: a boundary far enough back would fall before the first year of the calendar.
MAX_KEEP_TOTALS_MONTHS = 1200

#: Why a ledger is unusable, as given to `on_unavailable`.
NEWER_VERSION = "newer_version"
UNREADABLE = "unreadable"

_TIME_FORMAT = "%Y-%m-%dT%H:%M:%S.%fZ"

#: What a row counts in a sum. `cost_micro` is the hold while the row is open (see above); the
#: operator report sums the same column.
_COST = "cost_micro"


def ledger_path(data_dir: Path) -> Path:
    """Where the ledger of a data folder lives."""
    return data_dir / FILE_NAME


def _stamp(moment: datetime) -> str:
    if moment.tzinfo is None:
        raise ValueError("Ledger times must carry a time zone.")
    return moment.astimezone(UTC).strftime(_TIME_FORMAT)


def _parse(stamp: str) -> datetime:
    return datetime.strptime(stamp, _TIME_FORMAT).replace(tzinfo=UTC)


def _months_before(moment: datetime, months: int) -> datetime:
    index = moment.year * 12 + (moment.month - 1) - months
    year, month = divmod(index, 12)
    day = min(moment.day, calendar.monthrange(year, month + 1)[1])
    return moment.replace(year=year, month=month + 1, day=day)


class NewerLedgerError(RuntimeError):
    """The ledger was written by a later version of Quiltor."""


def _table_exists(conn: sqlite3.Connection, name: str) -> bool:
    row = conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,))
    return row.fetchone() is not None


def _step_2(conn: sqlite3.Connection) -> None:
    """1 → 2: the call ledger and the period totals."""
    if not _table_exists(conn, "usage_calls"):
        conn.execute(
            """
            CREATE TABLE usage_calls (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              owner_sub TEXT NOT NULL,
              host TEXT NOT NULL,
              job_id TEXT NOT NULL,
              call_no INTEGER NOT NULL,
              model TEXT NOT NULL,
              started_at TEXT NOT NULL,
              settled_at TEXT,
              state TEXT NOT NULL CHECK (state IN ('open','settled','abandoned')),
              held_micro INTEGER NOT NULL CHECK (held_micro >= 0),
              input_tokens INTEGER,
              output_tokens INTEGER,
              cache_read_tokens INTEGER,
              cache_write_tokens INTEGER,
              cost_micro INTEGER NOT NULL CHECK (cost_micro >= 0),
              price_version TEXT NOT NULL,
              outcome TEXT CHECK (
                outcome IS NULL
                OR outcome IN ('ok','incomplete','timeout','error')
              ),
              runner TEXT NOT NULL DEFAULT ''
            )
            """
        )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS usage_calls_owner_started ON usage_calls(owner_sub, started_at)"
    )
    conn.execute("CREATE INDEX IF NOT EXISTS usage_calls_started ON usage_calls(started_at)")
    if not _table_exists(conn, "usage_periods"):
        conn.execute(
            """
            CREATE TABLE usage_periods (
              period_start TEXT NOT NULL,
              owner_sub TEXT NOT NULL,
              host TEXT NOT NULL,
              model TEXT NOT NULL,
              cost_micro INTEGER NOT NULL DEFAULT 0,
              input_tokens INTEGER NOT NULL DEFAULT 0,
              output_tokens INTEGER NOT NULL DEFAULT 0,
              cache_read_tokens INTEGER NOT NULL DEFAULT 0,
              cache_write_tokens INTEGER NOT NULL DEFAULT 0,
              calls INTEGER NOT NULL DEFAULT 0,
              PRIMARY KEY (period_start, owner_sub, host, model)
            )
            """
        )


#: Forward steps: the version a step reaches, and the step. Contiguous from the baseline.
MIGRATIONS: tuple[tuple[int, Callable[[sqlite3.Connection], None]], ...] = ((2, _step_2),)


@dataclass(frozen=True)
class UsageWindows:
    """The starts of the three scopes a reservation is checked against (given by part c)."""

    user_day_start: datetime
    user_period_start: datetime
    host_period_start: datetime


@dataclass(frozen=True)
class UsageTotals:
    """Cost in micro-dollars per scope; open rows count with their hold."""

    user_day_micro: int
    user_period_micro: int
    host_period_micro: int


@dataclass(frozen=True)
class Reservation[R]:
    """What `reserve` decided: the id of the new open row, or the refusal `admit` returned."""

    call_id: int | None
    refusal: R | None
    #: None when the call was recorded without limits.
    totals: UsageTotals | None


@dataclass(frozen=True)
class FoldResult:
    folded_calls: int
    deleted_totals: int


def connect_read_only(path: Path) -> sqlite3.Connection:
    """A connection that cannot write (`mode=ro`), for the operator report."""
    conn = sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True, timeout=15)
    conn.row_factory = sqlite3.Row
    return conn


class AssistantUsageLedger:
    """SQLite persistence of the usage ledger, with atomic reserve and settle."""

    def __init__(
        self,
        path: Path,
        *,
        clock: Callable[[], datetime] | None = None,
        on_unavailable: Callable[[str], None] | None = None,
    ):
        self.path = path
        self._on_unavailable = on_unavailable
        self._reported = False
        #: None while the ledger can be used; else `NEWER_VERSION` or `UNREADABLE`.
        self.problem: str | None = None
        self._clock = clock or (lambda: datetime.now(UTC))
        #: Runs between the sum and the insert of `reserve`, inside its transaction. Tests only.
        self.before_insert: Callable[[], None] | None = None
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            retry_colliding_start(self._migrate)
        except (NewerLedgerError, sqlite3.Error, OSError, ValueError) as exc:
            if on_unavailable is None:
                raise
            self.problem = NEWER_VERSION if isinstance(exc, NewerLedgerError) else UNREADABLE
            self._report(self.problem)

    def _report(self, reason: str) -> None:
        if self._on_unavailable is not None and not self._reported:
            self._reported = True
            self._on_unavailable(reason)

    @contextmanager
    def _refusing(self) -> Iterator[None]:
        """Turn an unusable ledger into the refusal of the server engine."""
        if self.problem is not None:
            raise UsageRefused(USAGE_UNAVAILABLE)
        try:
            yield
        except sqlite3.Error as exc:
            self._report(UNREADABLE)
            raise UsageRefused(USAGE_UNAVAILABLE) from exc

    # -- connection and schema ------------------------------------------------------------

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.path, timeout=15)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("PRAGMA journal_mode = WAL")
            conn.execute("PRAGMA synchronous = FULL")
        except sqlite3.Error:
            conn.close()
            raise
        return conn

    @contextmanager
    def _connection(self) -> Iterator[sqlite3.Connection]:
        conn = self._connect()
        try:
            with conn:
                yield conn
        finally:
            conn.close()

    def _migrate(self) -> None:
        with self._connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            conn.execute(
                "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)"
            )
            row = conn.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()
            version = int(row["value"]) if row is not None else BASELINE_SCHEMA_VERSION
            if version > SCHEMA_VERSION:
                raise NewerLedgerError(
                    f"{self.path.name} has schema version {version}; this version of Quiltor "
                    f"knows {SCHEMA_VERSION}."
                )
            for target, step in MIGRATIONS:
                if version < target:
                    step(conn)
                    version = target
            conn.execute(
                "INSERT OR REPLACE INTO meta(key, value) VALUES('schema_version', ?)",
                (str(version),),
            )

    def schema_version(self) -> int:
        with self._connection() as conn:
            row = conn.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()
        return int(row["value"])

    # -- reads -----------------------------------------------------------------------------

    @staticmethod
    def _totals(
        conn: sqlite3.Connection, owner_sub: str, host: str, windows: UsageWindows
    ) -> UsageTotals:
        row = conn.execute(
            f"""
            SELECT
              COALESCE(SUM(CASE WHEN owner_sub=? AND started_at>=? THEN {_COST} END), 0)
                AS user_day,
              COALESCE(SUM(CASE WHEN owner_sub=? AND started_at>=? THEN {_COST} END), 0)
                AS user_period,
              COALESCE(SUM(CASE WHEN host=? AND started_at>=? THEN {_COST} END), 0)
                AS host_period
            FROM usage_calls
            WHERE started_at >= ?
            """,  # noqa: S608 - the interpolated text is a constant expression
            (
                owner_sub,
                _stamp(windows.user_day_start),
                owner_sub,
                _stamp(windows.user_period_start),
                host,
                _stamp(windows.host_period_start),
                _stamp(
                    min(
                        windows.user_day_start,
                        windows.user_period_start,
                        windows.host_period_start,
                    )
                ),
            ),
        ).fetchone()
        return UsageTotals(
            user_day_micro=int(row["user_day"]),
            user_period_micro=int(row["user_period"]),
            host_period_micro=int(row["host_period"]),
        )

    def totals(self, owner_sub: str, host: str, windows: UsageWindows) -> UsageTotals:
        """The cost of the user's day, the user's period and the host's period."""
        with self._refusing(), self._connection() as conn:
            return self._totals(conn, owner_sub, host, windows)

    def user_totals(
        self, owner_sub: str, day_start: datetime, period_start: datetime
    ) -> tuple[int, int]:
        """The cost of one account's day and period, from its own rows only."""
        with self._refusing(), self._connection() as conn:
            row = conn.execute(
                f"""
                SELECT
                  COALESCE(SUM(CASE WHEN started_at>=? THEN {_COST} END), 0) AS user_day,
                  COALESCE(SUM(CASE WHEN started_at>=? THEN {_COST} END), 0) AS user_period
                FROM usage_calls INDEXED BY usage_calls_owner_started
                WHERE owner_sub=? AND started_at>=?
                """,  # noqa: S608 - the interpolated text is a constant expression
                (
                    _stamp(day_start),
                    _stamp(period_start),
                    owner_sub,
                    _stamp(min(day_start, period_start)),
                ),
            ).fetchone()
        return int(row["user_day"]), int(row["user_period"])

    # -- writes ----------------------------------------------------------------------------

    def reserve[R](
        self,
        *,
        owner_sub: str,
        host: str,
        job_id: str,
        call_no: int,
        model: str,
        held_micro: int,
        price_version: str,
        runner: str,
        windows: UsageWindows | None,
        admit: Callable[[UsageTotals], R | None],
    ) -> Reservation[R]:
        """Hold `held_micro` for one call, if `admit` lets the totals through.

        The sum, the decision and the insert are one `BEGIN IMMEDIATE` transaction: a second
        reservation waits for this one and then sees its hold. Without `windows` the call is
        only recorded: nothing is summed and `admit` is not asked.
        """
        if held_micro < 0:
            raise ValueError("held_micro must not be negative.")
        with self._refusing(), self._connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            totals = None
            if windows is not None:
                totals = self._totals(conn, owner_sub, host, windows)
                refusal = admit(totals)
                if refusal is not None:
                    conn.rollback()
                    return Reservation(call_id=None, refusal=refusal, totals=totals)
            if self.before_insert is not None:
                self.before_insert()
            cursor = conn.execute(
                """
                INSERT INTO usage_calls(
                  owner_sub, host, job_id, call_no, model, started_at, state,
                  held_micro, cost_micro, price_version, runner
                ) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)
                """,
                (
                    owner_sub,
                    host,
                    job_id,
                    call_no,
                    model,
                    _stamp(self._clock()),
                    held_micro,
                    held_micro,
                    price_version,
                    runner,
                ),
            )
            call_id = cursor.lastrowid
            assert call_id is not None  # noqa: S101 - type narrowing, not a runtime check
            return Reservation(call_id=call_id, refusal=None, totals=totals)

    def settle(
        self,
        call_id: int,
        tokens: UsageTokens | None,
        cost_micro: int,
        outcome: str,
    ) -> bool:
        """Settle an open call. False when the row is not open (settled, or abandoned)."""
        if outcome not in OUTCOMES:
            raise ValueError(f"Unknown outcome {outcome!r}.")
        if cost_micro < 0:
            raise ValueError("cost_micro must not be negative.")
        counts = (
            (None, None, None, None)
            if tokens is None
            else (
                tokens.input_tokens,
                tokens.output_tokens,
                tokens.cache_read_tokens,
                tokens.cache_write_tokens,
            )
        )
        if self.problem is not None:
            return False
        with self._connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            cursor = conn.execute(
                """
                UPDATE usage_calls
                SET state='settled', settled_at=?, input_tokens=?, output_tokens=?,
                    cache_read_tokens=?, cache_write_tokens=?, cost_micro=?, outcome=?
                WHERE id=? AND state='open'
                """,
                (_stamp(self._clock()), *counts, cost_micro, outcome, call_id),
            )
            return cursor.rowcount == 1

    _ABANDON = (
        "UPDATE usage_calls SET state='abandoned', settled_at=?, cost_micro=held_micro "
        "WHERE state='open' AND "
    )

    def _abandon(self, condition: str, runner: str) -> int:
        if self.problem is not None:
            return 0
        with self._connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            cursor = conn.execute(self._ABANDON + condition, (_stamp(self._clock()), runner))
            return cursor.rowcount

    def abandon_runner(self, runner: str) -> int:
        """Abandon the open calls of a runner that has ended; their hold stays their cost."""
        if not runner:
            return 0
        return self._abandon("runner=?", runner)

    def abandon_open(self, alive_runner: str) -> int:
        """Abandon every open call not held by `alive_runner`.

        Only for a process that runs alone on the data folder: a neighbour's calls in flight
        would be abandoned too. Beside a neighbour use `abandon_runner` for ended runners.
        """
        return self._abandon("runner!=?", alive_runner)

    def fold(
        self,
        before_period_start: datetime,
        keep_totals_months: int,
        now: datetime,
        period_start_of: Callable[[datetime], datetime],
    ) -> FoldResult:
        """Fold old detail rows into period totals, and delete totals past their keep.

        Rows that started before `before_period_start` (the start of the previous period)
        and are no longer open are added to the total of their period, as
        `period_start_of(started_at)` names it, and deleted. Totals of periods before the
        period that holds the moment `keep_totals_months` months before `now` are deleted.
        """
        if keep_totals_months < 1:
            raise ValueError("keep_totals_months must be at least 1.")
        if self.problem is not None:
            return FoldResult(folded_calls=0, deleted_totals=0)
        cutoff = _stamp(before_period_start)
        folded = 0
        while True:
            moved = self._fold_batch(cutoff, period_start_of)
            folded += moved
            if moved < FOLD_BATCH_ROWS:
                break
        months = min(keep_totals_months, MAX_KEEP_TOTALS_MONTHS)
        with self._connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            deleted = conn.execute(
                "DELETE FROM usage_periods WHERE period_start < ?",
                (_stamp(period_start_of(_months_before(now, months))),),
            ).rowcount
        return FoldResult(folded_calls=folded, deleted_totals=deleted)

    def _fold_batch(self, cutoff: str, period_start_of: Callable[[datetime], datetime]) -> int:
        """Move the oldest `FOLD_BATCH_ROWS` rows before `cutoff` into the totals, in one
        transaction: a row is either still a detail row or counted in its total."""
        with self._connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            rows = conn.execute(
                """
                SELECT id, owner_sub, host, model, started_at, cost_micro, input_tokens,
                       output_tokens, cache_read_tokens, cache_write_tokens
                FROM usage_calls
                WHERE started_at < ? AND state != 'open'
                ORDER BY started_at
                LIMIT ?
                """,
                (cutoff, FOLD_BATCH_ROWS),
            ).fetchall()
            sums: dict[tuple[str, str, str, str], list[int]] = {}
            for row in rows:
                period = _stamp(period_start_of(_parse(row["started_at"])))
                key = (period, row["owner_sub"], row["host"], row["model"])
                total = sums.setdefault(key, [0, 0, 0, 0, 0, 0])
                total[0] += row["cost_micro"]
                total[1] += row["input_tokens"] or 0
                total[2] += row["output_tokens"] or 0
                total[3] += row["cache_read_tokens"] or 0
                total[4] += row["cache_write_tokens"] or 0
                total[5] += 1
            conn.executemany(
                """
                INSERT INTO usage_periods(
                  period_start, owner_sub, host, model, cost_micro, input_tokens,
                  output_tokens, cache_read_tokens, cache_write_tokens, calls
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(period_start, owner_sub, host, model) DO UPDATE SET
                  cost_micro = cost_micro + excluded.cost_micro,
                  input_tokens = input_tokens + excluded.input_tokens,
                  output_tokens = output_tokens + excluded.output_tokens,
                  cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
                  cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
                  calls = calls + excluded.calls
                """,
                [(*key, *total) for key, total in sums.items()],
            )
            conn.executemany("DELETE FROM usage_calls WHERE id=?", [(row["id"],) for row in rows])
        return len(rows)


__all__ = [
    "ABANDONED",
    "BASELINE_SCHEMA_VERSION",
    "FILE_NAME",
    "FOLD_BATCH_ROWS",
    "MAX_KEEP_TOTALS_MONTHS",
    "MIGRATIONS",
    "NEWER_VERSION",
    "OPEN",
    "OUTCOMES",
    "SCHEMA_VERSION",
    "SETTLED",
    "UNREADABLE",
    "AssistantUsageLedger",
    "FoldResult",
    "NewerLedgerError",
    "Reservation",
    "UsageTotals",
    "UsageWindows",
    "connect_read_only",
    "ledger_path",
]
