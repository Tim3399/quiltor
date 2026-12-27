"""Reading a value from a page without `eval` (T-277): what comes back, and what is told apart.

Node runs the script `read_page` sends, so its text is judged and not a stand-in's idea of it. A
script that throws or cannot be parsed gives `None`, as `run_js` does on every platform.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import unittest
from types import SimpleNamespace
from typing import Any

import _isolation  # noqa: F401

from quiltor.infrastructure.pdf.book_document import PAPER_GEOMETRY_JS, RENDER_STATE_JS
from quiltor.infrastructure.pdf.read_page import NoAnswerError, PageScriptError, read_page

NODE = shutil.which("node")
RUNNER = """
const script = require("node:fs").readFileSync(0, "utf8");
const document = { querySelector: () => null };
let value = null;
try { value = require("node:vm").runInNewContext(script, { document }); } catch {}
process.stdout.write(JSON.stringify(value ?? null));
"""


def _in_node(script: str) -> Any:
    assert NODE
    done = subprocess.run(
        [NODE, "-e", RUNNER], input=script, capture_output=True, encoding="utf-8", check=True
    )
    return json.loads(done.stdout)


@unittest.skipUnless(NODE, "Node.js required to run the script")
class ReadPageTests(unittest.TestCase):
    def read(self, expression: str) -> Any:
        return read_page(SimpleNamespace(run_js=_in_node), expression)

    def test_a_value_comes_back_as_it_is(self):
        text = "it's \"quoted\" \\ </script> \u2028\u2029 \u00fc \U0001f600"
        for value in (0, False, "", "true", 1.5, text, {"a": [1, None]}):
            with self.subTest(value=value):
                self.assertEqual(self.read(json.dumps(value)), value)

    def test_null_and_undefined_are_values(self):
        self.assertIsNone(self.read("null"))
        self.assertIsNone(self.read("undefined"))

    def test_an_error_in_the_page_is_raised_with_its_words(self):
        with self.assertRaisesRegex(PageScriptError, "Error: no book"):
            self.read("(function () { throw new Error('no book'); })()")

    def test_a_script_that_cannot_be_parsed_is_no_answer_and_not_null(self):
        for expression in ("1 +", "location.href;"):
            with self.subTest(expression=expression):
                with self.assertRaises(NoAnswerError):
                    self.read(expression)

    def test_the_book_snippets_are_expressions(self):
        self.assertEqual(self.read(RENDER_STATE_JS), {"state": "waiting"})
        self.assertIsNone(self.read(PAPER_GEOMETRY_JS))

    def test_a_script_that_a_platform_would_cut_is_refused(self):
        with self.assertRaisesRegex(ValueError, "ASCII"):
            self.read("'\u00fc'")


if __name__ == "__main__":
    unittest.main()
