"""The usage limits of a hosted deployment: windows, the two thresholds, blocks (T-584, D-584-c).

The windows are the UTC day and the period of the anchor day (`usage_period`).

Thresholds (A-10 3.2), compared with the totals of the ledger, open calls counted with their
hold; the hold of the call being admitted is not part of the totals:

    scope         new job refused at     running job stopped at
    user, day     day limit              day limit + overrun allowance
    user, month   month limit            month limit + overrun allowance
    host, month   admission limit        hard limit

A total at or above the threshold refuses, so a limit of 0 refuses at once.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from quiltor.modules.assistant.usage_meter import (
    ACCOUNT_BLOCKED,
    BUDGET_EXHAUSTED,
    QUOTA_EXCEEDED,
    LimitsSource,
    UsageRefused,
)
from quiltor.modules.assistant.usage_period import (
    DEFAULT_ANCHOR_DAY,
    day_bounds,
    period_bounds,
    reset_text,
)


@dataclass(frozen=True)
class _Window:
    day_start: datetime
    day_end: datetime
    period_start: datetime
    period_end: datetime


class LimitsPolicy:
    """The admission point of a hosted deployment, with the limits of the limits file.

    `windows` and `admit` are the `UsagePolicy` protocol of `usage_meter`; the anchor day is
    read from the limits source on every call, so a changed file takes effect at once.
    """

    def __init__(
        self,
        limits: LimitsSource,
        windows: Callable[[datetime, datetime, datetime], Any],
        clock: Callable[[], datetime] | None = None,
    ) -> None:
        # `windows` builds the ledger's window object (part a's UsageWindows) from the three
        # starts: the modules layer may not import the infrastructure.
        self._limits = limits
        self._windows = windows
        self._clock = clock or (lambda: datetime.now(UTC))

    def _anchor_day(self) -> int:
        anchor = getattr(self._limits.current(), "anchor_day", None)
        return anchor if isinstance(anchor, int) else DEFAULT_ANCHOR_DAY

    def _window(self, now: datetime, anchor_day: int) -> _Window:
        day_start, day_end = day_bounds(now)
        period_start, period_end = period_bounds(now, anchor_day)
        return _Window(day_start, day_end, period_start, period_end)

    def windows(self, now: datetime) -> Any:
        window = self._window(now, self._anchor_day())
        return self._windows(window.day_start, window.period_start, window.period_start)

    def admit(self, owner_sub: str, totals: Any, limits: Any, in_job: bool) -> UsageRefused | None:
        account = limits.limits_for(owner_sub)
        host = limits.host_limits()
        if account is None or host is None:
            return None  # no limits file: recorded, not limited
        if account.blocked:
            return UsageRefused(ACCOUNT_BLOCKED)
        window = self._window(self._clock(), limits.anchor_day)
        allowance = account.overrun_allowance_micro if in_job else 0
        if totals.user_period_micro >= account.month_micro + allowance:
            return UsageRefused(
                QUOTA_EXCEEDED, {"scope": "month", "resetAt": reset_text(window.period_end)}
            )
        host_limit = host.hard_micro if in_job else host.admission_micro
        if totals.host_period_micro >= host_limit:
            return UsageRefused(BUDGET_EXHAUSTED, {"resetAt": reset_text(window.period_end)})
        if totals.user_day_micro >= account.day_micro + allowance:
            return UsageRefused(
                QUOTA_EXCEEDED, {"scope": "day", "resetAt": reset_text(window.day_end)}
            )
        return None


__all__ = ["LimitsPolicy"]
