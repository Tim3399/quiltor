"""Step E of the window smoke after a failed PDF (T-460, F-460-6).

Runs `run()` of tests/desktop/window_smoke.py with canned results for the six window starts, so
no window opens and nothing needs pywebview. Only the export start differs between the cases.
"""

from __future__ import annotations

import contextlib
import importlib.util
import io
import unittest
from pathlib import Path
from typing import Any
from unittest.mock import patch

import _isolation  # noqa: F401

SMOKE = Path(__file__).resolve().parents[2] / "tests" / "desktop" / "window_smoke.py"
USUAL = "http://127.0.0.1:8843"
#: The PDF failed and the session is gone: what a failed print can cost a window (T-458).
FAILED = {"pdf": 500, "pdfBytes": 114, "pdfPages": 0, "saveAfter": 401, "whoamiAfter": 401}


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
            patch.object(smoke, "LINUX", system == "linux"),
            patch.object(smoke, "taken_port", contextlib.nullcontext),
            patch.object(
                smoke, "start_once", lambda _home, name, _step, _watch: dict(canned[name])
            ),
            contextlib.redirect_stdout(output),
        ):
            code = smoke.run(0)
        return code, output.getvalue()

    def test_linux_without_a_pdf_skips_the_two_session_checks_and_stays_green(self):
        code, text = self._run("linux", FAILED)
        self.assertEqual(code, 0, text)
        self.assertIn("skipped  E:", text)
        self.assertNotIn("FAIL", text)
        self.assertNotIn("long after the PDF\n", text.replace("skipped", ""))

    def test_macos_without_a_pdf_still_fails_when_the_session_is_gone(self):
        code, text = self._run("macos", FAILED)
        self.assertEqual(code, 1, text)
        self.assertIn("FAIL  E: saving works long after the PDF", text)
        self.assertIn("FAIL  E: still signed in long after the PDF", text)
        self.assertNotIn("skipped", text)

    def test_macos_without_a_pdf_and_with_the_session_kept_is_green(self):
        code, text = self._run("macos", {**FAILED, "saveAfter": 200, "whoamiAfter": 200})
        self.assertEqual(code, 0, text)
        self.assertIn("ok    E: saving works long after the PDF", text)
        self.assertIn("ok    E: still signed in long after the PDF", text)

    def test_windows_without_a_pdf_fails_on_the_pdf_and_the_session(self):
        code, text = self._run("windows", FAILED)
        self.assertEqual(code, 1, text)
        self.assertIn("FAIL  E: the book comes out as a PDF of several pages", text)
        self.assertIn("FAIL  E: saving works long after the PDF", text)

    def test_linux_with_a_pdf_checks_the_session_after_it(self):
        made = {"pdf": 200, "pdfHead": "%PDF-", "pdfPages": 3, "saveAfter": 401, "whoamiAfter": 200}
        code, text = self._run("linux", made)
        self.assertEqual(code, 1, text)
        self.assertIn("FAIL  E: saving works long after the PDF", text)
        self.assertNotIn("skipped", text)


if __name__ == "__main__":
    unittest.main()
