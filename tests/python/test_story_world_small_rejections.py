"""Characterises rejection branches of the small story-world modules before typing them (T-19 P3)."""

from __future__ import annotations

import json
import unittest
from copy import deepcopy
from pathlib import Path
from typing import Any

import _isolation  # noqa: F401

from quiltor.domain.story_world.entity_resolution import normalize_entity_name, resolve_entity
from quiltor.domain.story_world.profile import normalize_profile
from quiltor.domain.story_world.time_system import (
    MAX_SAFE_INTEGER,
    time_to_calendar_date,
)
from quiltor.domain.story_world.world_state import WorldStateError, state_at
from tests.python.narrowing import present

FIXTURE = json.loads(
    (Path(__file__).parents[2] / "contracts/fixtures/story-world/world-state.v1.json").read_text(
        encoding="utf-8"
    )
)


class EntityResolutionRejectionTests(unittest.TestCase):
    def test_a_non_string_name_normalizes_to_nothing(self) -> None:
        for value in (None, 5, ["Anna"], b"Anna"):
            with self.subTest(value=value):
                self.assertEqual(normalize_entity_name(value), "")

    def test_a_mention_that_matches_no_node_is_not_found(self) -> None:
        figures = {"nodes": [{"id": "anna", "name": "Anna"}], "edges": []}
        result = resolve_entity(figures, "Zacharias")
        self.assertEqual(result.status, "not_found")
        self.assertIsNone(result.resolved_id)
        self.assertEqual(result.candidates, [])

    def test_nodes_and_edges_that_are_not_lists_resolve_nothing(self) -> None:
        for figures in ({"nodes": "anna"}, {"nodes": {"anna": 1}}, {}, {"nodes": [5, None]}):
            with self.subTest(figures=figures):
                self.assertEqual(resolve_entity(figures, "anna").status, "not_found")
        malformed_edges = {"nodes": [{"id": "anna", "name": "Anna"}], "edges": "x"}
        self.assertEqual(resolve_entity(malformed_edges, "Anna").resolved_id, "anna")

    def test_a_mention_without_letters_is_not_found(self) -> None:
        figures = {"nodes": [{"id": "anna", "name": "Anna"}]}
        self.assertEqual(resolve_entity(figures, "  --  ").status, "not_found")


class ProfileProjectionTests(unittest.TestCase):
    def test_a_non_string_legacy_value_is_kept_beside_the_empty_projection(self) -> None:
        self.assertEqual(normalize_profile({"alter": 5}, "o"), {"alter": 5, "fields": []})

    def test_extra_that_is_not_a_list_is_kept_untouched(self) -> None:
        self.assertEqual(normalize_profile({"extra": "x"}, "o"), {"extra": "x", "fields": []})

    def test_a_malformed_extra_row_keeps_the_whole_list_and_stops_projecting(self) -> None:
        extras = [{"k": "a", "v": "b"}, 5, {"k": "c", "v": "d"}]
        result = normalize_profile({"extra": extras}, "o")
        self.assertEqual(result["extra"], extras)
        self.assertEqual(
            result["fields"], [{"id": "profile-field:o:extra:0", "key": "a", "value": "b"}]
        )

    def test_an_extra_row_with_non_string_parts_keeps_the_list(self) -> None:
        for row in ({"k": 1, "v": "x"}, {"k": "a", "v": 2}, {"k": "a"}):
            with self.subTest(row=row):
                result = normalize_profile({"extra": [row]}, "o")
                self.assertEqual(result["extra"], [row])
                self.assertEqual(result["fields"], [])

    def test_valid_extra_rows_become_fields_and_keep_their_other_keys(self) -> None:
        result = normalize_profile({"extra": [{"k": "a", "v": "b", "note": "n"}]}, "o")
        self.assertNotIn("extra", result)
        self.assertEqual(
            result["fields"],
            [{"note": "n", "id": "profile-field:o:extra:0", "key": "a", "value": "b"}],
        )

    def test_legacy_values_project_with_their_labels_and_empty_ones_vanish(self) -> None:
        result = normalize_profile({"alter": "40", "rolle": ""}, "o")
        self.assertEqual(
            result["fields"],
            [{"id": "profile-field:o:legacy:alter", "key": "Alter", "value": "40"}],
        )

    def test_present_fields_win_and_only_invalid_leftovers_survive(self) -> None:
        source: dict[str, Any] = {
            "fields": [{"id": "f", "key": "k", "value": "v"}],
            "alter": "40",
            "rolle": 7,
            "extra": [{"k": "a", "v": "b"}],
        }
        result = normalize_profile(source, "o")
        self.assertEqual(result, {"fields": source["fields"], "rolle": 7})
        source["extra"] = [5]
        self.assertEqual(normalize_profile(source, "o")["extra"], [5])
        source["extra"] = "x"
        self.assertEqual(normalize_profile(source, "o")["extra"], "x")

    def test_the_source_profile_is_never_mutated(self) -> None:
        source = {"extra": [{"k": "a", "v": "b"}], "alter": 5}
        before = deepcopy(source)
        normalize_profile(source, "o")
        self.assertEqual(source, before)


class WorldStateRejectionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.figures = deepcopy(FIXTURE["figures"])

    def test_an_unknown_moment_is_named(self) -> None:
        with self.assertRaises(WorldStateError) as caught:
            state_at(self.figures, "nowhere")
        self.assertEqual(str(caught.exception), "Unknown timeline moment: 'nowhere'.")

    def test_an_invalid_aggregate_is_refused_before_projection(self) -> None:
        self.figures["timeline"][0]["position"] = "first"
        with self.assertRaises(WorldStateError) as caught:
            state_at(self.figures, self.figures["timeline"][0]["id"])
        self.assertEqual(
            str(caught.exception), "Invalid figure state or dangling temporal reference."
        )


def _gregorian(**extra: Any) -> dict[str, Any]:
    return {"kind": "gregorian", "unit": "day", "epochTime": 0, **extra}


def _custom(**extra: Any) -> dict[str, Any]:
    return {
        "kind": "custom",
        "unit": "day",
        "months": [
            {"name": "Aster", "shortName": "Ast", "dayCount": 10},
            {"name": "Bram", "dayCount": 20},
        ],
        **extra,
    }


class TimeSystemRejectionTests(unittest.TestCase):
    def assertRaisesMessage(
        self, error: type[Exception], message: str, call: Any, *args: Any
    ) -> None:
        with self.assertRaises(error) as caught:
            call(*args)
        self.assertEqual(str(caught.exception), message)

    def test_epoch_fields_must_be_safe_integers(self) -> None:
        self.assertRaisesMessage(
            ValueError,
            "epochYear must be an integer.",
            time_to_calendar_date,
            0,
            _gregorian(epochYear="1"),
        )
        self.assertRaisesMessage(
            ValueError,
            "epochYear exceeds the safe integer range.",
            time_to_calendar_date,
            0,
            _gregorian(epochYear=MAX_SAFE_INTEGER + 1),
        )

    def test_time_must_be_a_safe_integer(self) -> None:
        self.assertRaisesMessage(
            TypeError,
            "Canonical time must be an integer.",
            time_to_calendar_date,
            1.5,
            _gregorian(),
        )
        self.assertRaisesMessage(
            ValueError,
            "Canonical time exceeds the safe integer range.",
            time_to_calendar_date,
            MAX_SAFE_INTEGER + 1,
            _gregorian(),
        )

    def test_relative_time_has_no_calendar_date(self) -> None:
        self.assertIsNone(time_to_calendar_date(5, {"kind": "relative"}))
        self.assertIsNone(time_to_calendar_date(5, {}))

    def test_gregorian_projection_outside_the_supported_range_is_refused(self) -> None:
        self.assertRaisesMessage(
            ValueError,
            "Gregorian date is outside the supported range.",
            time_to_calendar_date,
            10**15,
            _gregorian(),
        )

    def test_unknown_kinds_and_units_are_refused(self) -> None:
        self.assertRaisesMessage(
            ValueError,
            "Unknown time system kind: lunar",
            time_to_calendar_date,
            0,
            {"kind": "lunar"},
        )
        hourly = _gregorian(unit="hour")
        self.assertRaisesMessage(
            ValueError, "Calendar projections require day units.", time_to_calendar_date, 0, hourly
        )

    def test_a_custom_calendar_needs_months_with_positive_day_counts(self) -> None:
        message = "A custom calendar needs months with positive dayCount."
        for months in (
            [],
            "x",
            [5],
            [{"dayCount": 0}],
            [{"dayCount": -3}],
            [{"dayCount": "3"}],
            [{"dayCount": True}],
            [{"name": "ok", "dayCount": 3}, {"name": "no"}],
        ):
            with self.subTest(months=months):
                self.assertRaisesMessage(
                    ValueError, message, time_to_calendar_date, 0, _custom(months=months)
                )

    def test_a_custom_epoch_outside_the_calendar_is_refused(self) -> None:
        for epoch, message in (
            ({"epochMonth": 0}, "Month is outside the custom calendar."),
            ({"epochMonth": 3}, "Month is outside the custom calendar."),
            ({"epochDay": 0}, "Day is outside the custom month."),
            ({"epochDay": 11}, "Day is outside the custom month."),
        ):
            with self.subTest(epoch=epoch):
                self.assertRaisesMessage(
                    ValueError, message, time_to_calendar_date, 0, _custom(**epoch)
                )

    def test_a_custom_epoch_in_a_later_month_counts_the_months_before_it(self) -> None:
        projected = present(time_to_calendar_date(0, _custom(epochMonth=2, epochDay=3)))
        self.assertEqual(
            (projected.year, projected.month, projected.day, projected.weekday), (1, 2, 3, None)
        )

    def test_the_weekday_advances_from_the_epoch_weekday(self) -> None:
        system = _custom(
            epochWeekday=1,
            weekdays=[{"name": "Erst"}, {"name": "Zweit"}, {"name": "Dritt", "shortName": "Dr"}],
        )
        projected = present(time_to_calendar_date(1, system))
        self.assertEqual(
            (projected.weekday, projected.weekday_name, projected.weekday_short_name),
            (2, "Dritt", "Dr"),
        )


if __name__ == "__main__":
    unittest.main()
