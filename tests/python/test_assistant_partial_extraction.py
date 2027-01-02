"""A failed part of a world extraction costs its own stretch, not the whole job (T-416).

No test waits for a fixed time: the relay tests use a clock that stands still and wait for the
ticket they need.
"""

from __future__ import annotations

import json
import math
import re
import tempfile
import threading
import time
import unittest
from collections.abc import Callable
from contextlib import suppress
from pathlib import Path
from typing import Any, cast
from unittest import mock

import _isolation  # noqa: F401

from quiltor.domain.story_world.knowledge import KnowledgeChunk, chapter_parts
from quiltor.infrastructure.inference.shared.contract import count_tokens, invoke_chat
from quiltor.infrastructure.inference.token_cache import BoundedTokenCountCache
from quiltor.infrastructure.persistence.assistant_jobs import AssistantJobStore
from quiltor.modules.assistant import AssistantRuntime, completion
from quiltor.modules.assistant.engines import ClientEngineFailure
from quiltor.modules.assistant.extraction_run import (
    ExtractionRun,
    start_positions,
    starts_with,
    whereabouts,
)
from quiltor.modules.assistant.jobs import AssistantJobRunner, classify_assistant_error
from quiltor.modules.assistant.ports import (
    ChapterTooLongError,
    ExtractionIncompleteError,
    ExtractionPartFailedError,
    InferenceContextTooLargeError,
    InferenceDeadlineError,
    InferenceTimeoutError,
    InferenceUnavailableError,
    InferenceValidationError,
)
from tests.python.narrowing import present
from tests.python.test_assistant_budget import (
    EXTRACTION,
    FIGURES,
    PART_CALLS,
    REPLY,
    marked_chapter,
)
from tests.python.test_assistant_jobs import (
    WORLD_ID,
    FakeAssistant,
    FakeInteractionLogger,
    FakeWorldAccess,
    SilentLogger,
    TestMetrics,
    create_world_file,
    execution,
    intent,
)
from tests.python.test_assistant_relay_engine import PATIENCE, _output
from tests.python.test_assistant_relay_resume import ResumeTestCase
from tests.python.test_assistant_runtime import _Progress, _ReadTools
from tests.python.test_contract import PEG_FORMAT_500, http_error
from tools.evaluation.assistant import run_t307

Failure = Exception | None


def body(letter: str) -> str:
    return f"Beginn {letter}{letter}{letter} am Hafen, und danach geschah noch vieles mehr."


def person(name: str) -> dict[str, Any]:
    return {
        "kind": "create_element",
        "tempId": f"new:{name.lower()}",
        "element": {"type": "person", "name": name},
    }


NAMES = {"A": "Alrun", "B": "Bertolt", "C": "Cosima", "D": "Dankwart", "E": "Eilika",
         "F": "Falk", "G": "Gesine", "H": "Hartmut", "I": "Ingeborg"}  # fmt: skip


class Engine:
    """Answers a call by the chapter it carries: ``failures[letter]`` fails all its calls."""

    identity = "http://mock"

    def __init__(self, failures: dict[str, Callable[[], Exception]] | None = None) -> None:
        self.failures = failures or {}
        self.calls: list[str] = []
        self.payloads: list[Any] = []
        self.heavy: set[str] = set()
        self.after: Callable[[str], None] = lambda _letter: None
        self.reply: Callable[[str], dict[str, Any]] = lambda letter: {
            **REPLY,
            "proposals": [person(NAMES[letter])],
        }

    def reload(self) -> None:
        pass

    def status(self) -> dict[str, Any]:
        return {"available": True}

    def close(self) -> None:
        pass

    def count_tokens(self, text: str) -> int:
        return 3600 if text in self.heavy else max(1, len(text) // 4)

    def invoke(self, payload: Any) -> dict[str, Any]:
        content = payload["messages"][-1]["content"]
        letter = next(item for item in NAMES if f"Beginn {item * 3}" in json.dumps(payload))
        self.calls.append(letter)
        self.payloads.append(content)
        failure = self.failures.get(letter)
        if failure is not None:
            exc = failure()
            self.after(letter)
            raise exc
        self.after(letter)
        return self.reply(letter)


def runtime_for(engine: Any) -> AssistantRuntime:
    return AssistantRuntime(
        Path("."),
        Path("."),
        engine,
        progress=cast(Any, _Progress()),
        read_tools=cast(Any, _ReadTools()),
        token_cache=BoundedTokenCountCache(),
    )


def extract(
    engine: Engine, letters: str, figures: dict[str, Any] | None = None, **options: Any
) -> dict[str, Any]:
    """One group per letter, each of one part, over the route the product takes."""
    engine.heavy = {body(letter) for letter in letters}
    chapters = [
        {"id": f"c-{letter}", "title": f"Kapitel {letter}", "body": body(letter)}
        for letter in letters
    ]
    return runtime_for(engine).complete(
        EXTRACTION,
        {"chapters": chapters},
        figures or {"nodes": [], "edges": [], "timeline": []},
        chapter_ids=[str(chapter["id"]) for chapter in chapters],
        mode="world_extraction",
        run_batches=True,
        **options,
    )


def names(result: dict[str, Any]) -> list[str]:
    return [item["element"]["name"] for item in result["proposals"]]


def missing(result: dict[str, Any]) -> list[tuple[str, str, str]]:
    return [
        (item["chapterId"], item["scope"], item["reason"])
        for item in result["extraction"].get("missing", [])
    ]


def late() -> Exception:
    return InferenceTimeoutError(30)


class PerJobTests(unittest.TestCase):
    """F-416-1."""

    def test_one_failed_group_of_nine_keeps_the_other_eight(self):
        engine = Engine({"G": late})
        result = extract(engine, "ABCDEFGHI")
        self.assertEqual(names(result), [NAMES[item] for item in "ABCDEFHI"])
        self.assertEqual(missing(result), [("c-G", "chapter", "timeout")])
        self.assertIs(result["extraction"]["complete"], False)
        self.assertEqual(engine.calls.count("G"), 2)

    def test_a_failed_first_group_does_not_fail_the_job(self):
        result = extract(Engine({"A": late}), "AB")
        self.assertEqual(names(result), [NAMES["B"]])
        self.assertEqual(missing(result), [("c-A", "chapter", "timeout")])

    def test_an_open_card_of_one_group_takes_a_shorter_form_in_the_next(self):
        # F-N1s6-1 (T-397): which cards are open is known across the chapter groups of the job.
        def brandt(name: str) -> dict[str, Any]:
            return {**person(name), "tempId": "new:b"}

        knows_iven = {
            "kind": "create_relationship",
            "relationship": {
                "from": "new:b", "to": "iven", "label": "kennt", "directed": True,
                "lineStyle": "solid", "relationshipKind": "general", "color": "auto",
            },
        }  # fmt: skip
        proposals = {"A": [brandt("Herr Brandt")], "B": [brandt("Brandt"), knows_iven]}
        engine = Engine()
        engine.reply = lambda letter: {**REPLY, "proposals": proposals[letter]}
        karl = {"id": "x-karl", "type": "person", "name": "Karl Brandt"}
        result = extract(engine, "AB", {**FIGURES, "nodes": [*FIGURES["nodes"], karl]})
        self.assertEqual(engine.calls, ["A", "B"])
        self.assertEqual(result["extraction"]["groupCount"], 2)
        cards = [item for item in result["proposals"] if item["kind"] == "create_element"]
        self.assertEqual(
            [(item["tempId"], item["element"]["name"]) for item in cards],
            [("new:b", "Herr Brandt")],
        )
        ends = [
            (item["relationship"]["from"], item["relationship"]["to"])
            for item in result["proposals"]
            if item["kind"] == "create_relationship"
        ]
        self.assertEqual(ends, [("new:b", "iven")])

    def test_a_job_without_one_answered_part_fails_with_its_first_error(self):
        engine = Engine({"A": late, "B": lambda: ClientEngineFailure("provider_error", "401")})
        with self.assertRaises(InferenceTimeoutError) as raised:
            extract(engine, "AB")
        self.assertEqual(classify_assistant_error(raised.exception), "timeout")

    def test_two_failed_parts_in_a_row_end_the_job_across_the_group_border(self):
        engine = Engine({"B": late, "C": late})
        result = extract(engine, "ABCD")
        self.assertEqual(
            missing(result),
            [
                ("c-B", "chapter", "timeout"),
                ("c-C", "chapter", "timeout"),
                ("c-D", "chapter", "stopped"),
            ],
        )
        self.assertNotIn("D", engine.calls)

    def test_an_answered_part_between_two_failures_goes_on(self):
        result = extract(Engine({"A": late, "C": late}), "ABCD")
        self.assertEqual(names(result), [NAMES["B"], NAMES["D"]])
        self.assertEqual(
            missing(result), [("c-A", "chapter", "timeout"), ("c-C", "chapter", "timeout")]
        )

    def test_a_part_without_proposals_is_not_a_failed_one(self):
        engine = Engine()
        engine.reply = lambda letter: REPLY
        result = extract(engine, "ABC")
        self.assertNotIn("missing", result["extraction"])
        engine = Engine({"A": late, "C": late})
        engine.reply = lambda letter: REPLY
        # B, without proposals, also sets the counter back: D is still asked.
        result = extract(engine, "ABCD")
        self.assertIn("D", engine.calls)
        self.assertEqual(result["message"], "Im gelesenen Teil wurde nichts Neues gefunden.")

    def test_a_chat_run_in_groups_still_fails_as_a_whole(self):
        engine = Engine({"B": late})
        engine.heavy = {body("A"), body("B")}
        chapters = [{"id": f"c-{x}", "title": x, "body": body(x)} for x in "AB"]
        engine.reply = lambda letter: {"step": {"action": "final", "final": REPLY}}
        with self.assertRaises(InferenceTimeoutError):
            runtime_for(engine)._run_batches(
                "Was geschieht?", {"chapters": chapters}, {"nodes": []}, None, None
            )

    def test_only_an_extraction_hands_its_state_to_its_groups(self):
        for mode, expected in (("chat", False), ("world_extraction", True)):
            with self.subTest(mode):
                runtime = runtime_for(Engine())
                options: list[dict[str, Any]] = []

                def complete(*_args: Any, seen: Any = options, **given: Any) -> dict[str, Any]:
                    seen.append(given)
                    return dict(REPLY)

                runtime.complete = complete  # type: ignore[method-assign]
                chapters = {"chapters": [{"id": "c-A", "title": "A", "body": body("A")}]}
                runtime._run_batches("Frage", chapters, {"nodes": []}, None, None, mode=mode)
                self.assertEqual(["run" in given for given in options], [expected])

    def test_an_extraction_without_groups_fails_with_its_own_first_error(self):
        chapters = [{"id": "c-A", "title": "A", "body": body("A")}]
        with self.assertRaises(InferenceTimeoutError):
            runtime_for(Engine({"A": late})).complete(
                EXTRACTION,
                {"chapters": chapters},
                {"nodes": [], "edges": [], "timeline": []},
                chapter_ids=["c-A"],
                mode="world_extraction",
            )


class PerFailureTests(unittest.TestCase):
    """Section 3 of the plan, line by line."""

    def check(self, failure: Callable[[], Exception], calls: int, reason: str, stops: bool):
        engine = Engine({"B": failure})
        result = extract(engine, "ABC")
        expected = [("c-B", "chapter", reason)]
        if stops:
            expected.append(("c-C", "chapter", "stopped"))
        self.assertEqual(missing(result), expected)
        self.assertEqual(engine.calls.count("B"), calls)
        self.assertEqual("C" in engine.calls, not stops)
        self.assertEqual(result["extraction"]["missing"][0]["chapterTitle"], "Kapitel B")

    def raised_for(self, status: int, body: Any) -> Exception:
        """What the adapter raises when its server answers with this."""
        with (
            mock.patch(
                "quiltor.infrastructure.inference.shared.contract.urllib.request.urlopen",
                side_effect=http_error(status, body),
            ),
            self.assertRaises(RuntimeError) as raised,
        ):
            invoke_chat("http://mock", {"messages": []})
        return raised.exception

    def test_what_is_tried_once_more_and_then_missing(self):
        busy = self.raised_for(503, {"error": {"message": "Loading model"}})
        cases: list[tuple[str, Callable[[], Exception], int]] = [
            ("timeout", late, 2),
            ("validation", lambda: InferenceValidationError("schema: $"), 2 * PART_CALLS),
            ("engine", lambda: ClientEngineFailure("provider_error", "401"), 2),
            # As the adapter raises it: a busy server is not a gone one (T-245).
            ("engine", lambda: busy, 2),
            ("other", lambda: ClientEngineFailure("gpu_on_fire"), 2),
            ("other", lambda: RuntimeError("unexpected"), 2),
        ]
        for reason, failure, calls in cases:
            with self.subTest(reason=reason, failure=repr(failure())):
                self.check(failure, calls, reason, stops=False)

    def test_a_busy_tokenizer_is_asked_once_more_before_the_part_is_missing(self):
        # As the adapter raises it, before anything of the part went to the model.
        loading = {"error": {"message": "Loading model"}}

        class BusyBeforeB(Engine):
            busy = 0

            def count_tokens(self, text: str) -> int:
                if not self.busy or self.calls != ["A"] or "TASK CONTRACT:" not in text:
                    return super().count_tokens(text)
                self.busy -= 1
                with mock.patch(
                    "quiltor.infrastructure.inference.shared.contract.urllib.request.urlopen",
                    side_effect=http_error(503, loading),
                ):
                    return count_tokens("http://mock", text)

        for busy, calls, lost in (
            (1, ["A", "B", "C"], []),
            (2, ["A", "C"], [("c-B", "chapter", "engine")]),
        ):
            with self.subTest(busy=busy):
                engine = BusyBeforeB()
                engine.busy = busy
                result = extract(engine, "ABC")
                self.assertEqual(engine.busy, 0)
                self.assertEqual(engine.calls, calls)
                self.assertEqual(missing(result), lost)

    def test_an_answer_its_server_cannot_parse_costs_its_part_after_six_calls(self):
        # T-403: llama-server's 500 for an unparsable answer, as the adapter raises it. All six
        # calls are meant (D-267): asking again is better than losing the part.
        failure = self.raised_for(500, PEG_FORMAT_500)
        self.check(lambda: failure, 6, "validation", stops=False)

    def test_what_is_not_tried_again_and_missing(self):
        cases: list[tuple[str, Callable[[], Exception]]] = [
            ("context_too_large", lambda: InferenceContextTooLargeError("window")),
            ("timeout", lambda: InferenceDeadlineError(1200)),
        ]
        for reason, failure in cases:
            with self.subTest(reason=reason):
                self.check(failure, 1, reason, stops=False)

    def test_a_gone_engine_is_tried_once_more_and_ends_the_job(self):
        for failure in (
            lambda: ClientEngineFailure("engine_unavailable", "device lost"),
            lambda: InferenceUnavailableError("The local model is unreachable"),
        ):
            with self.subTest(repr(failure())):
                self.check(failure, 2, "engine", stops=True)

    def test_work_nobody_picks_up_ends_the_job_at_once(self):
        self.check(lambda: ClientEngineFailure("client_unavailable"), 1, "not_picked_up", True)

    def test_a_failure_before_the_prompt_ends_only_its_group(self):
        # No retry, and not counted as one of two in a row: B, C and D fail, E still runs.
        engine = Engine()
        count = completion.build_knowledge
        tried: list[str] = []

        def broken(manuscript: Any, *args: Any) -> Any:
            chapters = [str(item["id"]) for item in manuscript["chapters"]]
            if len(chapters) == 1 and chapters[0] in {"c-B", "c-C", "c-D"}:
                tried.append(chapters[0])
                raise KeyError("broken")
            return count(manuscript, *args)

        with mock.patch.object(completion, "build_knowledge", side_effect=broken):
            result = extract(engine, "ABCDE")
        self.assertEqual(names(result), [NAMES["A"], NAMES["E"]])
        self.assertEqual(tried, ["c-B", "c-C", "c-D"])
        self.assertEqual({item[2] for item in missing(result)}, {"other"})

    def test_a_chapter_too_long_ends_only_its_group_and_counts_as_unread(self):
        # The error falls after the context is fixed: what was packed was never sent.
        for error, reason in (
            (ChapterTooLongError("about 30 parts"), "too_long"),
            (ExtractionIncompleteError("No part of the chapter fits"), "other"),
        ):
            with self.subTest(type(error).__name__):
                estimates: list[Any] = [1, error, error, 1]
                with mock.patch.object(
                    completion, "_parts_needed", side_effect=estimates
                ) as needed:
                    result = extract(Engine(), "ABCD")
                self.assertEqual(names(result), [NAMES["A"], NAMES["D"]])
                self.assertEqual(
                    missing(result), [("c-B", "chapter", reason), ("c-C", "chapter", reason)]
                )
                self.assertEqual(needed.call_count, 4)

    def test_the_time_of_the_whole_job_ends_it_through_two_in_a_row(self):
        engine = Engine(dict.fromkeys("BCD", lambda: InferenceDeadlineError(4800)))
        result = extract(engine, "ABCD")
        self.assertEqual(engine.calls, ["A", "B", "C"])
        self.assertEqual([item[2] for item in missing(result)], ["timeout", "timeout", "stopped"])

    def test_the_time_running_out_in_the_first_part_is_incomplete(self):
        engine = Engine({"A": lambda: InferenceDeadlineError(1200)})
        with self.assertRaises(ExtractionIncompleteError) as raised:
            extract(engine, "A")
        self.assertEqual(classify_assistant_error(raised.exception), "extraction_incomplete")

    def test_a_failed_read_step_is_tried_once_more_and_never_an_empty_success(self):
        engine = Engine()
        loop = completion.run_tool_loop
        loops: list[int] = []

        def failing(payload: Any, **options: Any) -> Any:
            loops.append(1)
            if len(loops) in {2, 3}:
                return mock.Mock(failure="unsafe_tool_catalog", trace=[], prompt_tokens=0)
            return loop(payload, **options)

        with mock.patch.object(completion, "run_tool_loop", side_effect=failing):
            result = extract(engine, "ABC")
        self.assertEqual(names(result), [NAMES["A"], NAMES["C"]])
        self.assertEqual(missing(result), [("c-B", "chapter", "other")])
        loops.clear()
        with (
            mock.patch.object(
                completion,
                "run_tool_loop",
                return_value=mock.Mock(failure="unsafe_tool_catalog", trace=[], prompt_tokens=0),
            ),
            self.assertRaises(ExtractionPartFailedError),
        ):
            extract(Engine(), "A")

    def test_a_cancel_discards_everything(self):
        for failure in (
            InferenceUnavailableError("cancelled"),
            ClientEngineFailure("cancelled"),
        ):
            with self.subTest(type(failure).__name__):
                engine = Engine({"B": lambda failure=failure: failure})
                with self.assertRaises(InferenceUnavailableError):
                    extract(engine, "ABC")
                self.assertEqual(engine.calls, ["A", "B"])

    def test_a_cancel_around_the_retry_discards_everything(self):
        # After the first try, so the second never starts; and during the second.
        for tries in (1, 2):
            with self.subTest(tries=tries):
                engine = Engine({"B": late})
                with self.assertRaises(InferenceUnavailableError) as raised:
                    extract(
                        engine,
                        "ABC",
                        should_stop=lambda engine=engine, tries=tries: (
                            engine.calls.count("B") >= tries
                        ),
                    )
                self.assertEqual(str(raised.exception), "cancelled")
                self.assertEqual(engine.calls, ["A", *["B"] * tries])


class LongChapterTests(unittest.TestCase):
    def __init__(self, *args: Any) -> None:
        super().__init__(*args)
        self.cites: list[str] = []

    def engine(self, fails: Callable[[int], Failure]) -> Any:
        """Parts are counted by distinct prompts, so a retry is the same part."""
        seen: list[str] = []
        cites = self.cites

        class Parts(Engine):
            def count_tokens(self, text: str) -> int:
                return max(1, math.ceil(len(text) * 0.9 * 1.1 / 3))

            def invoke(self, payload: Any) -> dict[str, Any]:
                content = payload["messages"][1]["content"]
                if content not in seen:
                    seen.append(content)
                self.payloads.append((seen.index(content) + 1, content))
                failure = fails(seen.index(content) + 1)
                if failure is not None:
                    raise failure
                return {**REPLY, "citations": cites}

        return Parts()

    def run_chapter(self, engine: Any, words: int = 9000, **options: Any):
        manuscript, chapter_id, markers = marked_chapter(words)
        manuscript["chapters"][0]["note"] = ""
        result = runtime_for(engine).complete(
            EXTRACTION,
            manuscript,
            FIGURES,
            chapter_ids=[chapter_id],
            mode="world_extraction",
            **{"run_batches": True, **options},
        )
        return result, manuscript, chapter_id, markers

    def test_a_hole_in_the_middle_is_a_range_and_the_rest_is_read(self):
        for batches in (True, False):
            with self.subTest(run_batches=batches):
                engine = self.engine(lambda part: late() if part == 2 else None)
                result, manuscript, chapter_id, markers = self.run_chapter(
                    engine, run_batches=batches
                )
                self.assertEqual(missing(result), [(chapter_id, "range", "timeout")])
                part_two = next(content for part, content in engine.payloads if part == 2)
                text = " ".join(str(manuscript["chapters"][0]["body"]).split())
                start = result["extraction"]["missing"][0]["startsWith"]
                self.assertIn(start, text)
                first = min(
                    (text.index(marker) for marker in markers if marker in part_two), default=-1
                )
                self.assertLess(abs(text.index(start) - first), 300)
                read = "\n".join(content for part, content in engine.payloads if part != 2)
                unread = [marker for marker in markers if marker not in read]
                # Nothing but the failed part is missing, and that part really is.
                self.assertTrue(unread)
                self.assertEqual([m for m in unread if m not in part_two], [])

    def test_the_evidence_points_at_the_same_places_as_without_a_hole(self):
        _, chapter_id, _ = marked_chapter(1)
        self.cites.append(f"chapter:{chapter_id}:0")
        whole = self.run_chapter(self.engine(lambda part: None))[0]["citations"]
        holed = self.run_chapter(self.engine(lambda part: late() if part == 2 else None))[0]
        self.assertGreater(len(whole), 4)
        self.assertEqual(holed["citations"], [whole[0], *whole[2:]])

    def test_two_failing_parts_in_a_row_leave_the_rest_from_there(self):
        engine = self.engine(lambda part: late() if part >= 2 else None)
        result, _, chapter_id, _ = self.run_chapter(engine)
        # Two adjacent parts with one reason are one entry, the rest has its own.
        self.assertEqual(
            missing(result),
            [(chapter_id, "range", "timeout"), (chapter_id, "from", "stopped")],
        )
        self.assertEqual(len({part for part, _ in engine.payloads}), 3)

    def test_the_last_part_missing_reaches_to_the_end(self):
        probe = self.engine(lambda part: None)
        self.run_chapter(probe, 2000)
        last = max(part for part, _ in probe.payloads)
        engine = self.engine(lambda part: late() if part == last else None)
        result, _, chapter_id, _ = self.run_chapter(engine, 2000)
        self.assertEqual(missing(result), [(chapter_id, "from", "timeout")])

    def test_last_part_of_one_group_and_first_of_the_next_end_the_job(self):
        manuscript, first, _ = marked_chapter(2000)
        for index in (1, 2):
            manuscript["chapters"][index]["body"] = manuscript["chapters"][0]["body"].replace(
                "M0", f"N{index}"
            )
        for chapter in manuscript["chapters"]:
            chapter["note"] = ""
        ids = [str(manuscript["chapters"][index]["id"]) for index in range(3)]
        probe = self.engine(lambda part: None)
        self.run_chapter(probe, 2000)
        last = max(part for part, _ in probe.payloads)
        engine = self.engine(lambda part: late() if part in {last, last + 1} else None)
        result = runtime_for(engine).complete(
            EXTRACTION,
            manuscript,
            FIGURES,
            chapter_ids=ids,
            mode="world_extraction",
            run_batches=True,
        )
        self.assertEqual(
            missing(result),
            [
                (first, "from", "timeout"),
                # Nothing of it was read, so it is one entry with the reason that began it.
                (ids[1], "chapter", "timeout"),
                (ids[2], "chapter", "stopped"),
            ],
        )
        self.assertEqual(max(part for part, _ in engine.payloads), last + 1)

    def test_the_part_limit_leaves_the_rest(self):
        engine = self.engine(lambda part: None)
        with (
            mock.patch.object(completion, "MAX_EXTRACTION_PARTS", 2),
            mock.patch.object(completion, "_parts_needed", return_value=1),
        ):
            result, _, chapter_id, _ = self.run_chapter(engine)
        self.assertEqual(missing(result), [(chapter_id, "from", "too_long")])

    def test_a_part_that_carries_only_the_note(self):
        note = " ".join(f"notiz{index}" for index in range(30))
        seen_note = {"alone": False}

        def fails(part: int) -> Failure:
            content = engine.payloads[-1][1]
            if "notiz0" in content and not re.search(r"M\d{5}", content):
                seen_note["alone"] = True
                return late()
            return None

        engine = self.engine(fails)
        manuscript, chapter_id, _ = marked_chapter(0)
        manuscript["chapters"][0]["note"] = note
        other = str(manuscript["chapters"][1]["id"])
        manuscript["chapters"][1]["body"] = "M00000 " + "wort " * 2800
        result = runtime_for(engine).complete(
            EXTRACTION,
            manuscript,
            FIGURES,
            chapter_ids=[chapter_id, other],
            mode="world_extraction",
            run_batches=True,
        )
        self.assertTrue(seen_note["alone"])
        notes = [item for item in result["extraction"]["missing"] if item["scope"] == "note"]
        self.assertEqual([item["chapterId"] for item in notes], [chapter_id])
        self.assertNotIn("startsWith", notes[0])

    def test_nothing_that_reaches_the_model_is_no_success(self):
        engine = self.engine(lambda part: None)
        with (
            mock.patch.object(
                completion,
                "remaining_manuscript",
                side_effect=lambda current, _ids, _sent: (current, True),
            ),
            self.assertRaises(ExtractionIncompleteError),
        ):
            self.run_chapter(engine)


class MissingFormTests(unittest.TestCase):
    """F-416-2, F-416-5, F-416-6."""

    def test_a_failed_part_of_two_whole_chapters_and_a_note_is_two_entries(self):
        engine = Engine({"A": late})
        engine.heavy = {body("C")}
        chapters = [
            {"id": "c-A", "title": "Der Hafen", "body": body("A"), "note": "Eine Notiz."},
            {"id": "c-B", "title": "", "body": body("B")},
            {"id": "c-C", "title": "Sturm", "body": body("C")},
        ]
        result = runtime_for(engine).complete(
            EXTRACTION,
            {"chapters": chapters},
            {"nodes": [], "edges": [], "timeline": []},
            chapter_ids=["c-A", "c-B", "c-C"],
            mode="world_extraction",
            run_batches=True,
        )
        self.assertEqual(
            result["extraction"]["missing"],
            [
                {"chapterId": "c-A", "chapterTitle": "Der Hafen", "scope": "chapter",
                 "reason": "timeout"},
                {"chapterId": "c-B", "chapterTitle": "Ohne Titel", "scope": "chapter",
                 "reason": "timeout"},
            ],
        )  # fmt: skip

    def test_the_note_of_a_chapter_never_begun_goes_with_the_chapter(self):
        manuscript = {
            "chapters": [
                {"id": "a", "title": "A", "body": "Eins.", "note": "Notiz."},
                {"id": "b", "title": "B", "body": "", "note": "Notiz."},
                {"id": "c", "title": "C", "body": "", "note": ""},
            ]
        }
        run = ExtractionRun()
        run.skip(manuscript, ["a", "b", "c"])
        entries = run.missing(manuscript, ["a", "b", "c"], "de")
        self.assertEqual(
            [(i["chapterId"], i["scope"]) for i in entries], [("a", "chapter"), ("b", "note")]
        )

    def test_a_chapter_lost_in_a_failed_part_with_its_note_is_named_once(self):
        engine = Engine({"B": late})
        engine.heavy = {body("A"), body("B")}
        chapters = [
            {"id": "c-A", "title": "A", "body": body("A")},
            {"id": "c-B", "title": "B", "body": body("B"), "note": "Eine Notiz."},
        ]
        result = runtime_for(engine).complete(
            EXTRACTION,
            {"chapters": chapters},
            {"nodes": [], "edges": [], "timeline": []},
            chapter_ids=["c-A", "c-B"],
            mode="world_extraction",
            run_batches=True,
        )
        self.assertEqual(missing(result), [("c-B", "chapter", "timeout")])

    def test_a_note_is_named_where_the_chapter_was_read_or_is_empty(self):
        manuscript = {
            "chapters": [
                {"id": "a", "title": "A", "body": "Eins zwei.", "note": "Notiz."},
                {"id": "b", "title": "B", "body": "", "note": "Notiz."},
                {"id": "c", "title": "C", "body": "Drei vier.", "note": "Notiz."},
            ]
        }
        run = ExtractionRun()
        run.lost({"a": [], "b": [], "c": [4, 5, 6, 7, 8]}, ["a", "b", "c"], "timeout")
        entries = run.missing(manuscript, ["a", "b", "c"], "de")
        self.assertEqual(
            [(i["chapterId"], i["scope"]) for i in entries],
            [("a", "note"), ("b", "note"), ("c", "from"), ("c", "note")],
        )

    def test_each_of_two_chapters_in_a_failed_part_gets_its_own_place(self):
        # One run over two chapters; a part lost the end of the first and the start of the second.
        manuscript = {
            "chapters": [
                {"id": "a", "title": "A", "body": "Eins zwei drei.\n\nVier fünf sechs."},
                {"id": "b", "title": "B", "body": "Sieben acht neun.\n\nZehn elf zwölf."},
            ]
        }
        positions = start_positions(manuscript, ["a", "b"])
        run = ExtractionRun()
        run.lost({"a": positions["a"][13:], "b": positions["b"][:15]}, ["b"], "timeout")
        entries = run.missing(manuscript, ["a", "b"], "de")
        self.assertEqual(
            [(item["chapterId"], item["scope"], item.get("startsWith")) for item in entries],
            [("a", "from", "Vier fünf sechs."), ("b", "range", "Sieben acht neun."),
             ("b", "note", None)],
        )  # fmt: skip

    def test_adjacent_places_of_one_reason_are_one_entry(self):
        manuscript = {"chapters": [{"id": "a", "title": "A", "body": "Eins zwei drei vier."}]}
        run = ExtractionRun()
        run.lost({"a": [0, 1, 2, 3]}, [], "timeout")
        run.lost({"a": [4, 5, 6, 7]}, [], "timeout")
        run.lost({"a": [8, 9, 10, 11]}, [], "stopped")
        self.assertEqual(
            [(i["startsWith"], i["reason"]) for i in run.missing(manuscript, ["a"], "de")],
            [("Eins zwei", "timeout"), ("drei", "stopped")],
        )

    def test_a_chapter_lost_for_two_reasons_is_lost_once(self):
        manuscript = {"chapters": [{"id": "a", "title": "A", "body": "Eins zwei."}]}
        run = ExtractionRun()
        run.lost({"a": [0, 1, 2, 3]}, [], "timeout")
        run.lost({"a": [4, 5, 6, 7, 8]}, [], "stopped")
        entries = run.missing(manuscript, ["a"], "de")
        self.assertEqual([(i["scope"], i["reason"]) for i in entries], [("chapter", "timeout")])

    def test_a_place_begins_at_its_first_whole_word(self):
        # A paragraph over 1400 characters is cut hard, in the middle of a word.
        text = " ".join(f"Wort{index:04d}" for index in range(400))
        manuscript = {"chapters": [{"id": "a", "title": "A", "body": text}]}
        parts = chapter_parts(text)
        self.assertGreater(len(parts), 2)
        ids = ["a"]
        positions = start_positions(manuscript, ids)
        seen_cut = False
        for count in range(1, len(parts)):
            sent = [
                KnowledgeChunk(f"chapter:a:{index}", "chapter", "A", parts[index], {"id": "a"})
                for index in range(count)
            ]
            _, left, _ = completion.split_positions(manuscript, ids, sent, positions)
            run = ExtractionRun()
            run.lost(left, [], "timeout")
            entry = run.missing(manuscript, ids, "de")[0]
            words = entry["startsWith"].split()
            self.assertEqual(entry["scope"], "from")
            for word in words:
                self.assertRegex(word, r"^Wort\d{4}$")
            # The first whole word after the cut, not some later one.
            cut = sum(len(part) for part in parts[:count])
            seen_cut = seen_cut or (not text[cut].isspace() and not text[cut - 1].isspace())
            self.assertLessEqual(text.index(words[0]) - cut, len("Wort0000 "))
        self.assertTrue(seen_cut)

    def test_a_place_is_short_and_ends_at_a_word(self):
        cases = {
            "eins zwei drei vier fünf sechs sieben acht neun": "eins zwei drei vier fünf sechs "
            "sieben acht",
            "Donaudampfschifffahrtsgesellschaft Hafenmeisterinnenversammlung Ende": (
                "Donaudampfschifffahrtsgesellschaft"
            ),
            "x" * 80: "x" * 60,
        }
        for text, expected in cases.items():
            with self.subTest(text[:20]):
                size = len("".join(text.split()))
                self.assertEqual(starts_with(text, 0, size), expected)

    def test_nothing_missing_leaves_no_trace_of_it(self):
        result = extract(Engine(), "AB")
        self.assertEqual(
            result["extraction"],
            {"chapterIds": ["c-A", "c-B"], "chapterCount": 2, "groupCount": 2},
        )
        self.assertEqual(result["messageKey"], "batchSummary")
        steps = [step.get("step") for step in result["agentTrace"]]
        self.assertNotIn("extraction_missing", steps)

    def test_the_partial_reply_carries_its_sentence_and_no_key(self):
        sentences = {
            "de": "Was fehlt, steht im Hinweis.",
            "en": "What is missing is in the note.",
        }
        empty = {
            "de": "Im gelesenen Teil wurde nichts Neues gefunden.",
            "en": "Nothing new was found in the part that was read.",
        }
        for language in ("de", "en"):
            for found, expected in ((True, sentences[language]), (False, empty[language])):
                for batches in (True, False):
                    with self.subTest(language=language, found=found, run_batches=batches):
                        if batches:
                            engine = Engine({"B": late})
                            if not found:
                                engine.reply = lambda letter: REPLY
                            result = extract(engine, "AB", language=language)
                        elif found:
                            continue
                        else:
                            parts = LongChapterTests().engine(
                                lambda part: late() if part == 2 else None
                            )
                            result = LongChapterTests().run_chapter(
                                parts, 2000, run_batches=False, language=language
                            )[0]
                        self.assertIn(expected, result["message"])
                        for key in (
                            "messageKey", "messageParams", "messageNoteKey", "messageItems",
                        ):  # fmt: skip
                            self.assertNotIn(key, result)

    def test_the_authors_words_are_in_the_reply_only(self):
        engine = LongChapterTests().engine(lambda part: late() if part == 2 else None)
        with self.assertLogs("quiltor", "WARNING") as logs:
            result = LongChapterTests().run_chapter(engine)[0]
        start = result["extraction"]["missing"][0]["startsWith"]
        self.assertTrue(start)
        self.assertNotIn(start, "\n".join(logs.output))
        steps = [s for s in result["agentTrace"] if s.get("step") == "extraction_missing"]
        self.assertEqual(
            steps[0]["missing"],
            [{k: result["extraction"]["missing"][0][k] for k in ("chapterId", "scope", "reason")}],
        )
        self.assertNotIn(start, json.dumps(result["agentTrace"], ensure_ascii=False))


class UnexpectedTests(unittest.TestCase):
    """F-416-8."""

    SECRET = "Der Morgen lag still über dem Hafen"

    def failing(self, failure: Callable[[], Exception]) -> tuple[dict[str, Any], str]:
        with self.assertLogs("quiltor", "WARNING") as logs:
            result = extract(Engine({"B": failure}), "ABC")
        return result, "\n".join(logs.output)

    def test_a_bug_in_a_part_leaves_its_place_but_not_its_text_in_the_log(self):
        def bug() -> Exception:
            try:
                try:
                    json.loads(self.SECRET)
                except ValueError as exc:
                    raise KeyError(self.SECRET) from exc
            except KeyError as exc:
                return exc
            raise AssertionError

        result, log = self.failing(bug)
        self.assertEqual(missing(result), [("c-B", "chapter", "other")])
        self.assertRegex(log, r"ERROR.*unexpected in a part: KeyError \(\d+ characters\) at ")
        self.assertRegex(log, r"completion\.py:\d+ _complete_once")
        self.assertIn("caused by JSONDecodeError", log)
        self.assertIn(Path(__file__).name, log)
        for word in self.SECRET.split():
            if len(word) > 3:
                self.assertNotIn(word, log)
        self.assertNotIn(self.SECRET, json.dumps(result, ensure_ascii=False))

    def test_a_known_failure_logs_one_line_without_a_place(self):
        known: list[Exception] = [
            InferenceTimeoutError(30),
            InferenceValidationError("schema: $"),
            InferenceContextTooLargeError("window"),
            ClientEngineFailure("provider_error", self.SECRET),
            ExtractionPartFailedError("read step failed"),
        ]
        for failure in known:
            with self.subTest(type(failure).__name__):
                _, log = self.failing(lambda failure=failure: failure)
                self.assertNotIn("unexpected", log)
                self.assertNotIn(self.SECRET, log)
                self.assertEqual(log.count("extraction part failed"), 1)

    def test_a_long_chain_ends(self):
        error = ValueError("a")
        for _ in range(50):
            following = ValueError("b")
            following.__cause__ = error
            error = following
        self.assertEqual(whereabouts(error).count("ValueError"), 5)

    def test_the_failed_parts_of_a_completed_job_are_counted(self):
        result = extract(Engine({"B": late, "D": lambda: KeyError("x")}), "ABCDE")
        steps = [s for s in result["agentTrace"] if s.get("step") == "extraction_failures"]
        self.assertEqual(
            [item for step in steps for item in step["failures"]],
            [
                {"error": "InferenceTimeoutError", "reason": "timeout"},
                {"error": "KeyError", "reason": "other"},
            ],
        )
        with tempfile.TemporaryDirectory() as directory:
            data = Path(directory)
            create_world_file(data)
            counted: list[tuple[str, dict[str, str]]] = []
            metrics = TestMetrics()
            metrics.increment = (  # type: ignore[method-assign]
                lambda name, value=1, **labels: counted.append((name, labels))
            )
            assistant = FakeAssistant()
            assistant.complete = lambda *_a, **_k: result  # type: ignore[method-assign]
            runner = AssistantJobRunner(
                assistant,
                store_factory=lambda: AssistantJobStore(data / "assistant-jobs.sqlite3"),
                interaction_logger=FakeInteractionLogger(),
                world_access=FakeWorldAccess(data),
                structured_logger=SilentLogger(),
                metrics=metrics,
            )
            try:
                job, _ = runner.submit(
                    owner_sub="alice",
                    world_id=WORLD_ID,
                    idempotency_key="k",
                    intent=intent("k"),
                    execution=execution("k"),
                )
                done = runner.wait(job["id"], "alice", WORLD_ID, timeout=PATIENCE)
            finally:
                runner.close(PATIENCE)
            self.assertEqual(done["status"], "completed")
        self.assertEqual(
            [labels for name, labels in counted if name == "assistant_extraction_parts_failed"],
            [item for step in steps for item in step["failures"]],
        )

    def test_an_extraction_without_groups_names_its_failed_parts_too(self):
        engine = LongChapterTests().engine(lambda part: late() if part == 2 else None)
        result = LongChapterTests().run_chapter(engine, run_batches=False)[0]
        steps = [s for s in result["agentTrace"] if s.get("step") == "extraction_failures"]
        self.assertEqual(
            [step["failures"] for step in steps],
            [[{"error": "InferenceTimeoutError", "reason": "timeout"}]],
        )

    def test_nothing_failed_counts_nothing(self):
        steps = [s.get("step") for s in extract(Engine(), "AB")["agentTrace"]]
        self.assertNotIn("extraction_failures", steps)


class EvaluationTests(unittest.TestCase):
    def test_a_partial_extraction_is_no_success_of_run_t307(self):
        partial = extract(Engine({"B": late}), "AB")
        partial["extraction"]["missing"][0]["startsWith"] = "Der Morgen lag"
        line = run_t307.summarize(partial, {}, 1.0)
        self.assertIs(line["incomplete"], True)
        self.assertEqual(line["missing"][0]["reason"], "timeout")
        self.assertNotIn("Der Morgen", json.dumps(line))
        self.assertIn("error", line)
        whole = run_t307.summarize(extract(Engine(), "AB"), {}, 1.0)
        self.assertNotIn("incomplete", whole)
        self.assertNotIn("error", whole)


class RelayExtractionTests(ResumeTestCase):
    """Section 6: with the real relay tickets, and the resuming of T-421."""

    def start(self, chapters: list[dict[str, Any]], **options: Any) -> threading.Thread:
        self.engine = self._engine(**options)
        self.issued: list[int] = []
        issue = self.tickets.issue

        def recorded(*args: Any, **kwargs: Any) -> Any:
            ticket = issue(*args, **kwargs)
            self.issued.append(ticket.seq)
            return ticket

        self.tickets.issue = recorded  # type: ignore[method-assign]
        self.result: dict[str, Any] = {}
        self.error: Exception | None = None

        def work() -> None:
            try:
                self.result = runtime_for(self.engine).complete(
                    EXTRACTION,
                    {"chapters": chapters},
                    {"nodes": [], "edges": [], "timeline": []},
                    chapter_ids=[str(chapter["id"]) for chapter in chapters],
                    mode="world_extraction",
                    run_batches=True,
                )
            except Exception as exc:
                self.error = exc

        thread = threading.Thread(target=work, daemon=True)
        thread.start()
        self.addCleanup(self.finish, thread)
        return thread

    def finish(self, thread: threading.Thread) -> None:
        with suppress(Exception):
            self.engine.close()
        thread.join(PATIENCE)

    def wait_issued(self, seq: int) -> None:
        until = time.monotonic() + PATIENCE
        while seq not in self.issued and time.monotonic() < until:
            time.sleep(0.005)
        self.assertIn(seq, self.issued)

    def ended(self, thread: threading.Thread) -> None:
        thread.join(PATIENCE)
        self.assertFalse(thread.is_alive())

    def chapters(self, count: int, words: int = 2400) -> list[dict[str, Any]]:
        return [
            {
                "id": f"c{index}",
                "title": f"Kapitel {index}",
                "body": "\n\n".join(f"Absatz {p} " + "wort " * 90 for p in range(words // 92)),
            }
            for index in range(1, count + 1)
        ]

    def reply(self, token: str) -> None:
        self.answer(token, _output(json.dumps(REPLY)))

    def test_a_tab_closed_in_the_first_part_fails_as_today(self):
        thread = self.start(self.chapters(1))
        present(self.pick_up())
        self.clock.advance(300)
        self.wait_issued(2)
        self.clock.advance(60)
        self.ended(thread)
        self.assertEqual(cast(ClientEngineFailure, self.error).code, "client_unavailable")
        self.assertEqual(self.issued, [1, 2])

    def test_a_tab_closed_after_a_part_keeps_it_and_issues_no_further_ticket(self):
        thread = self.start(self.chapters(3, 5000))
        self.reply(present(self.pick_up()).token)
        self.wait_issued(2)
        present(self.pick_up())
        self.clock.advance(300)
        self.wait_issued(3)
        self.clock.advance(60)
        self.ended(thread)
        self.assertIsNone(self.error)
        self.assertEqual(self.issued, [1, 2, 3])
        entries = missing(self.result)
        self.assertEqual(entries[0][0::2], ("c1", "not_picked_up"))
        self.assertEqual(entries[-2:], [("c2", "chapter", "stopped"), ("c3", "chapter", "stopped")])

    def test_a_resume_in_either_try_does_not_count_as_one(self):
        thread = self.start(self.chapters(1, 200))
        present(self.pick_up())
        self.resume("second")
        present(self.look("second"))
        self.clock.advance(300)
        self.wait_issued(2)
        present(self.pick_up("second"))
        self.resume("third")
        self.reply(present(self.look("third")).token)
        self.ended(thread)
        self.assertIsNone(self.error)
        self.assertEqual(self.issued, [1, 2])
        self.assertNotIn("missing", self.result["extraction"])

    def test_the_resumes_of_a_job_are_counted_over_its_tries(self):
        from quiltor.infrastructure.inference.relay.tickets import RESUME_LIMIT, RelayTicketExpired

        thread = self.start(self.chapters(1, 200))
        present(self.pick_up())
        for number in range(RESUME_LIMIT - 1):
            self.resume(f"r{number}")
        present(self.look(f"r{RESUME_LIMIT - 2}"))
        self.clock.advance(300)
        self.wait_issued(2)
        self.resume("last")
        with self.assertRaises(RelayTicketExpired):
            self.resume("one-too-many")
        self.reply(present(self.look("last")).token)
        self.ended(thread)
        self.assertIsNone(self.error)

    def test_the_time_of_the_part_running_out_in_the_retry_costs_that_part(self):
        thread = self.start(
            self.chapters(2, 2000),
            job_seconds=100.0,
            total_seconds=1000.0,
            answer_seconds={"webllm": 30.0, "cloud": 30.0},
        )
        present(self.pick_up())
        self.clock.advance(30)
        self.wait_issued(2)
        present(self.pick_up())
        self.clock.advance(20)
        self.resume("second")
        self.clock.advance(25)
        self.assertEqual(present(self.look("second")).granted_seconds, 25.0)
        self.clock.advance(25)
        # The next part has its own time and is asked.
        self.wait_issued(3)
        while thread.is_alive():
            ticket = self.look("second")
            if ticket is not None:
                self.reply(ticket.token)
            thread.join(0.005)
        self.assertIsNone(self.error)
        entries = missing(self.result)
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0][0::2], ("c1", "timeout"))


if __name__ == "__main__":
    unittest.main()
