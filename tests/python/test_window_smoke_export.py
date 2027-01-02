"""Step E of the window smoke after a failed PDF (T-460, F-460-6).

Runs `run()` of tests/desktop/window_smoke.py with canned results for the seven window starts, so
no window opens and nothing needs pywebview. Only the export start differs between the cases.
"""

from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import shutil
import subprocess
import tempfile
import unittest
import zlib
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

SMOKE = Path(__file__).resolve().parents[2] / "tests" / "desktop" / "window_smoke.py"
USUAL = "http://127.0.0.1:8843"
#: The PDF failed and the session is gone: what a failed print can cost a window (T-458).
FAILED = {"pdf": 500, "pdfBytes": 114, "pdfPages": 0, "saveAfter": 401, "whoamiAfter": 401}

SAVED = {"ok": True, "result": {"status": "saved"}}
#: What a healthy step G reports (T-277).
PORT: dict[str, Any] = {
    "portKeyFromRefusal": True,
    "portAccepted": True,
    "portSaved": SAVED,
    "portBytes": True,
    "portLargeSeconds": 1.5,
    "portLargeSaved": SAVED,
    "portLargeBytes": 99_999_999,
    "portOpened": [{"status": "opened"}, "https://example.org/"],
    "portOpenedLate": [],
    "portOldKeyRefused": True,
    "portReopen": "code",
    "portSpent": 200,
    "portWhoami": 200,
    "clientSaid": True,
    "clientFile": [True],
    "clientSignIn": True,
    "clientTextSaved": True,
    "clientHeard": ["accepted", "answer", "accepted", "answer"],
    "homeFunctions": [],
    "foreignRefused": 4,
    "foreignCodes": 0,
    "foreignAsked": 0,
    "foreignHeard": [],
    "homeAgain": True,
    "markerAfterForeign": "undefined",
    "stateAfterForeign": "",
    "afterMalformed": "alive",
}


#: The table of the papers, with one that is only shown: macOS told the paper as it is.
PAPERS: list[dict[str, Any]] = [
    {"paper": paper, "told": "by the rule", "status": 200, "sheets": 3, "pages": 3}
    for paper in ([152.4, 228.6], [148, 210], [139.7, 215.9], [180, 255], [210, 148])
] + [{"paper": [148, 210], "told": "as it is", "status": 200, "sheets": 3, "pages": 6}]

WORDS: dict[str, Any] = {
    "status": 200,
    "wrong": [],
    "breaks": 900,
    "pageEnds": 40,
    "beforeUmlaut": 9,
}

NODE = shutil.which("node")
#: One text node of the book as macOS draws it: left, top and width of each letter's box, and how
#: wide the letters are in that font. Read in WebKit on macOS 27.
DRAWN_TEXT = " 206 auch Treppenhaus\u00f6ffnung 207 in der Ar\u00adbeits"
DRAWN: list[list[int]] = json.loads("""
[[75, 6464, 0], [75, 6464, 7], [81, 6464, 8], [88, 6464, 8], [95, 6464, 5], [99, 6464, 7],
[105, 6464, 8], [113, 6464, 6], [118, 6464, 9], [126, 6464, 5], [130, 6464, 9], [138, 6464, 6],
[143, 6464, 6], [148, 6464, 9], [156, 6464, 8], [163, 6464, 7], [169, 6464, 8], [176, 6464, 9],
[184, 6464, 6], [189, 6464, 9], [197, 6464, 6], [202, 6464, 8], [209, 6464, 5], [213, 6464, 6],
[218, 6464, 8], [225, 6464, 9], [233, 6464, 9], [241, 6464, 7], [247, 6464, 5], [251, 6464, 8],
[258, 6464, 8], [265, 6464, 8], [272, 6464, 5], [276, 6464, 4], [279, 6464, 9], [287, 6464, 5],
[291, 6464, 8], [298, 6464, 7], [304, 6464, 5], [308, 6464, 6], [313, 6464, 10], [322, 6464, 4],
[325, 6464, 7], [75, 6486, 8], [82, 6486, 6], [87, 6486, 5], [91, 6486, 5], [95, 6486, 6]]
""")
WIDTHS: dict[str, float] = json.loads("""
{"0": 6.9, "2": 6.9, "6": 6.9, "7": 6.9, " ": 2.9, "a": 5.7, "u": 7.6, "c": 5.8, "h": 7.4, "T": 9.6, "r": 4.8, "e": 5.6, "p": 7.4, "n": 7.6,
"s": 4.6, "\\u00f6": 7.1, "f": 4.6, "g": 6.2, "i": 3.5, "d": 7.3, "A": 9.9, "\\u00ad": 0, "b": 7.4, "t": 4.5}
""")
#: The least of a page that LINES_JS needs, with these boxes.
LINES_RUNNER = """
const { script, text, boxes, widths } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
const node = { data: text, length: text.length, parentElement: {} };
const document = {
  body: { appendChild() {} },
  fonts: {},
  querySelectorAll: () => [{}],
  createElement: () => ({
    style: {}, offsetHeight: 20, remove() {},
    getContext: () => ({ measureText: (letter) => ({ width: widths[letter] }) }),
  }),
  createTreeWalker: () => { const nodes = [node]; return { nextNode: () => nodes.shift() }; },
  createRange: () => ({
    setStart(_, at) { this.at = at; },
    setEnd() {},
    getClientRects() {
      const box = boxes[this.at];
      if (!box) return [];
      const [left, top, width] = box;
      return [{ left, top, width, height: 19, bottom: top + 19 }];
    },
  }),
};
const page = { document, NodeFilter: {}, getComputedStyle: () => ({}) };
process.stdout.write(require("node:vm").runInNewContext(script, page));
"""

#: What a start under the enforced policy reports when all is well.
CLEAN: dict[str, Any] = {
    "policies": ["Content-Security-Policy"],
    "refused": [],
    "control": ["/", "/?code"],
}
PROBED: dict[str, Any] = {
    "refusedBefore": [],
    "refusedBetween": [],
    "probe": {"page": "runs", "worker": "runs", "shipped": "started"},
    "inline": "undefined",
    "refused": [
        {
            "policy": "enforce",
            "document": "/",
            "directive": "script-src-elem",
            "blocked": "inline",
        }
    ],
}
NO_AI: dict[str, Any] = {
    "refusedBefore": [],
    "refusedBetween": [],
    "probe": {"page": "refused", "worker": "refused", "shipped": "started"},
    "eval": "refused",
}


def _load() -> Any:
    spec = importlib.util.spec_from_file_location("window_smoke_under_test", SMOKE)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _starts(export: dict[str, Any]) -> dict[str, dict[str, Any]]:
    healthy = {"whoami": 200, "closed": True, **CLEAN}
    printed = {"control": ["/", "/?bookRender&renderToken&world"]}
    return {
        "1-store": {**healthy, "origin": USUAL, "stored": "kept", "kept": True},
        "2-read": {**healthy, "origin": USUAL, "value": "kept", **PROBED},
        "3-other-port": {
            **healthy,
            "origin": "http://127.0.0.1:50000",
            "value": "",
            "kept": False,
        },
        "4-read-again": {**healthy, "origin": USUAL, "value": "kept"},
        "5-export": {**healthy, **printed, "papers": PAPERS, "words": WORDS, **export},
        "7-no-ai": {**healthy, **NO_AI},
        "6-reopen": {
            **healthy,
            "whoamiEnded": 401,
            "saveEnded": 401,
            "bridge": "code",
            "spent": 200,
            "whoamiAfter": 200,
            "saveAfter": 200,
            "foreignOrigin": "http://127.0.0.1:50001",
            "foreignFunctions": [],
            **PORT,
        },
    }


class StepEAfterAFailedPdfTests(unittest.TestCase):
    smoke: Any

    @classmethod
    def setUpClass(cls) -> None:
        cls.smoke = _load()

    def _run(self, system: str, export: dict[str, Any]) -> tuple[int, str]:
        canned = _starts(export)
        smoke = self.smoke
        output = io.StringIO()
        with (
            patch.object(smoke, "WINDOWS", system == "windows"),
            patch.object(smoke, "taken_port", contextlib.nullcontext),
            patch.object(
                smoke, "start_once", lambda _home, name, _step, _watch, _reports: dict(canned[name])
            ),
            contextlib.redirect_stdout(output),
        ):
            code = smoke.run(0)
        return code, output.getvalue()

    def test_linux_without_a_pdf_fails_even_when_the_session_is_kept(self):
        """The renderer prints there since T-619, so 500 and no pages are no longer accepted."""
        code, text = self._run("linux", {**FAILED, "saveAfter": 200, "whoamiAfter": 200})
        self.assertEqual(code, 1, text)
        self.assertIn("FAIL  E: the book comes out as a PDF of several pages", text)
        self.assertIn("ok    E: saving works long after the PDF", text)

    def test_pages_are_counted_in_the_open_and_in_compressed_objects(self):
        page = b"<< /Type /Page /Parent 1 0 R >>"
        packed = b"<< /Type /ObjStm >> stream\n" + zlib.compress(page * 2) + b"\nendstream"
        for data, expected in (
            (b"%PDF-1.4 << /Type /Pages >> " + page, 1),
            (b"%PDF-1.7 " + packed, 2),
            (b"%PDF-1.7 stream\nnot compressed\nendstream", 0),
        ):
            with self.subTest(expected=expected):
                self.assertEqual(self.smoke.pdf_pages(data), expected)

    def test_macos_without_a_pdf_still_fails_when_the_session_is_gone(self):
        code, text = self._run("macos", FAILED)
        self.assertEqual(code, 1, text)
        self.assertIn("FAIL  E: saving works long after the PDF", text)
        self.assertIn("FAIL  E: still signed in long after the PDF", text)

    def test_macos_without_a_pdf_fails_even_when_the_session_is_kept(self):
        """A check there too since T-277, so a PDF lost to a stricter policy is seen."""
        code, text = self._run("macos", {**FAILED, "saveAfter": 200, "whoamiAfter": 200})
        self.assertEqual(code, 1, text)
        self.assertIn("FAIL  E: the book comes out as a PDF of several pages", text)
        self.assertIn("ok    E: saving works long after the PDF", text)
        self.assertIn("ok    E: still signed in long after the PDF", text)

    def test_every_result_of_the_port_is_a_check(self):
        """T-277: a value that is missing is red."""
        for name in PORT:
            with self.subTest(name=name), patch.dict(PORT):
                del PORT[name]
                made = {"pdf": 200, "pdfHead": "%PDF-", "pdfPages": 3, "pdfSheets": 3}
                code, text = self._run("macos", {**made, "saveAfter": 200, "whoamiAfter": 200})
                self.assertEqual(code, 1, text)

    def test_a_page_more_or_less_than_the_sheets_of_the_book_is_red(self):
        """T-619: an empty page after every sheet went unseen, as only several were asked for."""
        kept = {"pdf": 200, "pdfHead": "%PDF-", "saveAfter": 200, "whoamiAfter": 200}
        for pages, sheets, expected in ((3, 3, 0), (6, 3, 1), (2, 3, 1), (3, None, 1)):
            with self.subTest(pages=pages, sheets=sheets):
                code, text = self._run("linux", {**kept, "pdfPages": pages, "pdfSheets": sheets})
                self.assertEqual(code, expected, text)

    def test_every_paper_needs_a_page_for_each_sheet(self):
        """T-619-F3: the rule holds for every paper the app offers, not for A5 alone."""
        made = {"pdf": 200, "pdfHead": "%PDF-", "pdfPages": 3, "pdfSheets": 3}
        healthy = {**made, "saveAfter": 200, "whoamiAfter": 200}
        self.assertEqual(self._run("macos", healthy)[0], 0)
        for at, row in enumerate(PAPERS[:5]):
            for wrong in ([], [{**row, "pages": 6}], [{**row, "status": 500}]):
                with self.subTest(paper=row["paper"], wrong=wrong):
                    papers = PAPERS[:at] + wrong + PAPERS[at + 1 :]
                    code, text = self._run("macos", {**healthy, "papers": papers})
                    self.assertEqual(code, 1, text)
                    self.assertIn(f"FAIL  E: on {row['paper'][0]} x {row['paper'][1]} mm", text)

    def test_words_that_break_elsewhere_and_a_book_without_such_a_page_are_red(self):
        """T-336: the break places are judged on every system, not only noted."""
        made = {"pdf": 200, "pdfHead": "%PDF-", "pdfPages": 3, "pdfSheets": 3}
        healthy = {**made, "saveAfter": 200, "whoamiAfter": 200}
        for name, value in (
            ("status", 500),
            ("wrong", ["x"]),
            ("breaks", 0),
            ("pageEnds", 0),
            ("beforeUmlaut", 0),
        ):
            with self.subTest(name=name):
                code, _ = self._run("macos", {**healthy, "words": {**WORDS, name: value}})
                self.assertEqual(code, 1)

    def test_the_lines_of_the_long_words_are_judged(self):
        """T-336: page ends carry one hyphen, lines a soft one, and both only at allowed places."""
        judge = self.smoke.window_book.judge
        shy = "\u00ad"
        body = "am Nachbarschaftsübung bei Gezeitenarchiv"
        good = [["am Nachbar" + shy, "schafts-"], ["übung bei Gezeiten" + shy, "archiv"]]

        def wrong(parts: list[list[str]]) -> list[str]:
            return judge(json.dumps({"parts": parts}), body)["wrong"]

        found = judge(json.dumps({"parts": good}), body)
        self.assertEqual(
            (found["wrong"], found["breaks"], found["pageEnds"], found["beforeUmlaut"]),
            ([], 3, 1, 1),
        )
        for name, first, second in (
            ("a letter late", ["am Nachbar" + shy, "schaftsü-"], ["bung bei Gezeitenarchiv"]),
            ("no hyphen", ["am Nachbar" + shy, "schafts"], good[1]),
            ("two hyphens", ["am Nachbar" + shy, "schafts--"], good[1]),
            ("hyphen on the next page", good[0], [shy + good[1][0], "archiv"]),
            ("soft hyphen in a line", ["am Nach" + shy + "bar" + shy, "schafts-"], good[1]),
            ("letter lost", good[0], ["bung bei Gezeiten" + shy, "archiv"]),
        ):
            with self.subTest(name=name):
                self.assertTrue(wrong([first, second]))
        self.assertTrue(judge(None, body)["wrong"])

    def test_a_torn_word_says_whether_the_line_or_the_page_ends_there(self):
        """T-336-F1: macOS reported a torn line, which was read as a torn page."""
        judge = self.smoke.window_book.judge
        body = "in der Arbeitsärztin"
        boxes = [[["r", [[75, 6486, 4, 19]]]]]
        rest = "r\u00adbeitsärztin"
        line = judge(json.dumps({"parts": [["in der A", rest]], "torn": boxes}), body)
        page = judge(json.dumps({"parts": [["in der A"], [rest]]}), body)
        self.assertIn("line end without one hyphen", line["wrong"][0])
        self.assertIn("page end without one hyphen", page["wrong"][0])
        self.assertEqual((line["pageEnds"], page["pageEnds"]), (0, 1))
        self.assertEqual((line["torn"], page["torn"]), (boxes, []))

    @unittest.skipUnless(NODE, "Node.js required to run the script")
    def test_boxes_told_two_letters_late_are_no_torn_word_and_a_torn_word_is_one(self):
        """T-336-F2: the WebKit of macOS 15 draws the line rightly and tells its boxes wrongly."""

        def read(boxes: list[list[int]]) -> dict[str, Any]:
            page = {"text": DRAWN_TEXT, "boxes": boxes, "widths": WIDTHS}
            page["script"] = self.smoke.window_book.LINES_JS
            done = subprocess.run(
                [str(NODE), "-e", LINES_RUNNER],
                input=json.dumps(page),
                capture_output=True,
                encoding="utf-8",
                check=True,
            )
            return json.loads(done.stdout)

        lines = [" 206 auch Treppenhaus\u00f6ffnung 207 in der Ar\u00ad", "beits"]
        right = read(DRAWN)
        self.assertEqual((right["parts"], right["shifted"], right["torn"]), ([lines], 0, []))
        late = read(DRAWN[2:])
        self.assertEqual((late["parts"], late["shifted"]), ([lines], 1))
        # As the macOS run told them: the "r" with the box of the "b".
        self.assertIn(["r", [[75, 6486, 8, 19]]], late["torn"][0])
        # The "r" itself, as wide as it is, on the next line.
        at = DRAWN_TEXT.index("r\u00ad")
        torn = read([*DRAWN[:at], [75, 6486, 4], *DRAWN[at + 1 :]])
        self.assertEqual(torn["shifted"], 0)
        self.assertEqual(torn["parts"][0][1], "r\u00adbeits")

    def test_what_the_smoke_asks_the_print_page_can_be_asked_on_every_system(self):
        """read_page refuses what is not ASCII: a letter more here and no book was ever ready on
        Windows, while macOS, which asks another way, was green (T-336-F2)."""
        self.assertTrue(self.smoke.window_book.LINES_JS.isascii())
        self.assertTrue(self.smoke.VIEW_JS.isascii())

    def test_an_export_that_hangs_tells_what_the_page_was_doing(self):
        """T-336-F2: states and kinds of errors, and no word of an error, which could quote the page."""
        from quiltor.infrastructure.pdf import hidden_window, wkwebview

        view = {"visible": "visible", "book": True, "sheets": 3}
        answers = MagicMock(
            side_effect=[
                {"state": "waiting", "view": json.dumps(view)},
                hidden_window.PageScriptError("the title of a book"),
            ]
        )
        running = self.smoke.RUNNING
        with (
            patch.object(hidden_window, "read_page", answers),
            patch.object(hidden_window, "RENDER_STATE_JS"),
            patch.object(hidden_window, "render_state"),
            patch.object(wkwebview, "RENDER_STATE_JS"),
            patch.object(wkwebview, "render_state"),
            patch.dict(running),
        ):
            self.smoke.count_the_sheets()
            hidden_window.render_state(hidden_window.read_page(None, "1", 1))
            with self.assertRaises(hidden_window.PageScriptError):
                hidden_window.read_page(None, "1", 1)
            self.assertEqual(
                running["wait"], {"answers": 1, "view": view, "failed": "PageScriptError"}
            )

    def test_what_the_policy_refuses_or_leaves_unsaid_is_red(self):
        """T-277, part 5: a web view that sends no report at all must not look like a clean one."""
        made = {"pdf": 200, "pdfHead": "%PDF-", "pdfPages": 3, "pdfSheets": 3}
        healthy = {**made, "saveAfter": 200, "whoamiAfter": 200}
        self.assertEqual(self._run("macos", healthy)[0], 0)
        style = {
            "policy": "enforce",
            "document": "/",
            "directive": "style-src",
            "blocked": "inline",
        }
        for where, wrong in (
            (CLEAN, {"control": []}),
            (CLEAN, {"refused": [style]}),
            (CLEAN, {"policies": ["Content-Security-Policy-Report-Only"]}),
            (CLEAN, {"policies": ["Content-Security-Policy", "none"]}),
            (PROBED, {"refused": []}),
            (PROBED, {"refused": [*PROBED["refused"], style]}),
            (PROBED, {"refusedBefore": [style]}),
            (PROBED, {"refusedBetween": [style]}),
            (PROBED, {"inline": "number"}),
            (PROBED, {"probe": {**PROBED["probe"], "worker": "refused"}}),
            (PROBED, {"probe": {**PROBED["probe"], "page": "refused"}}),
            (PROBED, {"probe": {**PROBED["probe"], "shipped": "error: x"}}),
            (NO_AI, {"eval": "ran"}),
            (NO_AI, {"probe": {"page": "runs", "worker": "refused"}}),
            (NO_AI, {"probe": {"page": "refused", "worker": "runs"}}),
        ):
            with self.subTest(wrong=wrong), patch.dict(where, wrong):
                self.assertEqual(self._run("macos", healthy)[0], 1)
        code, text = self._run("macos", {**healthy, "control": ["/"]})
        self.assertEqual(code, 1)
        self.assertIn("FAIL  P: start with the export: and from the book that is printed", text)

    def test_a_report_is_read_in_both_forms_and_without_the_values_of_an_address(self):
        policy = self.smoke.window_policy
        old = {
            "csp-report": {
                "document-uri": "http://127.0.0.1:8843/?code=geheim",
                "violated-directive": "script-src-elem 'self'",
                "blocked-uri": "inline",
            }
        }
        new = [
            {
                "type": "csp-violation",
                "body": {
                    "documentURL": "http://127.0.0.1:8843/?code=geheim",
                    "effectiveDirective": "script-src-elem",
                    "blockedURL": "inline",
                },
            }
        ]
        wanted = {
            "policy": "enforce",
            "document": "/?code",
            "directive": "script-src-elem",
            "blocked": "inline",
        }
        for form in (old, new):
            with self.subTest(form=type(form).__name__):
                found = list(policy.read_report("enforce", json.dumps(form).encode()))
                self.assertEqual(found, [wanted])

    def test_a_large_save_accepted_too_late_and_a_step_that_broke_off_are_red(self):
        made = {"pdf": 200, "pdfHead": "%PDF-", "pdfPages": 3, "pdfSheets": 3}
        healthy = {**made, "saveAfter": 200, "whoamiAfter": 200}
        self.assertEqual(self._run("macos", healthy)[0], 0)
        for wrong in ({"portLargeSeconds": 15.1}, {"broken": {"port": "silent"}}):
            with self.subTest(wrong=wrong), patch.dict(PORT, wrong):
                self.assertEqual(self._run("macos", healthy)[0], 1)

    def test_a_step_that_cannot_go_on_ends_alone_and_is_reported_at_once(self):
        smoke, result = self.smoke, {"whoami": 200}

        def silent() -> None:
            result["portAccepted"] = True
            raise smoke.NotMeasured("the port sent no answer")

        with tempfile.TemporaryDirectory() as folder:
            report = Path(folder) / "report.json"
            with patch.dict(smoke.RUNNING, {"report": report}):
                smoke.stage("port", result, silent)
                self.assertEqual(
                    json.loads(report.read_text(encoding="utf-8")),
                    {
                        "whoami": 200,
                        "portAccepted": True,
                        "broken": {"port": "the port sent no answer"},
                    },
                )
                smoke.stage("client", result, lambda: result.update(clientSaid=True))
                self.assertTrue(json.loads(report.read_text(encoding="utf-8"))["clientSaid"])

    def test_windows_without_a_pdf_fails_on_the_pdf_and_the_session(self):
        code, text = self._run("windows", FAILED)
        self.assertEqual(code, 1, text)
        self.assertIn("FAIL  E: the book comes out as a PDF of several pages", text)
        self.assertIn("FAIL  E: saving works long after the PDF", text)

    def test_linux_with_a_pdf_checks_the_session_after_it(self):
        made = {
            "pdf": 200,
            "pdfHead": "%PDF-",
            "pdfPages": 3,
            "pdfSheets": 3,
            "saveAfter": 401,
            "whoamiAfter": 200,
        }
        code, text = self._run("linux", made)
        self.assertEqual(code, 1, text)
        self.assertIn("FAIL  E: saving works long after the PDF", text)


if __name__ == "__main__":
    unittest.main()
