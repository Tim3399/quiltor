"""T-489: one rule for the days the garden has grown on, shared with the client."""

import json
import unittest
from datetime import date, timedelta
from pathlib import Path

import _isolation  # noqa: F401

from quiltor.domain.json_values import as_object
from quiltor.domain.manuscript.writing_days import (
    DEFAULT_GARDEN_MINIMUM,
    counted_days,
    joined_writing,
)

FIXTURE = Path(__file__).parents[2] / "contracts" / "fixtures" / "writing-garden.v1.json"
SHARED = json.loads(FIXTURE.read_text(encoding="utf-8"))


class WritingGardenTests(unittest.TestCase):
    def test_every_vector_counts_as_the_client_counts_it(self):
        self.assertEqual(SHARED["defaultMinimum"], DEFAULT_GARDEN_MINIMUM)
        for vector in SHARED["vectors"]:
            with self.subTest(vector["name"]):
                counted = counted_days(vector["writingDays"], vector["writingGarden"])
                self.assertEqual(sorted(counted), vector["counted"])

    def test_a_counted_day_that_no_longer_fits_among_the_days_is_kept(self):
        first = date(2010, 1, 1)
        days = {str(first + timedelta(days=step)): 0 for step in range(4_000)}
        days["2010-01-01"] = 100
        joined = joined_writing({"writingDays": {"2026-03-01": 9}}, {"writingDays": days})
        self.assertEqual(min(as_object(joined["writingDays"]) or {}), "2010-01-02")
        self.assertEqual(joined["writingGarden"], {"keptDays": ["2010-01-01"]})

    def test_what_a_later_version_wrote_into_either_garden_stays(self):
        joined = joined_writing(
            {"writingGarden": {"both": "present", "here": 1}},
            {"writingGarden": {"both": "restored", "there": 2}},
        )
        self.assertEqual(joined["writingGarden"], {"both": "present", "here": 1, "there": 2})

    def test_the_newest_4000_kept_days_stay(self):
        days = [str(date(2010, 1, 1) + timedelta(days=step)) for step in range(4_001)]
        joined = joined_writing(
            {"writingGarden": {"keptDays": days[1:]}}, {"writingGarden": {"keptDays": days[:1]}}
        )
        self.assertEqual(joined["writingGarden"], {"keptDays": days[1:]})


if __name__ == "__main__":
    unittest.main()
