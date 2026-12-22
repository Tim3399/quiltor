"""The operator report of the usage ledger (T-584, part g; A-10 3.4).

One read of `assistant-usage.sqlite3` through a `mode=ro` connection, so the report never
writes and never waits for the server's write transactions (the ledger runs in WAL mode). It
sums the detail rows of `usage_calls`; the running period is never folded, so `usage_periods`
holds nothing of it. Open calls count with their hold, as they do for the limits.

What it shows, for the period that holds `now` (anchor day of the limits file, else 1):

* the top users of the period by cost;
* today's total (the UTC day);
* the period's total per model, with the token classes;
* each account's share of its month limit, accounts above 50 percent marked (D-711);
* a warning when cost of the period stands under another `host` label than the limits file
  names: the host limits count only the rows of the current label (F-584s1-4).

Money is the operator's: dollars with two decimals. Owner subs are printed as stored; the
ledger holds no prompt content.
"""

from __future__ import annotations

import sqlite3
from contextlib import closing
from dataclasses import dataclass
from datetime import UTC, datetime
from decimal import ROUND_HALF_UP, Decimal
from pathlib import Path

from quiltor.infrastructure.persistence.assistant_usage import _stamp, connect_read_only
from quiltor.modules.assistant.usage_limits import UsageLimits
from quiltor.modules.assistant.usage_period import DEFAULT_ANCHOR_DAY, day_bounds, period_bounds

#: The month share above which an account is marked (D-711: "above 50 percent").
MARK_ABOVE = Decimal("0.5")


@dataclass(frozen=True)
class UserUsage:
    owner_sub: str
    calls: int
    cost_micro: int


@dataclass(frozen=True)
class ModelUsage:
    model: str
    calls: int
    input_tokens: int
    output_tokens: int
    cache_read_tokens: int
    cache_write_tokens: int
    cost_micro: int


@dataclass(frozen=True)
class AccountShare:
    owner_sub: str
    cost_micro: int
    month_micro: int
    blocked: bool

    @property
    def marked(self) -> bool:
        """Above half of the month limit; with a limit of 0, as soon as anything was spent."""
        if self.month_micro == 0:
            return self.cost_micro > 0
        return Decimal(self.cost_micro) / Decimal(self.month_micro) > MARK_ABOVE


@dataclass(frozen=True)
class UsageReport:
    ledger: Path
    now: datetime
    period_start: datetime
    period_end: datetime
    anchor_day: int
    host: str | None
    today_calls: int
    today_cost_micro: int
    top_users: tuple[UserUsage, ...]
    models: tuple[ModelUsage, ...]
    shares: tuple[AccountShare, ...] | None  # None: no limits file
    #: Cost of the period under other host labels than the limits file's: label, micro-dollars.
    other_hosts: tuple[tuple[str, int], ...] = ()


def build_report(
    ledger: Path, limits: UsageLimits | None, now: datetime, top: int = 10
) -> UsageReport:
    """Read the ledger at `ledger` once, read-only."""
    anchor_day = limits.period_anchor_day if limits is not None else DEFAULT_ANCHOR_DAY
    period_start, period_end = period_bounds(now, anchor_day)
    day_start, _ = day_bounds(now)
    since = _stamp(period_start)
    with closing(connect_read_only(ledger)) as conn:
        today = conn.execute(
            "SELECT COUNT(*), COALESCE(SUM(cost_micro), 0) FROM usage_calls WHERE started_at >= ?",
            (_stamp(day_start),),
        ).fetchone()
        users = [
            UserUsage(row["owner_sub"], row["calls"], row["cost"])
            for row in _rows(
                conn,
                """
                SELECT owner_sub, COUNT(*) AS calls, SUM(cost_micro) AS cost
                FROM usage_calls WHERE started_at >= ?
                GROUP BY owner_sub ORDER BY cost DESC, owner_sub
                """,
                since,
            )
        ]
        models = tuple(
            ModelUsage(
                row["model"],
                row["calls"],
                row["input"],
                row["output"],
                row["cache_read"],
                row["cache_write"],
                row["cost"],
            )
            for row in _rows(
                conn,
                """
                SELECT model, COUNT(*) AS calls,
                       COALESCE(SUM(input_tokens), 0) AS input,
                       COALESCE(SUM(output_tokens), 0) AS output,
                       COALESCE(SUM(cache_read_tokens), 0) AS cache_read,
                       COALESCE(SUM(cache_write_tokens), 0) AS cache_write,
                       SUM(cost_micro) AS cost
                FROM usage_calls WHERE started_at >= ?
                GROUP BY model ORDER BY cost DESC, model
                """,
                since,
            )
        )
        hosts = _rows(
            conn,
            """
            SELECT host, SUM(cost_micro) AS cost
            FROM usage_calls WHERE started_at >= ?
            GROUP BY host HAVING cost > 0 ORDER BY host
            """,
            since,
        )
    shares = None
    other_hosts: tuple[tuple[str, int], ...] = ()
    if limits is not None:
        other_hosts = tuple(
            (row["host"], row["cost"]) for row in hosts if row["host"] != limits.host
        )
        shares = tuple(
            sorted(
                (
                    AccountShare(
                        user.owner_sub,
                        user.cost_micro,
                        limits.limits_for(user.owner_sub).month_micro,
                        limits.limits_for(user.owner_sub).blocked,
                    )
                    for user in users
                ),
                key=lambda share: (not share.marked, -share.cost_micro, share.owner_sub),
            )
        )
    return UsageReport(
        ledger=ledger,
        now=now,
        period_start=period_start,
        period_end=period_end,
        anchor_day=anchor_day,
        host=limits.host if limits is not None else None,
        today_calls=today[0],
        today_cost_micro=today[1],
        top_users=tuple(users[: max(top, 0)]),
        models=models,
        shares=shares,
        other_hosts=other_hosts,
    )


def _rows(conn: sqlite3.Connection, sql: str, since: str) -> list[sqlite3.Row]:
    return conn.execute(sql, (since,)).fetchall()


def dollars(micro: int) -> str:
    """Micro-dollars as `$1.23`, rounded half up to the cent."""
    amount = (Decimal(micro) / 1_000_000).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    return f"${amount}"


def _percent(share: AccountShare) -> str:
    if share.blocked:
        return "blocked"
    if share.month_micro == 0:
        return "limit 0"
    value = (Decimal(share.cost_micro) * 100 / Decimal(share.month_micro)).quantize(
        Decimal("0.1"), rounding=ROUND_HALF_UP
    )
    return f"{value} %"


def _table(header: tuple[str, ...], rows: list[tuple[str, ...]], left: int = 1) -> list[str]:
    """Columns two spaces apart: the first `left` aligned left, the numbers right."""
    widths = [max(len(cell) for cell in column) for column in zip(header, *rows, strict=True)]
    return [
        "  "
        + "  ".join(
            cell.ljust(width) if index < left else cell.rjust(width)
            for index, (cell, width) in enumerate(zip(cells, widths, strict=True))
        ).rstrip()
        for cells in (header, *rows)
    ]


def _day(moment: datetime) -> str:
    return moment.astimezone(UTC).strftime("%Y-%m-%d")


def format_report(report: UsageReport) -> str:
    lines = [
        f"Usage report of {report.ledger}",
        f"Now: {report.now.astimezone(UTC).strftime('%Y-%m-%dT%H:%M:%SZ')}"
        + (f"   Host: {report.host}" if report.host is not None else ""),
        f"Period: {_day(report.period_start)} to {_day(report.period_end)} "
        f"(00:00 UTC, anchor day {report.anchor_day}). Open calls count with their hold.",
        *(
            f"Warning: {dollars(cost)} of this period is recorded under the host label "
            f"{label!r} and does not count towards the limits of host {report.host!r}."
            for label, cost in report.other_hosts
        ),
        "",
        f"Today ({_day(report.now)} UTC): {dollars(report.today_cost_micro)} "
        f"in {report.today_calls} calls",
        "",
        "Top users of the period by cost:",
    ]
    if report.top_users:
        lines += _table(
            ("account", "calls", "cost"),
            [(u.owner_sub, str(u.calls), dollars(u.cost_micro)) for u in report.top_users],
        )
    else:
        lines.append("  no calls in this period")
    lines += ["", "Period per model:"]
    if report.models:
        lines += _table(
            ("model", "calls", "input", "output", "cache read", "cache write", "cost"),
            [
                (
                    m.model,
                    str(m.calls),
                    str(m.input_tokens),
                    str(m.output_tokens),
                    str(m.cache_read_tokens),
                    str(m.cache_write_tokens),
                    dollars(m.cost_micro),
                )
                for m in report.models
            ],
        )
    else:
        lines.append("  no calls in this period")
    lines += ["", "Month limit per account (* = above 50 %):"]
    if report.shares is None:
        lines.append("  no limits file, so no month limit applies")
    elif report.shares:
        lines += _table(
            ("", "account", "used", "limit", "share"),
            [
                (
                    "*" if s.marked else "",
                    s.owner_sub,
                    dollars(s.cost_micro),
                    dollars(s.month_micro),
                    _percent(s),
                )
                for s in report.shares
            ],
            left=2,
        )
    else:
        lines.append("  no calls in this period")
    return "\n".join(lines) + "\n"


__all__ = [
    "MARK_ABOVE",
    "AccountShare",
    "ModelUsage",
    "UsageReport",
    "UserUsage",
    "build_report",
    "dollars",
    "format_report",
]
