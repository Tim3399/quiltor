"""Pure projections for Quiltor's canonical signed timeline."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from datetime import date, timedelta

from quiltor.domain.json_values import as_array, as_object

MAX_SAFE_INTEGER = 9_007_199_254_740_991


@dataclass(frozen=True)
class CalendarDate:
    year: int
    month: int
    day: int
    weekday: int | None = None
    month_name: str = ""
    month_short_name: str = ""
    weekday_name: str = ""
    weekday_short_name: str = ""


@dataclass(frozen=True)
class _Month:
    day_count: int
    name: str
    short_name: str


def _integer(system: Mapping[str, object], key: str, default: int) -> int:
    value = system.get(key, default)
    if type(value) is not int:
        raise ValueError(f"{key} must be an integer.")
    if abs(value) > MAX_SAFE_INTEGER:
        raise ValueError(f"{key} exceeds the safe integer range.")
    return value


def _months(system: Mapping[str, object]) -> list[_Month]:
    rows = as_array(system.get("months", []))
    months: list[_Month] = []
    for row in rows or []:
        month = as_object(row)
        day_count = month.get("dayCount") if month is not None else None
        if month is None or type(day_count) is not int or day_count <= 0:
            months = []
            break
        months.append(
            _Month(day_count, str(month.get("name", "")), str(month.get("shortName", "")))
        )
    if not months:
        raise ValueError("A custom calendar needs months with positive dayCount.")
    return months


def _ordinal(year: int, month: int, day: int, months: list[_Month]) -> int:
    if month < 1 or month > len(months):
        raise ValueError("Month is outside the custom calendar.")
    if day < 1 or day > months[month - 1].day_count:
        raise ValueError("Day is outside the custom month.")
    year_length = sum(item.day_count for item in months)
    return (year - 1) * year_length + sum(item.day_count for item in months[: month - 1]) + day - 1


def time_to_calendar_date(time_value: int, system: Mapping[str, object]) -> CalendarDate | None:
    if type(time_value) is not int:
        raise TypeError("Canonical time must be an integer.")
    if abs(time_value) > MAX_SAFE_INTEGER:
        raise ValueError("Canonical time exceeds the safe integer range.")
    kind = system.get("kind", "relative")
    if kind == "relative":
        return None
    if system.get("unit", "day") != "day":
        raise ValueError("Calendar projections require day units.")
    epoch_time = _integer(system, "epochTime", 0)
    epoch = (
        _integer(system, "epochYear", 1),
        _integer(system, "epochMonth", 1),
        _integer(system, "epochDay", 1),
    )
    delta = time_value - epoch_time
    if kind == "gregorian":
        try:
            projected = date(*epoch) + timedelta(days=delta)
        except (OverflowError, ValueError) as exc:
            raise ValueError("Gregorian date is outside the supported range.") from exc
        return CalendarDate(
            projected.year,
            projected.month,
            projected.day,
            projected.weekday(),
            projected.strftime("%B"),
            projected.strftime("%b"),
            projected.strftime("%A"),
            projected.strftime("%a"),
        )
    if kind != "custom":
        raise ValueError(f"Unknown time system kind: {kind}")
    months = _months(system)
    ordinal = _ordinal(*epoch, months) + delta
    year_length = sum(month.day_count for month in months)
    year_offset, day_of_year = divmod(ordinal, year_length)
    month_index = 0
    while day_of_year >= months[month_index].day_count:
        day_of_year -= months[month_index].day_count
        month_index += 1
    weekdays = as_array(system.get("weekdays", [])) or []
    epoch_weekday = _integer(system, "epochWeekday", 0)
    weekday = (epoch_weekday + delta) % len(weekdays) if weekdays else None
    month_item = months[month_index]
    weekday_item = (as_object(weekdays[weekday]) or {}) if weekday is not None else {}
    return CalendarDate(
        year_offset + 1,
        month_index + 1,
        day_of_year + 1,
        weekday,
        month_item.name,
        month_item.short_name,
        str(weekday_item.get("name", "")),
        str(weekday_item.get("shortName", "")),
    )
