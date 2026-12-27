"""What `AssistantRuntime.complete` answers by itself, and what it says of its proposals (T-675).

Every request takes the whole path; the model is a list of replies, and an empty list means that
no reply may be asked for.
"""

from __future__ import annotations

import unittest
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.infrastructure.inference.token_cache import BoundedTokenCountCache
from quiltor.modules.assistant import AssistantRuntime
from quiltor.modules.assistant.completion import MODEL_CONTEXT_TOKENS, merge_extraction_parts
from tests.python.test_assistant_runtime import FakeInference, _Progress, _ReadTools

TAREK = {"id": "tarek", "name": "Tarek Venn", "type": "person"}
MARA = {"id": "mara", "name": "Mara", "type": "person"}
CHAPTERS = {
    "chapters": [
        {"id": "c1", "title": "Eins", "body": "a"},
        {"id": "c2", "title": "Zwei", "body": "b"},
    ]
}
READ_STEP = {
    "action": "tool_calls",
    "toolCalls": [{"name": "resolve_entity", "arguments": {}}],
}


def world(*nodes: dict[str, Any], edges: tuple[dict[str, Any], ...] = ()) -> dict[str, Any]:
    return {"nodes": list(nodes), "edges": list(edges), "timeline": []}


def reply(*proposals: dict[str, Any], citations: tuple[str, ...] = ()) -> dict[str, Any]:
    return {"message": "Fertig.", "citations": list(citations), "proposals": list(proposals)}


def new_person(name: str) -> dict[str, Any]:
    return {
        "kind": "create_element",
        "tempId": f"new:{name.casefold()}",
        "element": {"type": "person", "name": name},
    }


def read_result(*, read_only: bool) -> tuple[dict[str, Any], ...]:
    """What the read tool gives back; one that is not read-only is refused by the loop."""
    return (
        {
            "name": "resolve_entity",
            "ok": True,
            "readOnly": read_only,
            "sideEffectFree": True,
            "worldRevision": 0,
            "result": {"status": "resolved", "resolvedId": "tarek"},
        },
    )


class FinishingInference(FakeInference):
    """Reports with every answer why it ended, as the local engine does."""

    def invoke(self, payload):
        return {**super().invoke(payload), "_runtime": {"finishReason": "stop"}}


class ReplyTestCase(unittest.TestCase):
    def ask(
        self,
        question: str,
        figures: dict[str, Any],
        *replies: dict[str, Any],
        read: tuple[dict[str, Any], ...] | None = None,
        **options: Any,
    ) -> dict[str, Any]:
        self.inference = FinishingInference(replies, tokens=10)
        self.runtime = AssistantRuntime(
            Path("."),
            Path("."),
            self.inference,
            progress=_Progress(),
            read_tools=_ReadTools([read] if read else None),
            token_cache=BoundedTokenCountCache(),
        )
        return self.runtime.complete(question, options.pop("manuscript", {}), figures, **options)

    def step(self, result: dict[str, Any], name: str) -> dict[str, Any]:
        return next(item for item in result["agentTrace"] if item["step"] == name)


class ReplyWithoutModelTests(ReplyTestCase):
    def test_an_audit_is_answered_from_the_world(self):
        knows = {"id": "r", "from": "tarek", "to": "mara", "label": "kennt", "directed": False}
        result = self.ask("Prüfe alle Beziehungen.", world(TAREK, MARA, edges=(knows,)))
        self.assertEqual(self.inference.calls, [])
        self.assertEqual(result["messageKey"], "auditNoIssues")
        self.assertEqual(result["messageParams"]["elements"], 2)
        self.assertEqual(result["messageParams"]["relationships"], 1)
        self.assertEqual(result["citations"], ["relationship:r"])
        self.assertEqual([item["id"] for item in result["sources"]], ["relationship:r"])
        self.assertEqual(result["proposals"], [])
        self.assertEqual(self.step(result, "verify")["inspected"]["elements"], 2)

    def test_two_named_elements_are_asked_about_before_one_is_created(self):
        result = self.ask("Lege eine neue Figur zu Tarek Venn und Mara an.", world(TAREK, MARA))
        self.assertEqual(self.inference.calls, [])
        self.assertEqual(result["messageKey"], "whichElementDoYouMean")
        self.assertEqual(
            [item["id"] for item in result["clarification"]["candidates"]], ["tarek", "mara"]
        )
        self.assertEqual(result["proposals"], [])
        self.assertEqual(self.step(result, "preflight")["reason"], "ambiguous element")

    def test_an_element_that_exists_is_not_created_again(self):
        result = self.ask("Lege Tarek Venn als Figur an.", world(TAREK))
        self.assertEqual(self.inference.calls, [])
        self.assertEqual(result["messageKey"], "duplicateElementExists")
        self.assertEqual(result["messageParams"], {"name": "Tarek Venn"})
        self.assertTrue(result["message"].startswith("„Tarek Venn“ existiert bereits."))
        self.assertEqual(result["citations"], ["element:tarek"])
        self.assertEqual([item["id"] for item in result["sources"]], ["element:tarek"])
        self.assertEqual(result["proposals"], [])
        self.assertEqual(self.step(result, "preflight")["reason"], "existing element")

    def test_a_change_over_the_whole_book_asks_for_chapters_first(self):
        result = self.ask(
            "Erstelle für alle Kapitel neue Figuren.", world(TAREK), manuscript=CHAPTERS
        )
        self.assertEqual(self.inference.calls, [])
        self.assertEqual(result["messageKey"], "broadScopeMessage")
        self.assertEqual(result["messageParams"]["chapterCount"], 2)
        self.assertEqual(result["broadScope"]["chapterCount"], 2)
        self.assertGreater(result["broadScope"]["estimateSeconds"], 0)
        self.assertEqual(result["proposals"], [])
        self.assertEqual(self.step(result, "preflight")["reason"], "broad scope")

    def test_a_pronoun_for_two_elements_is_asked_about(self):
        history = [
            {
                "role": "assistant",
                "content": "Tarek und Mara.",
                "references": ["element:tarek", "element:mara"],
            }
        ]
        result = self.ask("Was macht er?", world(TAREK, MARA), history=history)
        self.assertEqual(self.inference.calls, [])
        self.assertEqual(result["message"], "Welches Element meinst du?")
        self.assertEqual(result["messageKey"], "whichElementDoYouMean")
        self.assertEqual(
            {item["id"] for item in result["clarification"]["candidates"]}, {"tarek", "mara"}
        )
        self.assertEqual(self.step(result, "clarification")["candidateCount"], 2)


class OfferedProposalsTests(ReplyTestCase):
    def assert_offered(self, result: dict[str, Any], title: str) -> None:
        self.assertEqual(
            result["message"],
            "2 zusammengehörige Änderungen als prüfbarer Vorschlag vorbereitet. "
            "Es wurde noch nichts angewendet.",
        )
        self.assertEqual(result["messageKey"], "proposalsPreparedMany")
        self.assertEqual(result["messageParams"], {"n": 2})
        self.assertEqual(
            result["proposalGroup"], {"id": "task", "title": title, "proposalIndexes": [0, 1]}
        )

    def test_two_proposals_are_offered_as_one_group(self):
        question = "Lege Igor und Nova als neue Figuren an."
        result = self.ask(question, world(TAREK), reply(new_person("Igor"), new_person("Nova")))
        self.assertEqual(len(result["proposals"]), 2)
        self.assert_offered(result, question)

    def test_one_proposal_is_offered_as_one(self):
        result = self.ask("Lege Igor als neue Figur an.", world(TAREK), reply(new_person("Igor")))
        self.assertEqual(result["messageKey"], "proposalsPreparedOne")
        self.assertEqual(result["messageParams"], {"n": 1})
        self.assertEqual(result["proposalGroup"]["proposalIndexes"], [0])

    def test_the_proposals_of_merged_parts_are_offered_as_one_group(self):
        def part(name: str) -> dict[str, Any]:
            return {
                **reply(new_person(name)),
                "messageKey": "proposalsPreparedOne",
                "messageParams": {"n": 1},
                "proposalGroup": {"id": "task", "title": "Kapitel lesen", "proposalIndexes": [0]},
            }

        merged = merge_extraction_parts([part("Igor"), part("Nova")])
        self.assertEqual(
            [item["element"]["name"] for item in merged["proposals"]], ["Igor", "Nova"]
        )
        self.assert_offered(merged, "Kapitel lesen")


class ExistingEntryTests(ReplyTestCase):
    def test_an_alias_of_an_element_is_named_in_the_language_of_the_request(self):
        known = {**TAREK, "aliases": [{"alias": "Der Falke", "source": "manual"}]}
        for language, message in (
            (
                "de",
                "„Tarek Venn“ existiert bereits. Deshalb habe ich kein doppeltes Element "
                "vorgeschlagen.",
            ),
            (
                "en",
                "“Tarek Venn” already exists, so I did not propose a duplicate element.",
            ),
        ):
            with self.subTest(language):
                result = self.ask(
                    "Lege die neue Figur aus dem ausgewählten Text an.",
                    world(known),
                    reply(new_person("Der Falke")),
                    language=language,
                )
                self.assertEqual(result["message"], message)
                self.assertEqual(result["messageKey"], "duplicateElementExists")
                self.assertEqual(result["messageParams"], {"name": "Tarek Venn"})

    def test_a_relationship_that_exists_is_a_matching_entry(self):
        knows = {"from": "tarek", "to": "mara", "label": "kennt", "directed": False}
        look = {"lineStyle": "solid", "relationshipKind": "general", "color": "auto"}
        figures = world(TAREK, MARA, edges=({"id": "r", **knows},))
        for language, message in (
            (
                "de",
                "Ein passender Eintrag existiert bereits. Deshalb habe ich keine doppelte "
                "Änderung vorgeschlagen.",
            ),
            ("en", "A matching entry already exists, so I did not propose a duplicate change."),
        ):
            with self.subTest(language):
                result = self.ask(
                    "Erstelle eine Beziehung zwischen Tarek Venn und Mara: kennt.",
                    figures,
                    reply({"kind": "create_relationship", "relationship": {**knows, **look}}),
                    language=language,
                )
                self.assertEqual(result["message"], message)
                self.assertNotIn("messageKey", result)
                self.assertEqual(result["proposals"], [])


class MetricsTests(ReplyTestCase):
    def ask_for_a_quarter_second(self, *args: Any, **options: Any) -> dict[str, Any]:
        # Read twice: when the request begins and when its metrics are written.
        clock = SimpleNamespace(monotonic=iter([10.0, 10.25]).__next__)
        with patch("quiltor.modules.assistant.completion.time", clock):
            return self.ask(*args, **options)

    def assert_metrics(self, result: dict[str, Any], **expected: int) -> None:
        metrics = self.step(result, "metrics")
        self.assertEqual({key: metrics[key] for key in expected}, expected)
        self.assertEqual(metrics["contextTokens"], MODEL_CONTEXT_TOKENS)
        self.assertEqual(metrics["outputBudget"], self.inference.calls[-1]["max_tokens"])
        self.assertEqual(metrics["durationMs"], 250)
        self.assertEqual(metrics["finishReason"], "stop")
        self.assertEqual(metrics["tokenCache"], self.runtime.token_cache.stats())

    def test_a_question_that_needs_analysis_is_planned_by_the_model(self):
        plan = {
            "goal": "Zögern erklären",
            "steps": ["Tarek lesen"],
            "searchQueries": ["Hafen"],
            "requiredKinds": [],
        }
        result = self.ask_for_a_quarter_second(
            "Warum zögert Tarek Venn?",
            world(TAREK),
            plan,
            reply(citations=("element:tarek", "element:unknown")),
        )
        self.assertEqual(len(self.inference.calls), 2)
        self.assertEqual(self.step(result, "plan")["planner"], "model")
        self.assertEqual(self.step(result, "plan")["goal"], "Zögern erklären")
        self.assertEqual(self.step(result, "search_world")["query"], "Hafen")
        self.assert_metrics(
            result, plannerCalls=1, answerCalls=1, repairCalls=0, discardedCitations=1
        )

    def test_a_plain_question_is_planned_without_the_model(self):
        result = self.ask_for_a_quarter_second("Wie geht es Tarek?", world(TAREK), reply())
        self.assertEqual(len(self.inference.calls), 1)
        self.assertEqual(self.step(result, "plan")["planner"], "deterministic")
        self.assert_metrics(
            result, plannerCalls=0, answerCalls=1, repairCalls=0, discardedCitations=0
        )

    def test_a_repaired_answer_counts_its_repair(self):
        # `ask` builds the runtime, so the fallback is taken away on the class.
        with patch.object(AssistantRuntime, "_forced_proposal", lambda *_args: None):
            result = self.ask_for_a_quarter_second(
                "Lege Igor als neue Figur an.", world(TAREK), reply(), reply(new_person("Igor"))
            )
        self.assertEqual(len(self.inference.calls), 2)
        self.assert_metrics(result, plannerCalls=0, answerCalls=1, repairCalls=1)

    def test_a_read_round_counts_the_tokens_of_its_results(self):
        result = self.ask_for_a_quarter_second(
            "Wie geht es Tarek?",
            world(TAREK),
            READ_STEP,
            {"action": "final", "final": reply()},
            read=read_result(read_only=True),
        )
        self.assert_metrics(
            result, plannerCalls=0, answerCalls=1, toolRounds=1, toolCalls=1, toolResultTokens=10
        )

    def test_a_refused_read_step_is_said_and_counted(self):
        for language, message in (
            (
                "de",
                "Der sichere Leseschritt konnte nicht abgeschlossen werden. "
                "Es wurde kein Vorschlag erzeugt.",
            ),
            ("en", "The safe read step could not be completed. No proposal was created."),
        ):
            with self.subTest(language):
                result = self.ask_for_a_quarter_second(
                    "Wie geht es Tarek?",
                    world(TAREK),
                    READ_STEP,
                    read=read_result(read_only=False),
                    language=language,
                )
                self.assertEqual(result["message"], message)
                self.assertEqual(result["proposals"], [])
                # The round and the answer it was for.
                self.assert_metrics(
                    result, plannerCalls=0, answerCalls=2, toolRounds=1, toolResultTokens=0
                )


if __name__ == "__main__":
    unittest.main()
