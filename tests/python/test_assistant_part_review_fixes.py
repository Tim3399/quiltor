"""Three findings of the v3.26.3 review on world extraction in parts (T-387-B).

F-330-5: a chapter note cut short by the packing was counted as read; the rest never reached
the model. F-330-6: a part whose read step failed returned an ordinary reply and counted as
read. F-344-10: an ambiguous create proposal of one part was folded into the world of the
next one and offered there as a candidate that is never created.
"""

import copy
import json
import unittest
from typing import Any, cast

import _isolation  # noqa: F401
import test_assistant_budget as parts
import test_assistant_runtime as runtime_tests
from test_assistant_budget import EXTRACTION, FIGURES, marked_chapter

from quiltor.modules.assistant.budget import EXTRACTION_PART_PROPOSALS
from quiltor.modules.assistant.ports import (
    ExtractionPartFailedError,
    IncompleteInferenceResponse,
    InferenceTimeoutError,
    InferenceUnavailableError,
    InferenceValidationError,
)


def _helper() -> parts.ExtractionPartsTests:
    # The part tests' runtime and counters; imported by module so their tests do not run here.
    return parts.ExtractionPartsTests()


def _note(words: int) -> tuple[str, list[str]]:
    marks = [f"N{i:05d}" for i in range(0, words, 10)]
    text = " ".join(marks[i // 10] if i % 10 == 0 else "notiz" for i in range(words))
    return text, marks


class NoteCutShortTests(unittest.TestCase):
    def test_every_word_of_a_long_note_reaches_the_model(self):
        helper = _helper()
        for body_words, note_words in ((1000, 400), (2000, 1200), (300, 1200)):
            with self.subTest(body=body_words, note=note_words):
                manuscript, chapter_id, markers = marked_chapter(body_words)
                note, marks = _note(note_words)
                manuscript["chapters"][0]["note"] = note
                runtime, inference = helper.relay(0.9)
                runtime.complete(
                    EXTRACTION,
                    manuscript,
                    FIGURES,
                    chapter_ids=[chapter_id],
                    mode="world_extraction",
                )
                sent = helper.sent_text(inference)
                self.assertEqual([m for m in marks if m not in sent], [])
                self.assertEqual([m for m in markers if m not in sent], [])


class BreaksAfterFirstPart:
    """Read tools whose catalogue fails once the first part was answered: the read step of
    every later part ends in a tool-loop failure (``unsafe_tool_catalog``)."""

    def __init__(self, tools):
        self.tools = tools
        self.broken = False

    def catalog(self):
        if self.broken:
            raise RuntimeError("catalogue unavailable")
        return self.tools.catalog()

    def __getattr__(self, name):
        return getattr(self.tools, name)


class FailedReadStepTests(unittest.TestCase):
    def test_a_part_whose_read_step_fails_is_missing(self):
        helper = _helper()
        manuscript, chapter_id, _ = marked_chapter(2000)
        runtime, inference = helper.relay(0.9)
        tools = BreaksAfterFirstPart(runtime.read_tools)
        runtime.read_tools = cast(Any, tools)
        invoke = inference.invoke

        def answer_then_break(payload):
            reply = invoke(payload)
            tools.broken = True
            return reply

        inference.invoke = answer_then_break
        result = runtime.complete(
            EXTRACTION, manuscript, FIGURES, chapter_ids=[chapter_id], mode="world_extraction"
        )
        self.assertIs(result["extraction"]["complete"], False)
        first = result["extraction"]["missing"][0]
        self.assertEqual((first["chapterId"], first["reason"]), (chapter_id, "other"))
        self.assertEqual(len(inference.calls), 1)

    def test_an_extraction_whose_first_read_step_fails_does_not_complete(self):
        # T-369 review (probe2_t369): a catalogue that throws gave "completed", 0 calls, 0
        # proposals; the answer-only part still ends in tool_loop.failure.
        helper = _helper()
        manuscript, chapter_id, _ = marked_chapter(300)
        runtime, inference = helper.relay(0.9)
        tools = BreaksAfterFirstPart(runtime.read_tools)
        tools.broken = True
        runtime.read_tools = cast(Any, tools)
        with self.assertRaises(ExtractionPartFailedError) as raised:
            runtime.complete(
                EXTRACTION, manuscript, FIGURES, chapter_ids=[chapter_id], mode="world_extraction"
            )
        self.assertIn("unsafe_tool_catalog", str(raised.exception))
        self.assertEqual(inference.calls, [])

    def test_a_chat_reply_keeps_its_visible_fallback(self):
        helper = _helper()
        runtime, _ = helper.relay(0.9)
        tools = BreaksAfterFirstPart(runtime.read_tools)
        tools.broken = True
        runtime.read_tools = cast(Any, tools)
        result = runtime.complete("Wer ist Mara?", parts.MANUSCRIPT, FIGURES)
        self.assertIn(
            "Der sichere Leseschritt konnte nicht abgeschlossen werden", result["message"]
        )


def _brandt(temp_id: str, name: str) -> dict:
    return {
        "kind": "create_element",
        "tempId": temp_id,
        "element": {"type": "person", "name": name},
    }


def _relation(source: str, target: str) -> dict:
    return {
        "kind": "create_relationship",
        "relationship": {
            "from": source, "to": target, "label": "kennt", "directed": True,
            "lineStyle": "solid", "relationshipKind": "general", "color": "auto",
        },
    }  # fmt: skip


class AmbiguousCreateTests(unittest.TestCase):
    def test_an_open_choice_of_one_part_is_no_candidate_in_the_next(self):
        # Probe of F-344-10: a world with Oda Brandt and Karl Brandt.
        figures = copy.deepcopy(FIGURES)
        figures["nodes"].append({"id": "x-karl", "type": "person", "name": "Karl Brandt"})
        first = {"message": "ok", "citations": [], "proposals": [_brandt("new:b", "Herr Brandt")]}
        second = {"message": "ok", "citations": [], "proposals": [_brandt("new:c", "Brandt")]}
        manuscript, chapter_id, _ = marked_chapter(2000)
        runtime, inference = _helper().runtime(
            first, second, *[parts.REPLY] * 20, tokens_per_char=0.9 * 1.1 / 3
        )
        result = runtime.complete(
            EXTRACTION, manuscript, figures, chapter_ids=[chapter_id], mode="world_extraction"
        )
        self.assertGreaterEqual(len(inference.calls), 2)
        choices = {
            envelope["proposal"]["tempId"]: envelope["resolution"]["candidateIds"]
            for envelope in result["proposalEnvelopes"]
            if (envelope.get("resolution") or {}).get("outcome") == "ambiguous"
        }
        self.assertEqual(set(choices), {"new:b", "new:c"})
        self.assertEqual(sorted(choices["new:c"]), ["oda", "x-karl"])

    def test_the_same_open_name_in_two_parts_is_one_card(self):
        # F-344-12: "Herr Brandt" in both parts, each with a relationship. One open create,
        # both relationships on its tempId, as on the base before F-344-10.
        figures = copy.deepcopy(FIGURES)
        figures["nodes"].append({"id": "x-karl", "type": "person", "name": "Karl Brandt"})

        def part(other):
            return {
                "message": "ok",
                "citations": [],
                "proposals": [_brandt("new:b", "Herr Brandt"), _relation("new:b", other)],
            }

        manuscript, chapter_id, _ = marked_chapter(2000)
        runtime, inference = _helper().runtime(
            part("oda"), part("iven"), *[parts.REPLY] * 20, tokens_per_char=0.9 * 1.1 / 3
        )
        result = runtime.complete(
            EXTRACTION, manuscript, figures, chapter_ids=[chapter_id], mode="world_extraction"
        )
        self.assertGreaterEqual(len(inference.calls), 2)
        creates = [p for p in result["proposals"] if p["kind"] == "create_element"]
        self.assertEqual([p["tempId"] for p in creates], ["new:b"])
        relations = [
            p["relationship"] for p in result["proposals"] if p["kind"] == "create_relationship"
        ]
        self.assertEqual(
            sorted((r["from"], r["to"]) for r in relations), [("new:b", "iven"), ("new:b", "oda")]
        )

    def two_parts(self, first, second, figures=FIGURES):
        """The proposals of an extraction whose first two parts answer with these."""
        replies = [
            {"message": "ok", "citations": [], "proposals": part} for part in (first, second)
        ]
        manuscript, chapter_id, _ = marked_chapter(2000)
        runtime, inference = _helper().runtime(
            *replies, *[parts.REPLY] * 20, tokens_per_char=0.9 * 1.1 / 3
        )
        result = runtime.complete(
            EXTRACTION, manuscript, figures, chapter_ids=[chapter_id], mode="world_extraction"
        )
        self.assertGreaterEqual(len(inference.calls), 2)
        return result["proposals"]

    def test_a_tempid_used_again_for_someone_else_becomes_one_of_its_own(self):
        # T-382 (F-330-7): each part numbers its proposals anew.
        def part(name):
            return [_brandt("new:p", name), _relation("new:p", "oda")]

        proposals = self.two_parts(part("Alma Berg"), part("Bruno Kahl"))
        creates = {
            p["tempId"]: p["element"]["name"] for p in proposals if p["kind"] == "create_element"
        }
        self.assertEqual(creates, {"new:p": "Alma Berg", "new:p-2": "Bruno Kahl"})
        ends = [
            (p["relationship"]["from"], p["relationship"]["to"])
            for p in proposals
            if p["kind"] == "create_relationship"
        ]
        self.assertEqual(ends, [("new:p", "oda"), ("new:p-2", "oda")])

    def test_a_moments_tempid_used_again_becomes_one_of_its_own(self):
        def part(title):
            moment = {"title": title, "date": "", "note": ""}
            return [{"kind": "create_timeline_moment", "tempId": "new:m", "moment": moment}]

        proposals = self.two_parts(part("Brand der Mühle"), part("Fund des Siegels"))
        self.assertEqual(
            [(p["tempId"], p["moment"]["title"]) for p in proposals],
            [("new:m", "Brand der Mühle"), ("new:m-2", "Fund des Siegels")],
        )

    def test_a_new_number_is_free_in_the_part_and_before_it(self):
        first = [_brandt("new:p", "Alma Berg"), _brandt("new:p-2", "Bruno Kahl")]
        second = [_brandt("new:p", "Cilly Dorn"), _brandt("new:p-3", "Detlef Ruh")]
        proposals = self.two_parts(first, second)
        self.assertEqual(
            [(p["tempId"], p["element"]["name"]) for p in proposals],
            [
                ("new:p", "Alma Berg"),
                ("new:p-2", "Bruno Kahl"),
                ("new:p-4", "Cilly Dorn"),
                ("new:p-3", "Detlef Ruh"),
            ],
        )

    def test_another_form_of_an_open_name_under_its_tempid_is_one_card(self):
        # T-397 (F-344-14): "Herr Brandt", then "Brandt", both as new:b.
        figures = copy.deepcopy(FIGURES)
        figures["nodes"].append({"id": "x-karl", "type": "person", "name": "Karl Brandt"})
        proposals = self.two_parts(
            [_brandt("new:b", "Herr Brandt")],
            [_brandt("new:b", "Brandt"), _relation("new:b", "iven")],
            figures,
        )
        creates = [p for p in proposals if p["kind"] == "create_element"]
        self.assertEqual([p["element"]["name"] for p in creates], ["Herr Brandt"])
        relations = [p["relationship"] for p in proposals if p["kind"] == "create_relationship"]
        self.assertEqual([(r["from"], r["to"]) for r in relations], [("new:b", "iven")])

    def test_each_proposal_shows_its_own_outcome(self):
        # Oda is in the world already, so her create leaves a decision and no proposal. The next
        # create showed that decision: "existing", resolved to Oda.
        proposals = [
            _brandt("new:o", "Oda Brandt"),
            _brandt("new:a", "Alma Berg"),
            _relation("new:a", "oda"),
        ]
        manuscript, chapter_id, _ = marked_chapter(300)
        runtime, _ = _helper().runtime(
            {"message": "ok", "citations": [], "proposals": proposals}, *[parts.REPLY] * 5
        )
        result = runtime.complete(
            EXTRACTION, manuscript, FIGURES, chapter_ids=[chapter_id], mode="world_extraction"
        )
        self.assertEqual(
            [
                (
                    envelope["proposal"]["kind"],
                    envelope["resolution"]["operation"],
                    envelope["resolution"]["outcome"],
                    envelope["resolution"]["resolvedId"],
                )
                for envelope in result["proposalEnvelopes"]
            ],
            [
                ("create_element", "element", "create", None),
                ("create_relationship", "relationship", "create", None),
            ],
        )

    def test_an_open_choice_of_one_group_is_no_candidate_in_the_next(self):
        runtime, _ = runtime_tests.AssistantRuntimeCompleteTests()._runtime(
            tokens=2000, heavy=("a", "b")
        )
        replies = iter(
            [
                (_brandt("new:b", "Herr Brandt"), ["oda", "x-karl"]),
                (_brandt("new:c", "Brandt"), ["new:b", "oda", "x-karl"]),
            ]
        )
        worlds = []

        def complete(_question, _manuscript, figures, _history, *, chapter_ids, mode, **_options):
            worlds.append({str(node.get("id")) for node in figures.get("nodes") or []})
            proposal, candidates = next(replies)
            return {
                "message": "ok",
                "citations": [],
                "sources": [],
                "proposals": [proposal],
                "proposalEnvelopes": [
                    {
                        "proposal": proposal,
                        "resolution": {
                            "outcome": "ambiguous",
                            "candidateIds": candidates,
                            "candidates": [{"id": item, "name": item} for item in candidates],
                        },
                    }
                ],
            }

        runtime.complete = complete
        result = runtime._run_batches(
            "Update",
            {
                "chapters": [
                    {"id": "c1", "title": "Eins", "body": "a"},
                    {"id": "c2", "title": "Zwei", "body": "b"},
                ]
            },
            FIGURES,
            None,
            None,
            mode="world_extraction",
        )
        # Still folded, so the same name would resolve to it ...
        self.assertIn("new:b", worlds[1])
        # ... but never offered as an element to choose.
        second = result["proposalEnvelopes"][1]["resolution"]
        self.assertEqual(second["candidateIds"], ["oda", "x-karl"])
        self.assertEqual([item["id"] for item in second["candidates"]], ["oda", "x-karl"])

    def test_an_open_choice_keeps_itself_as_its_own_tempid(self):
        from quiltor.modules.assistant.batch import open_choice_ids, without_open_candidates

        open_one = _brandt("new:b", "Herr Brandt")
        earlier = {
            "proposals": [open_one],
            "proposalEnvelopes": [{"proposal": open_one, "resolution": {"outcome": "ambiguous"}}],
        }
        again = {
            "proposals": [open_one],
            "proposalEnvelopes": [
                {
                    "proposal": open_one,
                    "resolution": {"outcome": "ambiguous", "candidateIds": ["new:b", "oda"]},
                },
                {"proposal": _brandt("new:n", "Neu"), "resolution": {"outcome": "create"}},
            ],
        }
        ids = open_choice_ids([earlier])
        self.assertEqual(ids, {"new:b"})
        kept = without_open_candidates(again, ids)
        self.assertEqual(
            kept["proposalEnvelopes"][0]["resolution"]["candidateIds"], ["new:b", "oda"]
        )
        self.assertEqual(kept["proposalEnvelopes"][1], again["proposalEnvelopes"][1])


NAMES = [f"{first} {last}" for first in ("Alma", "Bruno", "Cilly", "Detlef", "Edda", "Fritjof")
         for last in ("Berg", "Kahl", "Dorn", "Ruh", "Lomb")]  # fmt: skip


def _cut_reply(names: list[str]) -> str:
    """A reply as WebLLM wrote it: proposals first, the list running on until the limit."""
    items = [
        json.dumps(_brandt(f"new:{index}", name), ensure_ascii=False)
        for index, name in enumerate(names)
    ]
    return '{"proposals": [' + ", ".join(items) + ', {"kind": "create_el'


class CutAtLimitTests(unittest.TestCase):
    def cut_runtime(self, content: str):
        runtime, inference = _helper().relay(0.9)

        def cut(payload):
            inference.calls.append(payload)
            raise IncompleteInferenceResponse(content, "length")

        inference.invoke = cut
        return runtime, inference

    def test_parts_cut_at_their_limit_keep_their_whole_proposals(self):
        manuscript, chapter_id, _ = marked_chapter(11000)
        runtime, inference = self.cut_runtime(_cut_reply(NAMES))
        result = runtime.complete(
            EXTRACTION, manuscript, FIGURES, chapter_ids=[chapter_id], mode="world_extraction"
        )
        # Every part was cut with a full list, one call each, no growth and no repair (seven or
        # more in a row).
        self.assertGreaterEqual(len(inference.calls), 7)
        self.assertEqual(len({call["max_tokens"] for call in inference.calls}), 1)
        names = {p["element"]["name"] for p in result["proposals"]}
        self.assertEqual(names, set(NAMES[:EXTRACTION_PART_PROPOSALS]))

    def test_a_cut_reply_without_a_whole_proposal_still_fails(self):
        manuscript, chapter_id, _ = marked_chapter(300)
        runtime, _ = self.cut_runtime('{"proposals": [{"kind": "create_el')
        with self.assertRaises(InferenceValidationError):
            runtime.complete(
                EXTRACTION, manuscript, FIGURES, chapter_ids=[chapter_id], mode="world_extraction"
            )

    def test_only_an_extraction_answer_is_read_after_a_cut(self):
        from quiltor.modules.assistant.schemas import json_schema_format, reply_schema

        runtime, _ = self.cut_runtime(_cut_reply(NAMES[:3]))
        chat = {
            "messages": [],
            "max_tokens": 900,
            "response_format": json_schema_format(reply_schema()),
        }
        with self.assertRaises(InferenceValidationError):
            runtime._invoke_with_growth(chat, 8000)
        extraction = json_schema_format(reply_schema(proposals_first=True))
        extraction.trim_proposals = EXTRACTION_PART_PROPOSALS
        kept = runtime._invoke_with_growth({**chat, "response_format": extraction}, 8000)
        self.assertEqual([p["element"]["name"] for p in kept["proposals"]], NAMES[:3])

    def grow(self, second, prompt_tokens=1000):
        """The names kept and the output limits asked for, when the first answer is cut after
        two proposals and ``second`` answers the call with more room."""
        from quiltor.modules.assistant.schemas import json_schema_format, reply_schema

        runtime, inference = _helper().relay(0.9)
        answers = iter([IncompleteInferenceResponse(_cut_reply(NAMES[:2]), "length"), second])

        def answer(payload):
            inference.calls.append(payload)
            reply = next(answers)
            if isinstance(reply, Exception):
                raise reply
            return reply

        inference.invoke = answer
        extraction = json_schema_format(reply_schema(proposals_first=True))
        extraction.trim_proposals = EXTRACTION_PART_PROPOSALS
        payload = {"messages": [], "max_tokens": 900, "response_format": extraction}
        kept = runtime._invoke_with_growth(payload, prompt_tokens)
        names = [p["element"]["name"] for p in kept["proposals"]]
        return names, [call["max_tokens"] for call in inference.calls]

    def test_a_cut_part_with_a_short_list_is_asked_again_with_more_room(self):
        # T-395 (F-369-5): it kept its two proposals although the room for the rest was there.
        proposals = [_brandt(f"new:{index}", name) for index, name in enumerate(NAMES[:4])]
        whole = {"proposals": proposals, "citations": [], "message": "ok"}
        self.assertEqual(self.grow(whole), (NAMES[:4], [900, 1800]))

    def test_a_longer_answer_that_is_no_better_costs_nothing(self):
        cut = IncompleteInferenceResponse
        for label, second, names in (
            ("cut later", cut(_cut_reply(NAMES[:3]), "length"), NAMES[:3]),
            ("cut earlier", cut(_cut_reply(NAMES[:1]), "length"), NAMES[:2]),
            ("late", InferenceTimeoutError(30), NAMES[:2]),
            ("gone", InferenceUnavailableError("no engine"), NAMES[:2]),
            ("unreadable", InferenceValidationError("schema"), NAMES[:2]),
        ):
            with self.subTest(label):
                self.assertEqual(self.grow(second), (names, [900, 1800]))

    def test_a_cut_part_without_more_room_is_not_asked_again(self):
        self.assertEqual(self.grow(None, prompt_tokens=8000), (NAMES[:2], [900]))

    def test_a_cancelled_longer_answer_keeps_nothing(self):
        with self.assertRaises(InferenceUnavailableError):
            self.grow(InferenceUnavailableError("cancelled"))

    def test_a_cut_chat_reply_is_not_read(self):
        from quiltor.modules.assistant.schema_check import leading_proposals

        self.assertEqual(leading_proposals('{"message": "a", "proposals": [{"kind": "x"}'), [])
        self.assertEqual(leading_proposals(_cut_reply(NAMES[:2]))[1]["tempId"], "new:1")


if __name__ == "__main__":
    unittest.main()
