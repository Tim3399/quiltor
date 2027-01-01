"""The budget of the assistant against the large test world (T-339/B), one test per engine.

``test_assistant_budget`` proves the rules on the example world and on generated filler. This file
asks the product question with prose that looks like a novel: does "update the world" with a
typical chapter (2,500 words) and with a very long one (9,000 words) reach the model on every
engine -- whole or cut into parts that each fit -- and does a question about the whole world
(28 chapters, 176 elements, 264 relationships, 308 moments) fit the window?

No model is involved. The inference is the fake of the runtime tests; what differs per engine is
the counter, and with it the number of tokens a prompt costs.

The world comes from ``node tests/world/export.mjs`` (part ``large``, generated, never committed).
A missing ``node`` fails the tests; skipping them would repeat the gap of T-330.

Engines (T-339 plan, F-339-3), tokens per character of the counter:

- ``llama``: the local server counts with the model's own tokenizer through ``/tokenize``. German
  prose measured 0.298 to 0.311 and the JSON world state 0.343 with the Qwen3-4B GGUF
  (``llama-tokenize``, T-330 notes of 2026-11-22). The worst of these, 0.343, stands here.
- ``server``: an OpenAI-compatible provider is counted with ``ceil(len / 3)`` (shared/contract.py)
  in the window of ``RUNTIME_CONFIG`` (8192).
- ``relay``: WebLLM through the relay, ``ceil(ceil(len / 3) * calibration * 1.1)``. The calibration
  starts at 0.9 for WebLLM and 1.0 for other browser engines; 1.3 is the worst case of the T-330
  plan. Every job starts a new engine, so the clamp's 2.0 is not reachable and is not tested.

Coverage is measured on words: the excerpts of the chapter are read out of every prompt (decoded
from the JSON the model gets), laid end to end, the overlap at each seam removed, and what is left
must be the words of the chapter, all of them and in order.
"""

from __future__ import annotations

import functools
import json
import math
import subprocess
import unittest
from pathlib import Path
from typing import Any

import _isolation  # noqa: F401

from quiltor.modules.assistant.budget import ROUND_MINIMUM
from quiltor.modules.assistant.config import RUNTIME_CONFIG
from quiltor.modules.assistant.contract import (
    fit_world_state,
    structured_world_state,
    task_contract,
)
from tests.python import test_assistant_budget as budget

REPO = Path(__file__).resolve().parents[2]
EXPORT = REPO / "tests/world/export.mjs"

# One entry per engine: tokens per character of its counter.
ENGINES: dict[str, float] = {
    "llama": 0.343,
    "server": 1 / 3,
    "relay_cal09": 0.9 * 1.1 / 3,
    "relay_cal10": 1.0 * 1.1 / 3,
    "relay_cal13": 1.3 * 1.1 / 3,
}

# The markers "shortened" and "truncated" are not counted by the cut. test_assistant_budget allows
# 40 for one scope; four scopes can carry them.
MARKER_SLACK = 150
QUESTION = "Wer kommt in dieser Welt vor und wie hängen die Figuren zusammen?"
RAG_MARK = "RAG CONTEXT (content excerpts only):\n"
CONTRACT_MARK = "\n\nTASK CONTRACT:\n"


@functools.lru_cache(maxsize=1)
def large_world() -> dict[str, Any]:
    """The base and the large part of the German test world, as the wire documents."""
    try:
        done = subprocess.run(
            ["node", str(EXPORT), "--include", "base,large", "--lang", "de"],
            cwd=REPO,
            capture_output=True,
            check=True,
            encoding="utf-8",
        )
    except FileNotFoundError as error:
        raise RuntimeError("node is required to export the large test world (T-339).") from error
    return json.loads(done.stdout)


def chapter_words(manuscript: dict[str, Any], chapter_id: str) -> list[str]:
    chapter = next(item for item in manuscript["chapters"] if item["id"] == chapter_id)
    return str(chapter["body"]).split()


def excerpt_words(call: dict[str, Any], chapter_id: str) -> list[str]:
    """The words of ``chapter_id`` that one call carries, read from its RAG block."""
    content = call["messages"][-1]["content"]
    start = content.index(RAG_MARK) + len(RAG_MARK)
    chunks = json.loads(content[start : content.index(CONTRACT_MARK, start)])
    found: list[str] = []
    for chunk in chunks:
        if str(chunk["id"]).startswith(f"chapter:{chapter_id}:"):
            found.extend(str(chunk["text"]).split())
    return found


def joined_without_seams(parts: list[list[str]]) -> list[str]:
    """The parts laid end to end. A part is cut at the seam, maybe inside a word, and the next one
    starts again at the last words of the one before: the repeated words are dropped once, and a
    word cut in two is taken from the part that has it whole."""
    joined: list[str] = []
    for part in parts:
        overlap = 0
        for size in range(min(len(joined), len(part), 400), 0, -1):
            head = joined[-size:]
            if head[:-1] == part[: size - 1] and part[size - 1].startswith(head[-1]):
                joined[-1] = part[size - 1]
                overlap = size
                break
        joined.extend(part[overlap:])
    return joined


class LargeWorldBudgetTests(unittest.TestCase):
    # The runtime fakes of the budget tests, without inheriting (and so repeating) their tests.
    runtime = budget.CompletionBudgetTests.runtime
    budget_step = budget.CompletionBudgetTests.budget_step

    manuscript: dict[str, Any]
    big_world: dict[str, Any]
    small_world: dict[str, Any]

    @classmethod
    def setUpClass(cls) -> None:
        world = large_world()
        cls.manuscript = world["manuscript"]
        cls.big_world = world["figures"]  # W-L: 176 elements, 264 relationships, 308 moments
        cls.small_world = budget.FIGURES  # W-B: the example world

    def prompt_tokens(self, inference: Any, call: dict[str, Any]) -> int:
        return inference.count_tokens("".join(m["content"] for m in call["messages"]))

    def assert_calls_fit(self, inference: Any) -> None:
        for call in inference.calls:
            self.assertLessEqual(
                self.prompt_tokens(inference, call) + call["max_tokens"],
                RUNTIME_CONFIG.context_tokens - RUNTIME_CONFIG.template_reserve,
            )

    def extract(self, chapter_id: str, world: dict[str, Any], per_char: float):
        runtime, inference = self.runtime(*[budget.REPLY] * 60, tokens_per_char=per_char)
        runtime.complete(
            budget.EXTRACTION,
            self.manuscript,
            world,
            chapter_ids=[chapter_id],
            mode="world_extraction",
        )
        return inference

    def assert_chapter_covered(self, chapter_id: str, world: dict[str, Any], per_char: float):
        inference = self.extract(chapter_id, world, per_char)
        self.assertGreaterEqual(len(inference.calls), 1)
        self.assert_calls_fit(inference)
        parts = [excerpt_words(call, chapter_id) for call in inference.calls]
        self.assertTrue(all(parts), "every call carries some of the chapter")
        expected = chapter_words(self.manuscript, chapter_id)
        self.assertEqual(joined_without_seams(parts), expected)
        return inference

    def assert_question_fits(self, world: dict[str, Any], per_char: float) -> None:
        runtime, inference = self.runtime(budget.REPLY, tokens_per_char=per_char)
        result = runtime.complete(QUESTION, self.manuscript, world)
        self.assertEqual(len(inference.calls), 1)
        step = self.budget_step(result)
        # The window holds the prompt and the answer, and what is left still takes a tool round.
        call = inference.calls[0]
        left = (
            RUNTIME_CONFIG.context_tokens
            - RUNTIME_CONFIG.template_reserve
            - self.prompt_tokens(inference, call)
            - call["max_tokens"]
        )
        self.assertGreaterEqual(left, ROUND_MINIMUM)
        # The markers that say "shortened" and "truncated" are not counted by the cut.
        self.assertLessEqual(step["worldTokens"] + step["ragTokens"], step["free"] + MARKER_SLACK)
        # Every scope the question reads is in the state the model got (F-307-10): none is
        # dropped to make room for another, none comes back empty.
        content = call["messages"][-1]["content"]
        header_end = content.index("\n", 0) + 1
        state = json.loads(content[header_end : content.index("\n\nRAG CONTEXT", header_end)])
        full = structured_world_state(world, task_contract(QUESTION, world))
        for scope, entries in full.items():
            if entries:
                self.assertTrue(state.get(scope), f"scope {scope} is empty in the prompt")
        self.assert_fit_keeps_every_scope(world, per_char)

    def assert_fit_keeps_every_scope(self, world: dict[str, Any], per_char: float):
        """F-307-10: each scope gets its floor first. A scope of "always" fields only (presence)
        cannot shrink and must come out whole, and no scope is dropped however the rest shares.
        The target leaves the other scopes 40 % of what they could lose."""
        contract = {"readScopes": ["elements", "relationships", "timeline", "presence"]}
        full = structured_world_state(world, contract)

        def count(text: str) -> int:
            return math.ceil(len(text) * per_char)

        presence = count(json.dumps(full["presence"], ensure_ascii=False))
        whole = count(json.dumps(full, ensure_ascii=False))
        target = presence + (whole - presence) * 2 // 5
        for keep_all in (False, True):
            with self.subTest(keep_all_entries=keep_all):
                fitted = fit_world_state(
                    world, contract, target=target, count=count, keep_all_entries=keep_all
                )
                self.assertIsNotNone(fitted)
                assert fitted is not None
                for scope, entries in full.items():
                    self.assertEqual(bool(fitted.state[scope]), bool(entries), scope)
                if keep_all:
                    # An entry of presence cannot lose a field, so it stays as it is.
                    self.assertEqual(fitted.state["presence"], full["presence"])
                self.assertLessEqual(fitted.tokens, target + MARKER_SLACK)


def _extraction_case(label: str, chapter_id: str, world_name: str, engine: str):
    def run(self: LargeWorldBudgetTests) -> None:
        world = self.small_world if world_name == "small" else self.big_world
        self.assert_chapter_covered(chapter_id, world, ENGINES[engine])

    run.__name__ = f"test_{label}_{engine}"
    run.__doc__ = f"{chapter_id} against the {world_name} world, counted as {engine}."
    return run


def _question_case(world_name: str, engine: str):
    def run(self: LargeWorldBudgetTests) -> None:
        world = self.small_world if world_name == "small" else self.big_world
        self.assert_question_fits(world, ENGINES[engine])

    row = 6 if world_name == "small" else 5
    run.__name__ = f"test_case{row}_whole_world_question_{world_name}_world_{engine}"
    return run


# E-Tab of the plan, one method per row and engine: the names say which one is red.
for _engine in ENGINES:
    for _row, _chapter, _world, _title in (
        (1, "l-ch-typical", "small", "typical_chapter"),
        (3, "l-ch-long", "small", "long_chapter"),
        (4, "l-ch-typical", "big", "typical_chapter_big_world"),
    ):
        # Row 2 is row 1 on the relay with calibration 1.3.
        _number = 2 if (_row == 1 and _engine == "relay_cal13") else _row
        _test = _extraction_case(f"case{_number}_{_title}", _chapter, _world, _engine)
        setattr(LargeWorldBudgetTests, _test.__name__, _test)
    for _world in ("small", "big"):
        _test = _question_case(_world, _engine)
        setattr(LargeWorldBudgetTests, _test.__name__, _test)


class LargeWorldShapeTests(unittest.TestCase):
    """What the budget tests above stand on: the chapters are the size the plan names."""

    def test_the_two_chapters_have_the_planned_length_and_a_novel_stands_around_them(self):
        manuscript = large_world()["manuscript"]
        # The scene separators count as words of their own, so the totals are a little above.
        self.assertAlmostEqual(len(chapter_words(manuscript, "l-ch-typical")), 2500, delta=50)
        self.assertAlmostEqual(len(chapter_words(manuscript, "l-ch-long")), 9000, delta=180)
        novel = [item for item in manuscript["chapters"] if str(item["id"]).startswith("l-ch-")]
        self.assertEqual(len(novel), 28)
        self.assertGreater(sum(len(str(item["body"]).split()) for item in novel), 70000)

    def test_the_big_world_is_a_world_to_budget_for(self):
        figures = large_world()["figures"]
        self.assertGreaterEqual(len(figures["nodes"]), 160)
        self.assertGreaterEqual(len(figures["edges"]), 250)
        self.assertGreaterEqual(len(figures["timeline"]), 300)


if __name__ == "__main__":
    unittest.main()
