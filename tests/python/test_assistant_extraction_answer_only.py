"""World extraction answers from its part, without read tools (T-369).

On llama.cpp and WebLLM a small model offered read tools always read first, got nothing useful
back and answered with no proposals (T-368: 0 proposals in every real run, also for a world
without the chapter's figures). Wrapped in a final-only step it still proposed nothing; the
plain answer with proposals written first did (T-369 probe). These tests pin the fix: no read
tools and no step in an extraction part, proposals first, an extraction instruction with typed
elements, section ids mapped in search_manuscript, and a part budget that fits its limit.
"""

import copy
import json
import unittest
from pathlib import Path
from typing import Any

import _isolation  # noqa: F401
from test_assistant_budget import EXTRACTION
from test_assistant_runtime import _Progress
from test_world_selection import manuscript, test_world

from quiltor.application.story_world.read_tools import StoryWorldReadTools, execute_read_tool
from quiltor.infrastructure.inference.token_cache import BoundedTokenCountCache
from quiltor.modules.assistant import AssistantRuntime
from quiltor.modules.assistant.budget import (
    EXTRACTION_ANSWER_TOKENS,
    EXTRACTION_PART_PROPOSALS,
    prompt_budget,
)
from quiltor.modules.assistant.ports import IncompleteInferenceResponse
from quiltor.modules.assistant.prompts import (
    EXTRACTION_INSTRUCTION,
    EXTRACTION_REPLY_KEYS,
    REPLY_KEYS,
)
from quiltor.modules.assistant.schema_check import check
from quiltor.modules.assistant.schemas import reply_schema

STEP = "quiltor_read_tool_step"
NEW_PERSON = {
    "kind": "create_element",
    "tempId": "new:probe",
    "element": {"type": "person", "name": "Probe Neumann"},
}


class ReadsFirstModel:
    """Behaves like Qwen3-4B in T-368 and T-369: reads whenever it may, then proposes
    nothing; inside any step it proposes nothing either. Only a plain answer that asks for
    proposals before the message gets the proposal it would have made.
    """

    identity = "http://fake"

    def __init__(self):
        self.calls = []

    def reload(self):
        pass

    def status(self):
        return {"available": True, "mode": "local", "reason": ""}

    def invoke(self, payload):
        self.calls.append(copy.deepcopy(dict(payload)))
        schema = payload["response_format"]["json_schema"]
        branches = schema["schema"]["properties"]["step"]["anyOf"] if schema["name"] == STEP else []
        offers_tools = any("toolCalls" in branch["properties"] for branch in branches)
        has_read = any(m["content"].startswith("READ TOOL RESULTS") for m in payload["messages"])
        if offers_tools and not has_read:
            call = {"name": "search_manuscript", "arguments": {"query": "Person"}}
            return {"step": {"action": "tool_calls", "toolCalls": [call]}}
        empty = {"message": "Nichts Neues.", "citations": [], "proposals": []}
        if schema["name"] == STEP:
            return {"step": {"action": "final", "final": empty}}
        if next(iter(schema["schema"]["properties"])) != "proposals":
            return empty
        return {"proposals": [NEW_PERSON], "citations": [], "message": "Eine neue Figur."}

    def count_tokens(self, text):
        return max(1, round(len(text) * 0.343))

    def close(self):
        pass


def extract(chapter="c-arrival"):
    engine = ReadsFirstModel()
    runtime = AssistantRuntime(
        Path("."),
        Path("."),
        engine,
        progress=_Progress(),
        read_tools=StoryWorldReadTools(),
        token_cache=BoundedTokenCountCache(),
    )
    result = runtime.complete(
        EXTRACTION,
        manuscript(),
        copy.deepcopy(test_world()["figures"]),
        chapter_ids=[chapter],
        mode="world_extraction",
    )
    return result, engine.calls


def answer_schema(payload):
    return payload["response_format"]["json_schema"]["schema"]


class ExtractionAnswersWithoutReadToolsTests(unittest.TestCase):
    def test_a_model_that_reads_whenever_it_may_still_proposes(self):
        result, calls = extract()
        self.assertEqual([p["element"]["name"] for p in result["proposals"]], ["Probe Neumann"])
        self.assertEqual(len(calls), 1)

    def test_an_extraction_part_offers_no_read_tool_and_no_step(self):
        _, calls = extract()
        self.assertEqual(calls[0]["response_format"]["json_schema"]["name"], "quiltor_reply")
        self.assertNotIn("step", answer_schema(calls[0])["properties"])
        self.assertNotIn("READ-ONLY TOOL STEP CONTRACT", calls[0]["messages"][0]["content"])

    def test_the_answer_lists_proposals_before_the_message(self):
        _, calls = extract()
        self.assertEqual(
            list(answer_schema(calls[0])["properties"]), ["proposals", "citations", "message"]
        )
        system = calls[0]["messages"][0]["content"]
        self.assertIn(EXTRACTION_REPLY_KEYS, system)
        self.assertNotIn(REPLY_KEYS, system)

    def test_a_chat_answer_keeps_its_order(self):
        self.assertEqual(list(reply_schema()["properties"]), ["message", "citations", "proposals"])

    def test_a_broken_answer_is_asked_for_twice_more_then_fails(self):
        from quiltor.modules.assistant.ports import InferenceValidationError
        from quiltor.modules.assistant.tool_loop import INVALID_ANSWER_NOTE, run_tool_loop

        calls = []

        def invoke(payload, _tokens):
            # The loop goes on writing into the same list.
            calls.append([message["content"] for message in payload["messages"]])
            raise InferenceValidationError("schema: $.proposals maxItems")

        payload = {
            "messages": [{"role": "system", "content": "s"}, {"role": "user", "content": "u"}]
        }
        with self.assertRaises(InferenceValidationError):
            run_tool_loop(
                payload,
                allowed_proposal_kinds=["create_element"],
                read_tools=StoryWorldReadTools(),
                invoke=invoke,
                count_tokens=len,
                world_revision=0,
                manuscript={},
                figures={},
                answer_only=True,
            )
        # The hint goes out with the first repair and stays, once (T-392).
        self.assertEqual(
            calls, [["s", "u"], ["s", "u", INVALID_ANSWER_NOTE], ["s", "u", INVALID_ANSWER_NOTE]]
        )


class ExtractionInstructionTests(unittest.TestCase):
    def test_the_extraction_prompt_carries_the_instruction(self):
        _, calls = extract()
        self.assertIn(EXTRACTION_INSTRUCTION, calls[0]["messages"][0]["content"])

    def test_an_extracted_element_needs_a_type(self):
        _, calls = extract()
        final = answer_schema(calls[0])
        untyped = {"message": "m", "citations": [], "proposals": [
            {"kind": "create_element", "tempId": "new:a", "element": {"name": "A"}}
        ]}  # fmt: skip
        typed = {**untyped, "proposals": [NEW_PERSON]}
        self.assertNotEqual(check(untyped, final), [])
        self.assertEqual(check(typed, final), [])

    def test_a_chat_request_keeps_the_open_element(self):
        untyped = {"message": "m", "citations": [], "proposals": [
            {"kind": "create_element", "tempId": "new:a", "element": {"name": "A"}}
        ]}  # fmt: skip
        self.assertEqual(check(untyped, reply_schema()), [])


class SectionIdsInSearchManuscriptTests(unittest.TestCase):
    def search(self, chapter_ids) -> Any:
        return execute_read_tool(
            "search_manuscript",
            {"query": "Kette", "chapterIds": chapter_ids},
            manuscript=manuscript(),
            figures=test_world()["figures"],
            world_revision=0,
        )

    def test_a_section_id_finds_its_chapter(self):
        plain = self.search(["x-kettenwache"])
        self.assertTrue(plain["ok"])
        self.assertGreater(plain["result"]["count"], 0)
        for section in ("x-kettenwache:0", "chapter:x-kettenwache:3", "chapter-note:x-kettenwache"):
            with self.subTest(section=section):
                found = self.search([section])
                self.assertTrue(found["ok"], found)
                self.assertEqual(found["result"], plain["result"])

    def test_an_id_that_names_no_chapter_is_refused(self):
        for unknown in ("x-nirgends", "x-nirgends:0", "x-kettenwache:eins"):
            with self.subTest(unknown=unknown):
                self.assertFalse(self.search([unknown])["ok"])


class ExtractionPartBudgetTests(unittest.TestCase):
    def test_the_part_lists_at_most_its_proposal_limit(self):
        _, calls = extract()
        final = answer_schema(calls[0])
        self.assertEqual(final["properties"]["proposals"]["maxItems"], EXTRACTION_PART_PROPOSALS)

    def test_the_answer_reserve_takes_what_tools_and_the_read_round_left(self):
        chat = prompt_budget(base_prompt=2000, tools=900, required_kinds=0)
        part = prompt_budget(base_prompt=2000, tools=900, required_kinds=0, answer_only=True)
        self.assertEqual((part.tools, part.round_reserve), (0, 0))
        self.assertEqual(part.answer, EXTRACTION_ANSWER_TOKENS)
        self.assertGreater(part.free, chat.free)

    def test_the_part_asks_for_the_extraction_answer_reserve(self):
        _, calls = extract()
        self.assertEqual(calls[0]["max_tokens"], EXTRACTION_ANSWER_TOKENS)

    def test_the_answer_reserve_fits_the_proposal_limit(self):
        # About 80 tokens per proposal plus message and citations (T-368 one-shot replies).
        self.assertGreaterEqual(EXTRACTION_ANSWER_TOKENS, 80 * EXTRACTION_PART_PROPOSALS + 300)


TWELVE = [
    "Alma Berg", "Bruno Kahl", "Cilly Dorn", "Detlef Ruh", "Edda Lomb", "Fritjof Sand",
    "Greta Wulf", "Hagen Tamm", "Ilka Born", "Jost Faber", "Kuno Lenz", "Lina Moor",
]  # fmt: skip


class TooManyModel(ReadsFirstModel):
    """Writes more proposals than maxItems allows, as WebLLM did in T-369 (part 6)."""

    def invoke(self, payload):
        self.calls.append(copy.deepcopy(dict(payload)))
        people = [
            {"kind": "create_element", "tempId": f"new:p{i}", "element": {"type": "person", "name": name}}
            for i, name in enumerate(TWELVE)
        ]  # fmt: skip
        return {"proposals": people, "citations": [], "message": "Viele."}


class AskedAgainModel(TooManyModel):
    """Its first answer fails the check, the second lists one proposal too many."""

    def invoke(self, payload):
        reply = super().invoke(payload)
        if len(self.calls) == 1:
            return {**reply, "message": 7}
        return {**reply, "proposals": reply["proposals"][: EXTRACTION_PART_PROPOSALS + 1]}


class CutModel(TooManyModel):
    """Its answer is cut at the output limit, after all twelve proposals."""

    def invoke(self, payload):
        proposals = json.dumps(super().invoke(payload)["proposals"], ensure_ascii=False)
        cut = f'{{"proposals": {proposals[:-1]}, {{"kind": "create_el'
        raise IncompleteInferenceResponse(cut, "length")


class OverLongProposalListTests(unittest.TestCase):
    def extract(self, model=TooManyModel):
        engine = model()
        runtime = AssistantRuntime(
            Path("."),
            Path("."),
            engine,
            progress=_Progress(),
            read_tools=StoryWorldReadTools(),
            token_cache=BoundedTokenCountCache(),
        )
        result = runtime.complete(
            EXTRACTION,
            manuscript(),
            copy.deepcopy(test_world()["figures"]),
            chapter_ids=["c-arrival"],
            mode="world_extraction",
        )
        return result, engine

    def test_an_extraction_part_keeps_what_fits_instead_of_failing(self):
        result, engine = self.extract()
        self.assertEqual(
            [p["element"]["name"] for p in result["proposals"]],
            TWELVE[:EXTRACTION_PART_PROPOSALS],
        )
        self.assertEqual(len(engine.calls), 1)

    def test_what_did_not_fit_is_counted_in_the_trace(self):
        # T-390 (F-369-2): the list was cut without a word.
        result, _ = self.extract()
        dropped = len(TWELVE) - EXTRACTION_PART_PROPOSALS
        steps = {step["step"]: step for step in result["agentTrace"]}
        self.assertEqual(steps["discard"]["proposalReasons"]["over_part_limit"], dropped)
        self.assertEqual(steps["metrics"]["discardedProposals"], dropped)
        self.assertEqual(steps["metrics"]["runtimeCalls"][-1]["trimmedProposals"], dropped)

    def test_only_the_answer_that_was_used_and_a_cut_one_count(self):
        # An answer asked for again counts nothing; one kept after a cut counts like a whole one.
        for model, calls, dropped in (
            (AskedAgainModel, 2, 1),
            (CutModel, 1, len(TWELVE) - EXTRACTION_PART_PROPOSALS),
        ):
            with self.subTest(model=model.__name__):
                result, engine = self.extract(model)
                self.assertEqual(len(engine.calls), calls)
                self.assertEqual(len(result["proposals"]), EXTRACTION_PART_PROPOSALS)
                steps = {step["step"]: step for step in result["agentTrace"]}
                self.assertEqual(steps["discard"]["proposalReasons"]["over_part_limit"], dropped)
                self.assertEqual(steps["metrics"]["discardedProposals"], dropped)


if __name__ == "__main__":
    unittest.main()
