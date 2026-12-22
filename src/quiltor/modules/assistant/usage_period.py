"""The periods of the usage limits (T-584, D-584-c; A-10 3.1).

The user day is the UTC day. The period starts at 00:00 UTC on the anchor day of the limits
file (1 to 28, so every month has it) and ends at the next one; without a limits file the
anchor day is 1. `period_bounds` is the one function the windows, `resetAt` and the fold use.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

#: The anchor day without a limits file (T-584 p3, F-584-11).
DEFAULT_ANCHOR_DAY = 1
#: The last anchor day every month has.
MAX_ANCHOR_DAY = 28


def day_bounds(moment: datetime) -> tuple[datetime, datetime]:
    """The UTC day that holds `moment`: its start, and the start of the next."""
    start = moment.astimezone(UTC).replace(hour=0, minute=0, second=0, microsecond=0)
    return start, start + timedelta(days=1)


def _shift_month(year: int, month: int, by: int) -> tuple[int, int]:
    index = year * 12 + (month - 1) + by
    return index // 12, index % 12 + 1


def period_bounds(moment: datetime, anchor_day: int) -> tuple[datetime, datetime]:
    """The period that holds `moment`: its start and its end (the next period's start), UTC."""
    if not 1 <= anchor_day <= MAX_ANCHOR_DAY:
        raise ValueError(f"anchor_day must be between 1 and {MAX_ANCHOR_DAY}.")
    utc = moment.astimezone(UTC)
    year, month = (
        (utc.year, utc.month) if utc.day >= anchor_day else _shift_month(utc.year, utc.month, -1)
    )
    start = datetime(year, month, anchor_day, tzinfo=UTC)
    end_year, end_month = _shift_month(year, month, 1)
    return start, datetime(end_year, end_month, anchor_day, tzinfo=UTC)


def reset_text(moment: datetime) -> str:
    """`resetAt` on the wire: an ISO 8601 UTC instant ending in `Z`."""
    return moment.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


__all__ = ["DEFAULT_ANCHOR_DAY", "MAX_ANCHOR_DAY", "day_bounds", "period_bounds", "reset_text"]
