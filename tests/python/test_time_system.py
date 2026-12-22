import unittest
from collections.abc import Mapping
from typing import Any

import _isolation  # noqa: F401

from quiltor.domain.story_world.time_system import (
    CalendarDate,
    time_to_calendar_date,
)


def _projected(time: int, system: Mapping[str, Any]) -> CalendarDate:
    projected = time_to_calendar_date(time, system)
    assert projected is not None, f"no calendar date for time {time}"
    return projected


class TimeSystemTest(unittest.TestCase):
    def gregorian(self):
        return {
            "kind": "gregorian",
            "unit": "day",
            "epochTime": 0,
            "epochYear": 2026,
            "epochMonth": 8,
            "epochDay": 18,
        }

    def custom(self):
        return {
            "kind": "custom",
            "unit": "day",
            "epochTime": 0,
            "epochYear": 417,
            "epochMonth": 1,
            "epochDay": 2,
            "epochWeekday": 1,
            "eraAbbreviation": "AF",
            "displayFormat": "{weekdayShortName} {day} {monthName}, {year} {era}",
            "months": [
                {"name": "Frostfall", "shortName": "Frost", "dayCount": 3},
                {"name": "Ember", "shortName": "Emb", "dayCount": 2},
            ],
            "weekdays": [
                {"name": "Firstday", "shortName": "First"},
                {"name": "Secondday", "shortName": "Second"},
                {"name": "Thirdday", "shortName": "Third"},
            ],
        }

    def test_gregorian_epoch_projects_both_directions(self):
        system = self.gregorian()
        projected = _projected(4, system)
        self.assertEqual(
            (projected.year, projected.month, projected.day, projected.weekday),
            (2026, 8, 22, 5),
        )
        before = _projected(-1, system)
        self.assertEqual((before.year, before.month, before.day), (2026, 8, 17))

    def test_custom_calendar_rolls_month_year_and_negative_time(self):
        system = self.custom()
        self.assertEqual(
            _projected(2, system),
            CalendarDate(417, 2, 1, 0, "Ember", "Emb", "Firstday", "First"),
        )
        self.assertEqual(_projected(4, system).year, 418)
        before = _projected(-2, system)
        self.assertEqual((before.year, before.month, before.day), (416, 2, 2))

    def test_calendar_projection_rejects_abstract_units(self):
        with self.assertRaises(ValueError):
            time_to_calendar_date(0, {**self.gregorian(), "unit": "abstract"})


if __name__ == "__main__":
    unittest.main()
