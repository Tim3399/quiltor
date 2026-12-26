"""Every code a job can fail with has words in the client (T-420)."""

from __future__ import annotations

import ast
import inspect
import re
import unittest
from pathlib import Path

import _isolation  # noqa: F401

from quiltor.modules.assistant.engines import CLIENT_FAILURE_CODES, EXTRACTION_FAILURE_CODES
from quiltor.modules.assistant.jobs import classify_assistant_error
from quiltor.modules.assistant.usage_meter import USAGE_CODES

SOURCE = (
    Path(__file__).resolve().parents[2] / "packages/client/src/modules/assistant/engineErrors.ts"
).read_text(encoding="utf-8")


def worded(table: str) -> set[str]:
    match = re.search(rf"const {table}\b[^{{]*\{{(.*?)\n\}};", SOURCE, re.DOTALL)
    assert match is not None, table
    # A dotted code (`assistant.quota_exceeded`, T-584) needs a quoted key.
    keys = re.findall(r'^  (\w+|"[\w.]+"):', match[1], re.MULTILINE)
    return {key.strip('"') for key in keys}


def classified_codes() -> set[str]:
    tree = ast.parse(inspect.getsource(classify_assistant_error))
    codes = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Return):
            if node.value is not None and ast.unparse(node.value) == "exc.code":
                # Only UsageRefused carries `code` there, and it accepts no other codes.
                codes |= USAGE_CODES
                continue
            # A computed code would escape this test.
            assert isinstance(node.value, ast.Constant), ast.dump(node)
            codes.add(node.value.value)
    return codes


class AssistantErrorWordsTest(unittest.TestCase):
    def test_every_classified_code_has_words(self) -> None:
        codes = classified_codes()
        self.assertIn("timeout", codes)
        self.assertLessEqual(USAGE_CODES, codes)
        self.assertEqual(codes - worded("JOB_MESSAGES"), set())

    def test_every_engine_code_has_words(self) -> None:
        self.assertEqual(
            (CLIENT_FAILURE_CODES | EXTRACTION_FAILURE_CODES) - worded("MESSAGES"), set()
        )


if __name__ == "__main__":
    unittest.main()
