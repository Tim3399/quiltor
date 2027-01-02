import ast
import copy
import importlib.util
import json
import unittest
from pathlib import Path
from typing import cast

import _isolation  # noqa: F401

from quiltor.application.story_world import StoryWorldReadTools
from quiltor.application.story_world.read_tools import read_tool_catalog
from quiltor.infrastructure.inference.token_cache import BoundedTokenCountCache
from quiltor.modules.assistant import AssistantRuntime
from quiltor.modules.assistant.jobs import classify_assistant_error
from quiltor.modules.assistant.ports import InferenceValidationError
from quiltor.modules.assistant.schema_check import (
    KEYWORDS,
    PATTERNS,
    TEMP_ID_PATTERN,
    UnsupportedSchemaKeyword,
    check,
    drop_repeated_strings,
)
from quiltor.modules.assistant.schemas import (
    KINDS,
    PROPOSAL_SCHEMAS,
    json_schema_format,
    planner_schema,
    reply_schema,
    tool_step_schema,
)
from quiltor.modules.assistant.tool_loop import run_tool_loop

ORACLE_SCHEMAS = Path(__file__).resolve().parents[2] / "tools/evaluation/browser-inference/schemas"
HAS_JSONSCHEMA = importlib.util.find_spec("jsonschema") is not None


def keywords(value):
    return [violation.keyword for violation in check(*value)]


# One valid and one invalid value per keyword: (schema, valid, invalid).
CASES = {
    "type": ({"type": "integer"}, 3, True),
    "properties": ({"properties": {"a": {"type": "string"}}}, {"a": "x"}, {"a": 1}),
    "required": ({"type": "object", "required": ["a"]}, {"a": 1}, {}),
    "additionalProperties": (
        {"type": "object", "additionalProperties": False, "properties": {"a": {}}},
        {"a": 1},
        {"a": 1, "b": 2},
    ),
    "enum": ({"enum": ["thematic", "grid"]}, "grid", "spiral"),
    "pattern": ({"type": "string", "pattern": TEMP_ID_PATTERN}, "new:a", "old:a"),
    "anyOf": (
        {"anyOf": [{"type": "string"}, {"type": "integer"}]},
        "x",
        None,
    ),
    "items": ({"type": "array", "items": {"type": "string"}}, ["a"], ["a", 1]),
    "minItems": ({"type": "array", "minItems": 1}, [1], []),
    "maxItems": ({"type": "array", "maxItems": 1}, [1], [1, 2]),
    "uniqueItems": ({"type": "array", "uniqueItems": True}, [{"a": 1}, {"a": 2}], [1, 1]),
    "minLength": ({"type": "string", "minLength": 2}, "äö", "ä"),
    "maxLength": ({"type": "string", "maxLength": 2}, "äö", "äöü"),
    "minimum": ({"type": "integer", "minimum": 1}, 1, 0),
    "maximum": ({"type": "integer", "maximum": 50}, 50, 51),
}

EXPECTED_KEYWORD = {"properties": "type", "items": "type"}


def all_schemas():
    catalog = read_tool_catalog()
    yield "reply", reply_schema()
    yield "reply_no_proposals", reply_schema(())
    yield "planner", planner_schema(KINDS)
    yield "tool_step", tool_step_schema(catalog, KINDS)
    yield from PROPOSAL_SCHEMAS.items()


def proposal(index=0):
    return {"kind": "arrange_elements", "strategy": "grid" if index % 2 else "thematic"}


def reply(**overrides):
    return {"message": "Gut.", "citations": [], "proposals": [], **overrides}


class KeywordTests(unittest.TestCase):
    def test_every_keyword_has_a_case(self):
        self.assertEqual(set(CASES), set(KEYWORDS))

    def test_each_keyword_accepts_the_valid_and_names_itself_on_the_invalid_value(self):
        for keyword, (schema, valid, invalid) in CASES.items():
            with self.subTest(keyword=keyword):
                self.assertEqual(check(valid, schema), [])
                found = keywords((invalid, schema))
                self.assertIn(EXPECTED_KEYWORD.get(keyword, keyword), found)

    def test_a_boolean_is_not_an_integer_or_a_number(self):
        self.assertEqual(keywords((True, {"type": "number"})), ["type"])
        self.assertEqual(keywords((False, {"type": "integer"})), ["type"])

    def test_any_of_accepts_a_value_matching_any_branch(self):
        schema = {"anyOf": [{"type": "integer"}, {"type": "number"}]}
        self.assertEqual(keywords((3, schema)), [])
        self.assertEqual(keywords((2.5, schema)), [])
        self.assertEqual(keywords(("3", schema)), ["anyOf"])

    def test_no_listed_pattern_allows_what_would_end_or_break_a_json_string(self):
        # T-585: a grammar engine writes the pattern as the string's content. One that allows a
        # quote leaves the grammar inside that string while the reply reads on as JSON.
        for source, pattern in PATTERNS.items():
            with self.subTest(pattern=source):
                for text in ('new:a", "x', "new:a\\", "new:a\nb", "new:a\tb"):
                    self.assertIsNone(pattern.search(text), repr(text))
        self.assertIsNotNone(PATTERNS[TEMP_ID_PATTERN].search("new:der Zeitreisende-ü_2"))

    def test_a_pattern_covers_the_whole_string(self):
        # `$` alone also matches before a final line break (F-576s5-2).
        schema = {"type": "string", "pattern": TEMP_ID_PATTERN}
        self.assertEqual(keywords(("new:a", schema)), [])
        self.assertEqual(keywords(("new:a\n", schema)), ["pattern"])

    def test_violations_carry_the_path(self):
        violations = check(reply(proposals=[{"kind": "x"}]), reply_schema())
        self.assertEqual([str(item) for item in violations], ["$.proposals[0] anyOf"])

    def test_a_tool_step_names_the_field_inside_the_branch_its_action_chose(self):
        # T-363: a grammar-bound engine never sees uniqueItems or maxLength, so the full check
        # is where such a reply breaks; the report must say where, not only "$.step anyOf".
        schema = tool_step_schema(read_tool_catalog(), KINDS)
        step = {"step": {"action": "final", "final": reply(citations=["c-1", "c-1"])}}
        self.assertEqual(
            [str(item) for item in check(step, schema)], ["$.step.final.citations uniqueItems"]
        )

    def test_the_llama_step_with_a_repeated_citation_passes_once_the_repeats_are_dropped(self):
        # T-363: the reply llama.cpp gave in part 4 of x-kettenwache with the 170 world.
        schema = tool_step_schema(read_tool_catalog(), KINDS)
        step = {
            "step": {
                "action": "final",
                "final": reply(
                    message="Keine neuen Elemente.", citations=["find_timeline_events"] * 5
                ),
            }
        }
        self.assertEqual(
            [str(item) for item in check(step, schema)], ["$.step.final.citations uniqueItems"]
        )
        cleaned = drop_repeated_strings(step, schema)
        self.assertEqual(check(cleaned, schema), [])
        self.assertEqual(cleaned["step"]["final"]["citations"], ["find_timeline_events"])

    def test_repeated_objects_are_kept_and_still_break_unique_items(self):
        schema = {"type": "array", "uniqueItems": True, "items": {"type": "object"}}
        value = [{"a": 1}, {"a": 1}]
        self.assertEqual(drop_repeated_strings(value, schema), value)
        self.assertEqual(keywords((value, schema)), ["uniqueItems"])

    def test_a_schema_deeper_than_the_limit_is_refused(self):
        nested = {"type": "array"}
        for _ in range(70):
            nested = {"type": "array", "items": nested}
        with self.assertRaises(UnsupportedSchemaKeyword):
            check([], nested)


class RequiredCaseTests(unittest.TestCase):
    def test_duplicate_citations_violate_unique_items(self):
        self.assertEqual(
            [str(item) for item in check(reply(citations=["c1", "c1"]), reply_schema())],
            ["$.citations uniqueItems"],
        )

    def test_twenty_one_proposals_violate_max_items(self):
        self.assertEqual(
            check(reply(proposals=[proposal(i) for i in range(20)]), reply_schema()), []
        )
        self.assertEqual(
            [
                str(item)
                for item in check(reply(proposals=[proposal(i) for i in range(21)]), reply_schema())
            ],
            ["$.proposals maxItems"],
        )


class SelfTest(unittest.TestCase):
    def test_every_assistant_schema_uses_only_supported_keywords(self):
        for name, schema in all_schemas():
            with self.subTest(schema=name):
                check({}, schema)

    def test_an_unknown_keyword_raises(self):
        for keyword in ("oneOf", "allOf", "const"):
            with self.subTest(keyword=keyword):
                schema = copy.deepcopy(reply_schema())
                schema["properties"]["message"] = {keyword: [{"type": "string"}]}
                with self.assertRaises(UnsupportedSchemaKeyword):
                    check(reply(), schema)

    def test_an_unknown_keyword_raises_in_a_branch_the_value_never_reaches(self):
        schema = copy.deepcopy(tool_step_schema(read_tool_catalog(), KINDS))
        schema["properties"]["step"]["anyOf"][0]["properties"]["toolCalls"]["format"] = "x"
        with self.assertRaises(UnsupportedSchemaKeyword):
            check({"step": {"action": "final", "final": reply()}}, schema)

    def test_an_unlisted_pattern_raises(self):
        with self.assertRaises(UnsupportedSchemaKeyword):
            check("a", {"type": "string", "pattern": "(a+)+$"})


def patterns_in(value):
    if isinstance(value, dict):
        if "pattern" in value:
            yield value["pattern"]
        value = list(value.values())
    if isinstance(value, list):
        for item in value:
            yield from patterns_in(item)


class EvaluationCopyTests(unittest.TestCase):
    """The T-54 measurement copies the temp id pattern; it must be the one the server sends."""

    def test_the_exported_schemas_carry_the_servers_pattern(self):
        found = [
            pattern
            for path in ORACLE_SCHEMAS.glob("*.json")
            for pattern in patterns_in(json.loads(path.read_text(encoding="utf-8")))
        ]
        self.assertEqual(set(found), {TEMP_ID_PATTERN})

    def test_the_fidelity_script_carries_the_servers_pattern(self):
        script = ORACLE_SCHEMAS.parent / "schema_fidelity.py"
        copies = [
            ast.literal_eval(node.value)
            for node in ast.parse(script.read_text(encoding="utf-8")).body
            if isinstance(node, ast.Assign) and ast.unparse(node.targets[0]) == "TEMP_ID_PATTERN"
        ]
        self.assertEqual(copies, [TEMP_ID_PATTERN])


@unittest.skipUnless(HAS_JSONSCHEMA, "jsonschema is not installed")
class OracleTests(unittest.TestCase):
    """The T-54 schema exports, checked by both this module and the jsonschema library."""

    SAMPLES = (
        reply(),
        reply(citations=["c1", "c1"]),
        reply(proposals=[proposal(i) for i in range(21)]),
        reply(proposals=[{"kind": "create_element", "tempId": "new:a", "element": {"name": "A"}}]),
        reply(proposals=[{"kind": "create_element", "tempId": "a", "element": {"name": "A"}}]),
        {"step": {"action": "final", "final": reply()}},
        {
            "step": {
                "action": "tool_calls",
                "toolCalls": [{"name": "get_entity", "arguments": {"elementId": "a"}}],
            }
        },
        {"step": {"action": "tool_calls", "toolCalls": []}},
        {"action": "final", "final": reply()},
        {"goal": "g", "steps": [], "searchQueries": ["a", "a"], "requiredKinds": []},
        {"goal": "g", "steps": ["s"], "searchQueries": [], "requiredKinds": ["mark_deceased"]},
        {"message": True},
        [],
    )

    def test_the_verdict_matches_jsonschema_for_every_export_and_sample(self):
        jsonschema = importlib.import_module("jsonschema")

        paths = sorted(ORACLE_SCHEMAS.glob("*.json"))
        self.assertTrue(paths)
        for path in paths:
            schema = json.loads(path.read_text(encoding="utf-8"))
            validator = jsonschema.Draft202012Validator(schema)
            for index, sample in enumerate(self.SAMPLES):
                with self.subTest(schema=path.name, sample=index):
                    self.assertEqual(check(sample, schema) == [], validator.is_valid(sample))


class FakeInference:
    identity = "http://mock"

    def __init__(self, *replies):
        self.replies = list(replies)

    def reload(self):
        pass

    def status(self):
        return {"available": True, "mode": "local", "reason": ""}

    def invoke(self, payload):
        return dict(self.replies.pop(0))

    def count_tokens(self, text):
        return 0

    def close(self):
        pass


class _Progress:
    def start(self, *args, **kwargs):
        pass

    def forget(self, *args, **kwargs):
        pass

    def prune(self):
        pass

    def finish(self, *args, **kwargs):
        pass

    def update(self, *args, **kwargs):
        pass

    def read(self, *args, **kwargs):
        return None


def extraction_payload():
    response_format = json_schema_format(reply_schema())
    response_format.trim_proposals = 20
    return {"messages": [], "response_format": response_format}


def _siegel_relationship(source, target, label, suffix):
    return {
        "kind": "create_relationship",
        "tempId": f"new:relationship:seal{suffix}",
        "relationship": {
            "from": source,
            "to": target,
            "label": label,
            "directed": True,
            "lineStyle": "solid",
            "relationshipKind": "general",
            "color": "auto",
        },
    }


SIEGEL_PART_7 = {
    "proposals": [
        {
            "kind": "create_element",
            "tempId": "new:seal",
            "element": {"type": "objekt", "name": "Das Siegel am Archiv"},
        },
        _siegel_relationship("gilde", "seal", "versiegelt", ""),
        _siegel_relationship("oda", "seal", "bricht", "-2"),
        _siegel_relationship("thea", "seal", "protokolliert", "-3"),
        _siegel_relationship("oda", "seal", "bricht", "-4"),
        _siegel_relationship("seal", "archive", "versiegelt", "-5"),
        _siegel_relationship("seal", "gilde", "versiegelt", "-6"),
        _siegel_relationship("seal", "oda", "bricht", "-7"),
    ],
    "citations": [
        "chapter:x-siegel:0",
        "chapter:x-siegel:1",
        "chapter:x-siegel:2",
        "chapter-note:x-siegel",
    ],
    "message": "Das Weltmodell wurde aktualisiert, um die Beziehungen und Ereignisse aus dem "
    "Kapitel 'Das Siegel am Archiv' hinzuzufügen.",
}


class InvokeIntegrationTests(unittest.TestCase):
    def runtime(self, *replies):
        return AssistantRuntime(
            Path("."),
            Path("."),
            FakeInference(*replies),
            progress=_Progress(),
            read_tools=StoryWorldReadTools(),
            token_cache=BoundedTokenCountCache(),
        )

    def test_too_many_proposals_from_the_engine_end_as_validation_error(self):
        # Repeated citations are dropped instead since T-363; a reply over a limit still fails.
        runtime = self.runtime(reply(proposals=[proposal(i) for i in range(21)]))
        payload = {"messages": [], "response_format": json_schema_format(reply_schema())}
        with self.assertRaises(InferenceValidationError) as raised:
            runtime._invoke(payload)
        self.assertEqual(str(raised.exception), "schema: $.proposals maxItems")
        self.assertEqual(classify_assistant_error(raised.exception), "validation_error")

    def test_a_valid_reply_passes_and_a_payload_without_schema_is_not_checked(self):
        runtime = self.runtime(reply(), {"anything": 1})
        payload = {"messages": [], "response_format": json_schema_format(reply_schema())}
        self.assertEqual(runtime._invoke(payload), reply())
        self.assertEqual(runtime._invoke({"messages": []}), {"anything": 1})

    def test_an_unknown_field_in_every_relationship_is_dropped_instead_of_failing_the_part(self):
        # T-414: WebLLM's answer to part 7 of x-siegel (2c on 258f23cc, run 2). It gave the same
        # tempId to its relationships in all six attempts, and the job was lost to that key.
        runtime = self.runtime(SIEGEL_PART_7)
        payload = extraction_payload()
        result = runtime._invoke(payload)
        self.assertEqual(len(result["proposals"]), 8)
        self.assertEqual(result["proposals"][0]["tempId"], "new:seal")
        self.assertTrue(all("tempId" not in item for item in result["proposals"][1:]))

    def test_a_proposal_that_stays_invalid_costs_only_itself(self):
        broken = {**SIEGEL_PART_7["proposals"][1]}
        broken["relationship"] = {**broken["relationship"], "lineStyle": "wavy"}
        answer = {**SIEGEL_PART_7, "proposals": [SIEGEL_PART_7["proposals"][0], broken]}
        runtime = self.runtime(answer)
        payload = extraction_payload()
        with self.assertLogs("quiltor.modules.assistant.reply_check", "WARNING") as logged:
            result = runtime._invoke(payload)
        self.assertEqual([item["kind"] for item in result["proposals"]], ["create_element"])
        self.assertIn("$.proposals[1].relationship.lineStyle enum", logged.output[0])

    def test_dropped_fields_leave_one_line_with_their_names(self):
        # F-414-1: the model named the moment under another kind's field.
        first, second = SIEGEL_PART_7["proposals"][:2]
        answer = {
            **SIEGEL_PART_7,
            "proposals": [{**first, "moment": "Der Morgen", "Oda bricht das Siegel": True}, second],
        }
        with self.assertLogs("quiltor.modules.assistant.reply_check", "WARNING") as logged:
            result = self.runtime(answer)._invoke(extraction_payload())
        self.assertEqual(len(result["proposals"]), 2)
        # A name the schema does not use anywhere may be the author's text: only counted.
        self.assertEqual(
            [record.getMessage() for record in logged.records],
            ["assistant: dropped extra fields: (other) x1, moment x1, tempId x1"],
        )

    def test_a_reply_without_extra_fields_leaves_no_line(self):
        answer = {**SIEGEL_PART_7, "proposals": SIEGEL_PART_7["proposals"][:1]}
        with self.assertNoLogs("quiltor.modules.assistant.reply_check", "WARNING"):
            self.runtime(answer)._invoke(extraction_payload())

    def test_a_chat_reply_with_an_unknown_field_or_a_broken_proposal_still_fails_whole(self):
        chat = {"messages": [], "response_format": json_schema_format(reply_schema())}
        unknown = {**SIEGEL_PART_7, "proposals": SIEGEL_PART_7["proposals"][:2]}
        broken = reply(proposals=[proposal(), {**proposal(), "strategy": "spiral"}])
        for answer in (unknown, broken):
            with self.subTest(answer=answer), self.assertRaises(InferenceValidationError):
                self.runtime(answer)._invoke(chat)
            # The read loop's final step, which is the form a chat answer really has.
            step = {"step": {"action": "final", "final": answer}}
            schema = tool_step_schema(read_tool_catalog(), KINDS)
            payload = {"messages": [], "response_format": json_schema_format(schema)}
            with self.subTest(step=step), self.assertRaises(InferenceValidationError):
                self.runtime(step)._invoke(payload)

    def test_a_planner_reply_with_an_unknown_field_still_fails(self):
        plan = {"goal": "g", "steps": [], "searchQueries": [], "requiredKinds": [], "extra": 1}
        payload = {"messages": [], "response_format": json_schema_format(planner_schema(KINDS))}
        with self.assertRaises(InferenceValidationError):
            self.runtime(plan)._invoke(payload)

    def extraction_part(self, *answers):
        """The part's proposals and how many of the answers were not asked for."""
        runtime = self.runtime(*answers)
        result = run_tool_loop(
            {"messages": [{"role": "system", "content": "s"}, {"role": "user", "content": "u"}]},
            allowed_proposal_kinds=KINDS,
            read_tools=StoryWorldReadTools(),
            invoke=lambda payload, _tokens: runtime._invoke(payload),
            count_tokens=len,
            world_revision=0,
            manuscript={},
            figures={},
            answer_only=True,
        )
        assert result.final is not None
        inference = cast(FakeInference, runtime.inference)
        return result.final["proposals"], len(inference.replies)

    def test_a_part_whose_proposals_are_all_invalid_is_repaired_or_fails(self):
        broken = reply(proposals=[{**proposal(), "strategy": "spiral"}] * 2)
        proposals, unused = self.extraction_part(broken, reply(proposals=[proposal()]))
        self.assertEqual(proposals, [proposal()])
        self.assertEqual(unused, 0)
        with self.assertRaises(InferenceValidationError):
            self.extraction_part(broken, broken, broken)

    def test_an_extraction_part_keeps_its_valid_proposals_without_a_repair(self):
        mixed = reply(proposals=[proposal(), {**proposal(), "strategy": "spiral"}])
        proposals, unused = self.extraction_part(mixed, reply())
        self.assertEqual(proposals, [proposal()])
        self.assertEqual(unused, 1)

    def test_a_part_the_model_itself_leaves_empty_is_valid_at_once(self):
        proposals, unused = self.extraction_part(reply(), reply(proposals=[proposal()]))
        self.assertEqual(proposals, [])
        self.assertEqual(unused, 1)

    def test_what_points_at_a_dropped_create_goes_with_it_over_several_steps(self):
        create = {"kind": "create_element", "tempId": "new:seal", "element": {"name": ""}}
        relationship = _siegel_relationship("new:seal", "oda", "bricht", "")
        later = {
            "kind": "set_relationship_at_moment",
            "relationshipId": relationship["tempId"],
            "momentId": "t1",
            "patch": {"active": False},
        }
        presence = {"kind": "set_presence", "elementId": "new:seal", "placeId": "salzmarkt"}
        hanging = [later, relationship, presence, create]
        runtime = self.runtime(reply(proposals=[*hanging, proposal()]))
        with self.assertLogs("quiltor.modules.assistant.reply_check", "WARNING"):
            result = runtime._invoke(extraction_payload())
        self.assertEqual(result["proposals"], [proposal()])
        with self.assertRaises(InferenceValidationError):
            self.runtime(reply(proposals=hanging))._invoke(extraction_payload())

    def test_what_points_at_an_element_of_the_world_stays_when_a_create_took_its_id(self):
        """F-414-2: without "new:" the dropped id may be the one of an element that exists."""
        taken = {"kind": "create_element", "tempId": "oda", "element": {"name": "Oda"}}
        presence = {"kind": "set_presence", "elementId": "oda", "placeId": "salzmarkt"}
        relationship = _siegel_relationship("gilde", "oda", "versiegelt", "")
        with self.assertLogs("quiltor.modules.assistant.reply_check", "WARNING"):
            result = self.runtime(reply(proposals=[taken, presence, relationship]))._invoke(
                extraction_payload()
            )
        self.assertEqual(
            [item["kind"] for item in result["proposals"]], ["set_presence", "create_relationship"]
        )

    def test_what_points_at_a_create_that_is_also_there_valid_stays(self):
        create = {"kind": "create_element", "tempId": "new:seal", "element": {"name": "Siegel"}}
        broken = {**create, "element": {"name": ""}}
        presence = {"kind": "set_presence", "elementId": "new:seal", "placeId": "salzmarkt"}
        with self.assertLogs("quiltor.modules.assistant.reply_check", "WARNING"):
            result = self.runtime(reply(proposals=[broken, create, presence]))._invoke(
                extraction_payload()
            )
        self.assertEqual(result["proposals"], [create, presence])

    def test_a_complete_request_with_too_many_proposals_fails_as_validation_error(self):
        figures = {
            "nodes": [{"id": "tarek", "name": "Tarek Venn", "type": "person"}],
            "edges": [],
            "timeline": [],
        }
        # Three invalid replies: the first two get the D-219 second chances (T-307).
        invalid = reply(proposals=[proposal(i) for i in range(21)])
        runtime = self.runtime(invalid, invalid, invalid)
        with self.assertRaises(InferenceValidationError) as raised:
            runtime.complete("Wie geht es Tarek?", {}, figures, history=None)
        self.assertEqual(classify_assistant_error(raised.exception), "validation_error")


if __name__ == "__main__":
    unittest.main()
