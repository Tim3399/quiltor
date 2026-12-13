"""Evidence from any part of a world extraction points at its own place (T-426)."""

from __future__ import annotations

import json
import math
import re
import unittest
from collections.abc import Callable
from dataclasses import replace
from typing import Any
from unittest import mock

import _isolation  # noqa: F401

from quiltor.domain.story_world.knowledge import KnowledgeChunk, chapter_parts
from quiltor.modules.assistant import completion
from quiltor.modules.assistant.extraction_run import (
    original_paragraphs,
    split_positions,
    start_positions,
)
from tests.python.test_assistant_budget import EXTRACTION, FIGURES, REPLY, marked_chapter
from tests.python.test_assistant_partial_extraction import Engine, late, runtime_for

CHUNK = re.compile(
    r'"id": "(chapter:[^"]+:\d+)", "kind": "chapter", "title": "[^"]*", '
    r'"text": ("(?:[^"\\]|\\.)*")'
)


def words_of(count: int, prefix: str = "W") -> list[str]:
    return [f"{prefix}{index:05d}" for index in range(count)]


class CitingEngine(Engine):
    """Cites every chapter chunk a call carries, and remembers the start of each."""

    def __init__(self, fails: Callable[[int], bool]) -> None:
        super().__init__()
        self.fails = fails
        self.prompts: list[str] = []
        self.seen: set[str] = set()
        #: (part, chapter, first word not read before) of every cited chunk, in the order the answers cite them.
        self.cited: list[tuple[int, str, str]] = []

    def count_tokens(self, text: str) -> int:
        return max(1, math.ceil(len(text) * 0.33))

    def invoke(self, payload: Any) -> dict[str, Any]:
        content = payload["messages"][1]["content"]
        if content not in self.prompts:
            self.prompts.append(content)
        part = self.prompts.index(content) + 1
        if self.fails(part):
            raise late()
        chunks = [(ident, json.loads(text)) for ident, text in CHUNK.findall(content)]
        fresh = set(self.seen)
        for ident, text in chunks:
            self.seen.update(text.split())
            first = next((word for word in text.split() if word not in fresh), text.split()[0])
            self.cited.append((part, ident.split(":")[1], first))
        return {**REPLY, "citations": [ident for ident, _ in chunks]}


class EvidencePlaceTests(unittest.TestCase):
    def check(
        self, chapters: list[dict[str, Any]], fails: Callable[[int], bool] = lambda part: False
    ) -> CitingEngine:
        engine = CitingEngine(fails)
        result = runtime_for(engine).complete(
            EXTRACTION,
            {"chapters": chapters},
            FIGURES,
            chapter_ids=[str(chapter["id"]) for chapter in chapters],
            mode="world_extraction",
            run_batches=True,
        )
        # Every call carries some of the chapter, and cites it.
        self.assertGreaterEqual(len(engine.cited), len(engine.prompts) - 1)
        self.assertGreater(len(engine.cited), 1)
        parts = {str(c["id"]): chapter_parts(c["body"]) for c in chapters}
        expected = []
        for _, chapter_id, first in engine.cited:
            # Every word is there once, so its place is known. A word cut in two by the hard
            # limit of 1400 characters belongs to the piece its part begins.
            place = next(
                index
                for index, piece in enumerate(parts[chapter_id])
                if first in piece.split() or piece.split()[0] == first
            )
            expected.append(f"chapter:{chapter_id}:{place}")
        self.assertEqual(result["citations"], list(dict.fromkeys(expected)))
        self.assertEqual([item["id"] for item in result["sources"]], result["citations"])
        return engine

    def test_every_part_of_a_long_chapter(self):
        paragraphs = words_of(9000)
        text = "\n\n".join(
            " ".join(paragraphs[index : index + 100]) for index in range(0, 9000, 100)
        )
        engine = self.check([{"id": "a", "title": "A", "body": text}])
        self.assertGreater(len(engine.prompts), 4)

    def test_real_paragraphs_of_different_length(self):
        words = words_of(6000)
        paragraphs = []
        position = 0
        for number in range(1000):
            length = 7 + (number * 37) % 190
            if position >= len(words):
                break
            paragraphs.append(" ".join(words[position : position + length]))
            position += length
        engine = self.check([{"id": "a", "title": "A", "body": "\n\n".join(paragraphs)}])
        self.assertGreater(len(engine.prompts), 3)

    def test_a_paragraph_longer_than_one_piece(self):
        # 8 characters a word with its space: the hard cut at 1400 falls between words.
        text = " ".join(words_of(4000, "Wo"))
        engine = self.check([{"id": "a", "title": "A", "body": text}])
        self.assertGreater(len(engine.prompts), 2)

    def test_two_chapters_in_one_group(self):
        from quiltor.modules.assistant import batch

        chapters = [
            {"id": x, "title": x, "body": "\n\n".join(
                " ".join(words_of(2600, x)[i : i + 90]) for i in range(0, 2600, 90))}
            for x in ("A", "B")
        ]  # fmt: skip
        with mock.patch.object(batch, "BATCH_GROUP_TOKEN_BUDGET", 10**6):
            engine = self.check(chapters)
        both = [p for p in engine.prompts if "chapter:A:" in p and "chapter:B:" in p]
        self.assertTrue(both)

    def test_a_failed_part_before_it(self):
        words = words_of(6000)
        text = "\n\n".join(" ".join(words[i : i + 110]) for i in range(0, 6000, 110))
        for failed in (1, 2, 3):
            with self.subTest(failed=failed):
                engine = self.check(
                    [{"id": "a", "title": "A", "body": text}],
                    lambda part, failed=failed: part == failed,
                )
                self.assertGreater(len(engine.prompts), failed)

    def test_a_repeated_word_is_left_out_and_a_cut_one_is_not(self):
        manuscript = {"chapters": [{"id": "x", "title": "X", "body": "Eins zwei drei vier."}]}
        positions = start_positions(manuscript, ["x"])
        cases = {"Eins zwei": [4, 5, 6, 7], "Eins zw": [], "Eins zwei drei vier.": []}
        for done, expected in cases.items():
            with self.subTest(done):
                sent = [KnowledgeChunk("chapter:x:0", "chapter", "X", done, {"id": "x"})]
                _, _, repeated = split_positions(manuscript, ["x"], sent, positions)
                self.assertEqual(repeated.get("x", []), expected)
        # Two original pieces; what is left starts with the last word of the first, read already.
        long = "Wort " * 279 + "Ende"
        book = {"chapters": [{"id": "x", "title": "X", "body": f"{long}\n\nNeu und anders."}]}
        rest = {"chapters": [{"id": "x", "title": "X", "body": "Ende\n\nNeu und anders."}]}
        left = {"x": start_positions(book, ["x"])["x"][-17:]}
        again = {"x": left["x"][:4]}
        self.assertEqual(original_paragraphs(book, rest, ["x"], left, again), {"x": [[1]]})
        self.assertEqual(original_paragraphs(book, rest, ["x"], left, {}), {"x": [[0, 1]]})

    def test_a_cut_right_behind_the_last_word_of_a_piece(self):
        # The second part ends with the last word of original piece 0, so the third repeats that
        # word before piece 1: the repeated word must not decide where its evidence points.
        words = words_of(1000)
        text = "\n\n".join(" ".join(words[i : i + 50]) for i in range(0, 1000, 50))
        last = chapter_parts(text)[0].split()[-1]
        pack = completion.pack_chunks
        cuts: list[str] = []

        def packed(chunks: list[Any], *args: Any) -> list[Any]:
            first = next(chunk for chunk in chunks if chunk.kind == "chapter")
            start = first.text.split()[0]
            end = {words[0]: words[49], words[49]: last}.get(start)
            if end is None:
                return pack(chunks, *args)
            cuts.append(end)
            return [replace(first, text=first.text[: first.text.index(end) + len(end)])]

        with mock.patch.object(completion, "pack_chunks", side_effect=packed):
            engine = self.check([{"id": "a", "title": "A", "body": text}])
        self.assertEqual(set(cuts), {words[49], last})
        # The third part does begin with the repeated word.
        third = CHUNK.findall(engine.prompts[2])[0][1]
        self.assertEqual(json.loads(third).split()[0], last)

    def test_the_trace_names_the_pieces_a_part_carried(self):
        manuscript, chapter_id, _ = marked_chapter(6000)
        result = runtime_for(CitingEngine(lambda part: False)).complete(
            EXTRACTION,
            manuscript,
            FIGURES,
            chapter_ids=[chapter_id],
            mode="world_extraction",
            run_batches=True,
        )
        sent = [step for step in result["agentTrace"] if step.get("step") == "extraction_sent"]
        self.assertGreater(len(sent), 2)
        for step in sent:
            for chunk in step["chunks"]:
                # A piece is at most 1400 characters, so it meets at most a few originals, in a row.
                numbers = [int(item.rsplit(":", 1)[1]) for item in chunk["paragraphs"]]
                self.assertEqual(numbers, list(range(numbers[0], numbers[0] + len(numbers))))


if __name__ == "__main__":
    unittest.main()
