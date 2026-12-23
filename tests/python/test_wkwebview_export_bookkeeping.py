"""Which native objects the WKWebView renderer holds, and for how long (T-612).

The real delegates against stand-ins for the macOS frameworks, so this runs everywhere. It holds
the bookkeeping only: that releasing too early ends the process is shown by
test_wkwebview_concurrent_prints, on a Mac.
"""

from __future__ import annotations

import sys
import unittest
from functools import lru_cache
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.infrastructure.pdf import wkwebview

PDF = b"%PDF-stand-in"
READY = {"state": "ready"}
WAITING = {"state": "waiting"}
PAPER = {"widthMm": 148.0, "heightMm": 210.0}


class _NSObject:
    def init(self) -> _NSObject:
        return self

    @classmethod
    def alloc(cls) -> _NSObject:
        return cls()


class _Page:
    """One export's web view. What it does not do at once, the test does later."""

    def __init__(self, saved: dict[str, str], *, holds: str | None) -> None:
        #: "readiness", "geometry" or "print": the step that does not come back by itself.
        self.holds = holds
        self.saved = saved
        self.answers: list[Any] = []
        self.reads = 0
        self.geometry_reads = 0
        self.sinks: list[Any] = []
        self.view = MagicMock()
        self.view.loadRequest_ = self.load
        self.view.evaluateJavaScript_completionHandler_ = self.evaluate
        operation = self.view.printOperationWithPrintInfo_.return_value
        operation.runOperationModalForWindow_delegate_didRunSelector_contextInfo_ = self.print

    def load(self, _request: object) -> None:
        delegate = self.view.setNavigationDelegate_.call_args.args[0]
        delegate.webView_didFinishNavigation_(self.view, None)

    def evaluate(self, script: str, handler: Any) -> None:
        readiness = script == wkwebview.RENDER_STATE_JS
        if readiness:
            self.reads += 1
        else:
            self.geometry_reads += 1
        if self.holds == ("readiness" if readiness else "geometry"):
            self.answers.append(handler)
        else:
            handler(READY if readiness else PAPER, None)

    def print(self, _window: object, sink: Any, *_rest: object) -> None:
        self.sinks.append(sink)
        if self.holds != "print":
            Path(self.saved["target"]).write_bytes(PDF)
            self.call_back(success=True)

    def answer(self, value: object) -> None:
        self.answers.pop(0)(value, None)

    def call_back(self, *, success: bool) -> None:
        self.sinks[-1].printOperationDidRun_success_contextInfo_(None, success, None)


class ExportBookkeepingTests(unittest.TestCase):
    def setUp(self) -> None:
        self.pages: list[_Page] = []
        self.timers: list[Any] = []
        self.saved: dict[str, str] = {}
        self.holds: str | None = None

        appkit, foundation, webkit = MagicMock(), MagicMock(), MagicMock()
        appkit.NSObject = _NSObject
        objc = SimpleNamespace(
            super=super,
            python_method=lambda function: function,
            selector=lambda function, **_options: function,
        )

        def make_view(_frame: object, _configuration: object) -> MagicMock:
            self.pages.append(_Page(self.saved, holds=self.holds))
            return self.pages[-1].view

        def save_to(path: str) -> str:
            self.saved["target"] = path
            return path

        webkit.WKWebView.alloc.return_value.initWithFrame_configuration_ = make_view
        foundation.NSOperationQueue.mainQueue.return_value.addOperationWithBlock_ = lambda b: b()
        foundation.NSTimer.scheduledTimerWithTimeInterval_repeats_block_ = (
            lambda _interval, _repeats, block: self.timers.append(block)
        )
        foundation.NSURL.fileURLWithPath_ = save_to
        fakes = {"AppKit": appkit, "Foundation": foundation, "WebKit": webkit, "objc": objc}
        self.alive: dict[Any, list[object]] = {}
        # Delegate classes and a registry of this test's own: the ones of the process stay cached.
        for patcher in (
            patch.dict(sys.modules, fakes),
            patch.object(wkwebview, "_alive", self.alive),
            patch.object(
                wkwebview,
                "_navigation_delegate",
                lru_cache(maxsize=1)(wkwebview._navigation_delegate.__wrapped__),
            ),
            patch.object(
                wkwebview,
                "_print_sink",
                lru_cache(maxsize=1)(wkwebview._print_sink.__wrapped__),
            ),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def export(self) -> bytes:
        # Everything that happens by itself happens before the wait, so no limit is raced.
        self.holds = None
        return wkwebview.render("http://127.0.0.1:1/", timeout=0)

    def give_up_at(self, step: str) -> _Page:
        self.holds = step
        with self.assertRaisesRegex(RuntimeError, "did not respond"):
            wkwebview.render("http://127.0.0.1:1/", timeout=0)
        return self.pages[-1]

    def assert_kept(self, page: _Page) -> None:
        kept = [item for objects in self.alive.values() for item in objects]
        self.assertIn(page.view, kept)
        self.assertIn(page.sinks[0], kept)

    def test_the_time_limit_keeps_the_objects_of_a_running_print(self):
        self.assert_kept(self.give_up_at("print"))

    def test_a_print_that_calls_back_after_the_limit_releases_its_objects(self):
        page = self.give_up_at("print")
        page.call_back(success=False)
        self.assertEqual(self.alive, {})

    def test_a_finished_export_keeps_nothing(self):
        self.assertEqual(self.export(), PDF)
        self.assertEqual(self.alive, {})

    def test_an_export_releases_nothing_of_another_one(self):
        running = self.give_up_at("print")
        self.assertEqual(self.export(), PDF)
        self.assert_kept(running)
        self.assertEqual(len(self.alive), 1, "the finished export kept its objects")
        running.call_back(success=False)
        self.assertEqual(self.alive, {})

    def test_an_export_given_up_during_the_readiness_poll_reads_no_further(self):
        for state in (WAITING, READY):
            with self.subTest(late_answer=state["state"]):
                page = self.give_up_at("readiness")
                page.answer(state)
                self.assertEqual(self.timers, [], "another poll was scheduled")
                self.assertEqual((page.reads, page.geometry_reads), (1, 0))
                self.assertEqual(page.sinks, [])
                self.assertEqual(self.alive, {})

    def test_an_export_given_up_before_its_print_starts_none(self):
        page = self.give_up_at("geometry")
        page.answer(PAPER)
        self.assertEqual(page.sinks, [], "a print started for nobody")
        self.assertEqual(self.alive, {})


if __name__ == "__main__":
    unittest.main()
