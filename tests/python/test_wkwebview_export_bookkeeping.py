"""Which native objects the WKWebView renderer holds, and for how long (T-612), and what it
reports when the web content process ends (T-614).

The real delegates against stand-ins for the macOS frameworks, so this runs everywhere. It holds
the bookkeeping only: that releasing too early ends the process is shown by
test_wkwebview_concurrent_prints, on a Mac.
"""

from __future__ import annotations

import queue
import shutil
import sys
import tempfile
import unittest
import zlib
from functools import lru_cache
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.infrastructure.pdf import wkwebview


def _pdf(*contents: bytes, packed: bool = True, line_end: bytes = b"\n") -> bytes:
    """A PDF as far as the renderer reads one: a stream per content."""
    objects = b"".join(
        b"%d 0 obj\n<<>>\nstream" % number
        + line_end
        + (zlib.compress(content) if packed else content)
        + line_end
        + b"endstream\nendobj\n"
        for number, content in enumerate(contents, start=1)
    )
    return b"%PDF-1.3\n" + objects + b"%%EOF\n"


NO_TEXT = b"q 0 0 10 10 re f Q"
TEXT = b"BT /F1 9 Tf (Manuscript) Tj ET"
#: A book: its first page is blank, the text comes on the next.
PDF = _pdf(NO_TEXT, TEXT)
#: What a print of an ended content process leaves: pages, and nothing written on them.
BLANK = _pdf(NO_TEXT, NO_TEXT)
#: Kerned text is written as an array.
KERNED = _pdf(NO_TEXT, b"BT /F1 9 Tf [(Manu) -20 (script)] TJ ET")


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
    """One export's web view and window. What it does not do at once, the test does later."""

    def __init__(self, saved: dict[str, str], *, holds: str | None) -> None:
        #: "readiness", "geometry" or "print": the step that does not come back by itself.
        #: "poll": the page is not ready yet, so the next read waits for its timer.
        #: "refused": the print operation raises instead of starting.
        #: "ends-loading", "ends-reading", "ends-printing": the content process ends there.
        #: "ends-silently": it ends during a print that does not call back.
        #: "ends-told-late": the print calls back first, the delegate hears of the end after.
        #: "blank": the print finishes with blank pages and nobody tells of an ended process.
        self.holds = holds
        self.state = WAITING if holds == "poll" else READY
        self.window = MagicMock()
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
        if self.holds == "ends-loading":
            # The answers under way still arrive.
            self.end_content_process()
        delegate = self.view.setNavigationDelegate_.call_args.args[0]
        delegate.webView_didFinishNavigation_(self.view, None)

    def end_content_process(self) -> None:
        delegate = self.view.setNavigationDelegate_.call_args.args[0]
        # WebKit asks whether the delegate wants to hear of it.
        told = getattr(delegate, "webViewWebContentProcessDidTerminate_", None)
        if told:
            told(self.view)

    def evaluate(self, script: str, handler: Any) -> None:
        readiness = script == wkwebview.RENDER_STATE_JS
        if readiness:
            self.reads += 1
        else:
            self.geometry_reads += 1
        if readiness and self.holds == "ends-reading":
            # The read under way fails as well: one ending, two reports.
            handler(None, "the web content process terminated")
            self.end_content_process()
        elif self.holds == ("readiness" if readiness else "geometry"):
            self.answers.append(handler)
        else:
            handler(self.state if readiness else PAPER, None)

    def print(self, _window: object, sink: Any, *_rest: object) -> None:
        self.sinks.append(sink)
        if self.holds == "refused":
            raise RuntimeError("the print operation was refused")
        if self.holds in ("ends-printing", "ends-silently"):
            # What the real view was seen to do: tell the delegate, then finish the print.
            self.end_content_process()
        if self.holds not in ("print", "ends-silently"):
            # "ends-told-late" keeps its text: there only the notice can fail the export.
            blank = self.holds in ("ends-printing", "blank")
            Path(self.saved["target"]).write_bytes(BLANK if blank else PDF)
            self.call_back(success=True)
        if self.holds == "ends-told-late":
            self.end_content_process()

    def answer(self, value: object) -> None:
        self.answers.pop(0)(value, None)

    def call_back(self, *, success: bool) -> None:
        self.sinks[-1].printOperationDidRun_success_contextInfo_(None, success, None)


class TextInThePdfTests(unittest.TestCase):
    """What the renderer takes for a PDF that draws text."""

    def test_the_text_is_found_wherever_a_book_has_it(self):
        for name, pdf in (
            ("a blank page first", PDF),
            ("a blank page last", _pdf(TEXT, NO_TEXT)),
            ("kerned, as an array", KERNED),
            ("lines ended with CR LF", _pdf(NO_TEXT, TEXT, line_end=b"\r\n")),
            ("not compressed", _pdf(NO_TEXT, TEXT, packed=False)),
        ):
            with self.subTest(name):
                self.assertTrue(wkwebview._shows_text(pdf))

    def test_pages_without_a_text_operator_draw_none(self):
        for name, pdf in (
            ("blank pages", BLANK),
            ("names that only begin like one", _pdf(b"/Tjx Do /TJq gs")),
            ("an operator outside every stream", b"%PDF-1.3\n(x) Tj\n%%EOF\n"),
        ):
            with self.subTest(name):
                self.assertFalse(wkwebview._shows_text(pdf))


class ExportBookkeepingTests(unittest.TestCase):
    def setUp(self) -> None:
        self.pages: list[_Page] = []
        self.timers: list[Any] = []
        self.saved: dict[str, str] = {}
        self.holds: str | None = None
        # The scratch folders of these exports, and of no other.
        self.temp = Path(tempfile.mkdtemp(prefix="quiltor-test-620-")).resolve()
        self.addCleanup(shutil.rmtree, self.temp, True)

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

        def make_window(*_args: object) -> MagicMock:
            return self.pages[-1].window

        def save_to(path: str) -> str:
            self.saved["target"] = path
            return path

        webkit.WKWebView.alloc.return_value.initWithFrame_configuration_ = make_view
        alloc = appkit.NSWindow.alloc.return_value
        alloc.initWithContentRect_styleMask_backing_defer_ = make_window
        # The main queue runs a block later: during the caller's wait, or when the test says so.
        self.blocks: list[Any] = []
        main_queue = foundation.NSOperationQueue.mainQueue.return_value
        main_queue.addOperationWithBlock_ = self.blocks.append
        drain = self.drain

        class WhileTheMainThreadRuns(queue.Queue):
            def put(self, item: object, block: bool = True, timeout: float | None = None) -> None:
                if self.full():
                    raise AssertionError("the main thread would block on a second report")
                super().put(item, block, timeout)

            def get(self, block: bool = True, timeout: float | None = None) -> object:
                drain()
                return super().get(block, timeout)

        foundation.NSTimer.scheduledTimerWithTimeInterval_repeats_block_ = (
            lambda _interval, _repeats, block: self.timers.append(block)
        )
        foundation.NSURL.fileURLWithPath_ = save_to
        fakes = {"AppKit": appkit, "Foundation": foundation, "WebKit": webkit, "objc": objc}
        self.alive: dict[Any, list[object]] = {}
        # Delegate classes and a registry of this test's own: the ones of the process stay cached.
        for patcher in (
            patch.object(tempfile, "tempdir", str(self.temp)),
            patch.dict(sys.modules, fakes),
            patch.object(wkwebview.queue, "Queue", WhileTheMainThreadRuns),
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

    def drain(self) -> None:
        while self.blocks:
            self.blocks.pop(0)()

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
        delegate = page.view.setNavigationDelegate_.call_args.args[0]
        needed = {id(item) for item in (page.view, page.window, delegate, page.sinks[0])}
        self.assertIn(
            needed,
            [{id(item) for item in objects} for objects in self.alive.values()],
            "the view, window, navigation delegate and sink of the print are not all kept",
        )

    def test_the_time_limit_keeps_the_objects_of_a_running_print(self):
        page = self.give_up_at("print")
        self.drain()
        self.assert_kept(page)

    def test_a_print_that_calls_back_after_the_limit_releases_its_objects(self):
        page = self.give_up_at("print")
        self.drain()
        page.call_back(success=False)
        self.drain()
        self.assertEqual(self.alive, {})

    def test_the_print_is_told_a_paper_every_sheet_fits(self):
        """T-619-F3: told A5 as it is, WebKit printed an empty page after every sheet."""
        self.export()
        sys.modules["AppKit"].NSMakeSize.assert_called_once_with(419, 596)

    def test_the_print_callback_itself_releases_nothing(self):
        page = self.give_up_at("print")
        self.drain()
        page.call_back(success=False)
        self.assertEqual(len(self.alive), 1, "released inside the print's own callback")

    def test_the_callers_thread_releases_nothing_itself(self):
        self.give_up_at("readiness")
        self.assertEqual(len(self.alive), 1, "released before the main queue ran")
        self.drain()
        self.assertEqual(self.alive, {})

    def test_a_finished_export_keeps_nothing(self):
        self.assertEqual(self.export(), PDF)
        self.drain()
        self.assertEqual(self.alive, {})
        self.assertEqual(list(self.temp.iterdir()), [])

    def test_the_scratch_folder_stays_until_a_print_given_up_has_ended(self):
        # AppKit has not opened the file yet: a folder removed now raises its modal alert.
        page = self.give_up_at("print")
        self.drain()
        folder = Path(self.saved["target"]).parent
        self.assertTrue(folder.is_dir(), "removed under a running print")
        page.call_back(success=False)
        self.drain()
        self.assertFalse(folder.exists(), "left behind after the print ended")

    def test_a_removal_that_fails_at_the_prints_end_still_reports_and_releases(self):
        page = self.give_up_at("print")
        self.drain()
        # Nobody waits any more, so the report is only seen in the queue itself.
        reports = page.sinks[0].results
        failing = patch.object(
            tempfile.TemporaryDirectory, "cleanup", side_effect=PermissionError("in use")
        )
        with failing:
            page.call_back(success=False)
            self.drain()
        self.assertEqual(reports.qsize(), 1, "the print's end reported nothing")
        self.assertEqual(self.alive, {})

    def test_an_export_given_up_without_a_print_removes_its_folder_at_once(self):
        self.give_up_at("geometry")
        self.assertEqual(list(self.temp.iterdir()), [])

    def test_no_print_starts_into_a_folder_that_is_gone(self):
        page = self.give_up_at("geometry")
        # The answer arrives before the main queue has heard that the caller gave up.
        page.answer(PAPER)
        self.assertEqual(page.sinks, [], "a print started into a removed folder")
        self.drain()
        self.assertEqual(self.alive, {}, "kept for a print that never started")

    def test_a_refused_print_keeps_nothing(self):
        self.holds = "refused"
        with self.assertRaisesRegex(RuntimeError, "was refused"):
            wkwebview.render("http://127.0.0.1:1/", timeout=0)
        self.drain()
        self.assertEqual(self.alive, {})
        self.assertEqual(list(self.temp.iterdir()), [])

    def test_an_export_releases_nothing_of_another_one(self):
        running = self.give_up_at("print")
        self.assertEqual(self.export(), PDF)
        self.drain()
        self.assert_kept(running)
        self.assertEqual(len(self.alive), 1, "the finished export kept its objects")
        running.call_back(success=False)
        self.drain()
        self.assertEqual(self.alive, {})

    def test_an_export_given_up_during_a_readiness_read_schedules_no_further_poll(self):
        for state in (WAITING, READY):
            with self.subTest(late_answer=state["state"]):
                self.timers.clear()
                self.alive.clear()
                page = self.give_up_at("readiness")
                self.drain()
                page.answer(state)
                self.assertEqual(self.timers, [], "another poll was scheduled")
                self.assertEqual((page.reads, page.geometry_reads), (1, 0))
                self.assertEqual(page.sinks, [])
                self.assertEqual(self.alive, {})

    def test_a_poll_scheduled_at_the_limit_reads_once_more_and_then_stops(self):
        for state in (WAITING, READY):
            with self.subTest(late_answer=state["state"]):
                self.timers.clear()
                self.alive.clear()
                page = self.give_up_at("poll")
                self.drain()
                self.assertEqual((page.reads, len(self.timers)), (1, 1), "no poll is scheduled")
                page.state = state
                self.timers.pop()(None)
                self.assertEqual((page.reads, page.geometry_reads), (2, 0))
                self.assertEqual(self.timers, [], "another poll was scheduled")
                self.assertEqual(page.sinks, [])
                self.assertEqual(self.alive, {})

    def test_an_export_given_up_before_its_print_starts_none(self):
        page = self.give_up_at("geometry")
        self.drain()
        page.answer(PAPER)
        self.assertEqual(page.sinks, [], "a print started for nobody")
        self.assertEqual(self.alive, {})

    def assert_reports_the_end(self, where: str) -> _Page:
        self.holds = where
        with self.assertRaisesRegex(RuntimeError, "web content process ended"):
            wkwebview.render("http://127.0.0.1:1/", timeout=0)
        self.drain()
        self.assertEqual(self.alive, {})
        self.assertEqual(list(self.temp.iterdir()), [])
        return self.pages[-1]

    def test_a_print_whose_content_process_ended_is_no_success(self):
        self.assert_reports_the_end("ends-printing")

    def test_an_end_told_after_the_print_called_back_is_no_success(self):
        self.assert_reports_the_end("ends-told-late")

    def test_blank_pages_are_no_success_when_nobody_tells_of_an_end(self):
        self.holds = "blank"
        with self.assertRaisesRegex(RuntimeError, "pages without text"):
            wkwebview.render("http://127.0.0.1:1/", timeout=0)
        self.drain()
        self.assertEqual(self.alive, {})

    def test_the_export_after_an_ended_one_returns_its_pdf(self):
        self.assert_reports_the_end("ends-printing")
        self.assertEqual(self.export(), PDF)

    def test_the_end_during_a_print_is_left_to_that_print_to_report(self):
        # The print's end reports it, once AppKit is done: no answer while the print runs.
        self.holds = "ends-silently"
        with self.assertRaisesRegex(RuntimeError, "did not respond"):
            wkwebview.render("http://127.0.0.1:1/", timeout=0)

    def test_a_content_process_that_ends_before_the_print_is_reported_and_starts_none(self):
        page = self.assert_reports_the_end("ends-loading")
        self.assertEqual(page.sinks, [], "a print started on an ended content process")

    def test_a_second_report_of_one_ending_does_not_block_the_main_thread(self):
        self.holds = "ends-reading"
        with self.assertRaisesRegex(RuntimeError, "Readiness check failed"):
            wkwebview.render("http://127.0.0.1:1/", timeout=0)


if __name__ == "__main__":
    unittest.main()
