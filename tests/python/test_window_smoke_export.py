"""Step E of the window smoke after a failed PDF (T-460, F-460-6).

Runs `run()` of tests/desktop/window_smoke.py with canned results for the six window starts, so
no window opens and nothing needs pywebview. Only the export start differs between the cases.
"""

from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import tempfile
import unittest
import zlib
from pathlib import Path
from typing import Any
from unittest.mock import patch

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
    "clientInvoked": 0,
    "foreignRefused": 4,
    "foreignCodes": 0,
    "foreignAsked": 0,
    "foreignHeard": [],
    "homeAgain": True,
    "markerAfterForeign": "undefined",
    "stateAfterForeign": "",
    "afterMalformed": "alive",
}


def _load() -> Any:
    spec = importlib.util.spec_from_file_location("window_smoke_under_test", SMOKE)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _starts(export: dict[str, Any]) -> dict[str, dict[str, Any]]:
    healthy = {"whoami": 200, "closed": True}
    return {
        "1-store": {**healthy, "origin": USUAL, "stored": "kept", "kept": True},
        "2-read": {**healthy, "origin": USUAL, "value": "kept"},
        "3-other-port": {
            **healthy,
            "origin": "http://127.0.0.1:50000",
            "value": "",
            "kept": False,
        },
        "4-read-again": {**healthy, "origin": USUAL, "value": "kept"},
        "5-export": {**healthy, **export},
        "6-reopen": {
            **healthy,
            "whoamiEnded": 401,
            "saveEnded": 401,
            "bridge": "code",
            "spent": 200,
            "whoamiAfter": 200,
            "saveAfter": 200,
            "foreignOrigin": "http://127.0.0.1:50001",
            "foreignHasBridge": True,
            "foreignBridge": {
                "ok": False,
                "error": {"code": "native_bridge.capability_unavailable"},
            },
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
                smoke, "start_once", lambda _home, name, _step, _watch: dict(canned[name])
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
