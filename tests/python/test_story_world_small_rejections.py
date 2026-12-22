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
from quiltor.domain.story_world.world_state import WorldStateError, state_at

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


if __name__ == "__main__":
    unittest.main()
