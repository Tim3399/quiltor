"""One PDF export does not end the process under another, or under itself (T-612), and one
whose web content process ends during the print is no success (T-614).

The engine is the real WKWebView and its print operation, so this runs on macOS with pyobjc only.
What is kept and released is held everywhere by test_wkwebview_export_bookkeeping.
Every run is a process of its own: the failure is a segmentation fault.

Two tests can raise a system alert: the T-614 run, which ends a web content process on purpose,
and the T-612 run that reaches its time limit under a print. Both run only with
QUILTOR_TEST_CONTENT_PROCESS_END=1, after the yes of whoever sits at that Mac.

A manual step, not a test (T-620), with the same yes: the time limit is reached while the print
has written nothing yet. From the repository root:

    QUILTOR_TEST_CONTENT_PROCESS_END=1 PYTHONPATH=src:tests/python \
        python -m tests.python.test_wkwebview_concurrent_prints unwritten

Expected lines: the export reports its time limit with the print running, the quiltor-pdf-* folder
is still there at that moment and gone once the print has ended, and no alert is closed.
"""

# Optional platform imports cannot resolve where the type check runs: macOS only (pyobjc).
# pyright: reportMissingImports=false

from __future__ import annotations

import contextlib
import faulthandler
import json
import os
import queue
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
import zlib
from collections.abc import Callable, Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.util import find_spec
from pathlib import Path
from typing import Any
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.infrastructure.pdf import wkwebview
from quiltor.infrastructure.platform import system
from tests.python.request_timeout import REQUEST_TIMEOUT

ROOT = Path(__file__).resolve().parents[2]
#: Unlike lengths, so one export ends while the other is still printing.
SHORT, LONG = 100, 300
#: The product's own limit: a loaded machine prints many times slower.
LIMIT_SECONDS = 90
#: How long the run loop goes on after the last export, so a late callback can arrive.
DRAIN_SECONDS = 90
#: Opt-in of the runs that can raise a system alert.
END_PROCESS = "QUILTOR_TEST_CONTENT_PROCESS_END"
#: A file to keep the product page's PDF in, to look at it.
KEEP_PDF = "QUILTOR_TEST_KEEP_PDF"
END_PROCESS_NEEDS = (
    f"set {END_PROCESS}=1: it can raise a system alert"
    " (ends a web content process, or its own time limit under a print)"
)


def _document(pages: int) -> bytes:
    return (
        "<!doctype html><style>@page{size:148mm 210mm;margin:0}body{margin:0}"
        ".pagedjs_page{width:148mm;height:209mm;break-after:page}</style>"
        '<div class="print-document" data-book-ready="true"'
        ' data-book-width-mm="148" data-book-height-mm="210">'
        + "".join(
            f'<div class="pagedjs_page">{"Manuscript text. " * 100}{page}</div>'
            for page in range(pages)
        )
        + "</div>"
    ).encode()


NEEDS = "needs macOS and pyobjc: the real WKWebView print operation"
AVAILABLE = bool(system.os_name() == "macos" and find_spec("WebKit") and find_spec("AppKit"))
if not AVAILABLE and __name__ != "__main__":
    # Without -v a skip is one letter; a run that proved nothing about the crash says so.
    # Worded as tools/dev/report-skips.mjs reads a skip, so that it finds this line without -v.
    print(f"SKIPPED_all_real_print_tests ({__name__}) skipped {NEEDS!r}", file=sys.stderr)
elif os.environ.get(END_PROCESS) != "1" and __name__ != "__main__":
    print(
        f"SKIPPED_opt_in_print_tests ({__name__}) skipped {END_PROCESS_NEEDS!r}",
        file=sys.stderr,
    )


class _Page(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.end_headers()
        self.wfile.write(_document(int(self.path.rsplit("/", 1)[1])))

    def log_message(self, format: str, *args: object) -> None:
        pass


def _diagnosis(event: str) -> None:
    """One line of what happened, written at once: it has to survive the watchdog's exit."""
    print(f"DIAGNOSIS {time.monotonic():.3f} {event}", file=sys.stderr, flush=True)


def _texts(view: Any) -> Iterator[str]:
    if view.respondsToSelector_(b"stringValue") and view.stringValue():
        yield str(view.stringValue())
    for child in view.subviews():
        yield from _texts(child)


#: One entry for each alert this child had to close.
_closed_alerts: list[None] = []


def _close_modal_alerts() -> None:
    """Main thread. A print AppKit cannot finish raises a modal alert ("Error while printing"),
    which holds the main thread until someone answers it: close it, so no dialog stays behind."""
    import AppKit
    import Foundation

    def close(_timer: object) -> None:
        alert = AppKit.NSApp().modalWindow()
        if alert is None:
            return
        _closed_alerts.append(None)
        try:
            _diagnosis(f"modal AppKit alert: {list(_texts(alert.contentView()))}")
        finally:
            _diagnosis("closing the modal AppKit alert")
            AppKit.NSApp().abortModal()

    timer = Foundation.NSTimer.timerWithTimeInterval_repeats_block_(0.3, True, close)
    Foundation.NSRunLoop.currentRunLoop().addTimer_forMode_(timer, AppKit.NSModalPanelRunLoopMode)


def _run_in_app(work: Callable[[str], None], on_turn: Callable[[], None] | None = None) -> None:
    """Run `work` off the main thread while the main thread runs AppKit's loop, as the app does."""
    import AppKit
    import Foundation

    AppKit.NSApplication.sharedApplication()
    if on_turn:
        _close_modal_alerts()
    server = ThreadingHTTPServer(("127.0.0.1", 0), _Page)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    failures: list[BaseException] = []

    def guarded() -> None:
        try:
            work(f"http://127.0.0.1:{server.server_address[1]}/")
        except BaseException as exc:  # reported on the main thread
            failures.append(exc)

    worker = threading.Thread(target=guarded, daemon=True)
    worker.start()

    def turn() -> None:
        Foundation.NSRunLoop.currentRunLoop().runUntilDate_(
            Foundation.NSDate.dateWithTimeIntervalSinceNow_(0.05)
        )
        if on_turn:
            on_turn()

    while worker.is_alive():
        turn()
    # A print that never calls back keeps its export for good: nothing to wait for.
    deadline = time.monotonic() + (0 if _hung else DRAIN_SECONDS)
    while wkwebview._alive and time.monotonic() < deadline:
        turn()
    for _ in range(20):
        turn()
    server.shutdown()
    if failures:
        raise failures[0]
    assert _hung or not wkwebview._alive, "an export kept its objects"


def _two_at_once(url: str) -> None:
    results: list[bytes] = []
    errors: list[BaseException] = []

    def export(pages: int) -> None:
        try:
            results.append(wkwebview.render(f"{url}{pages}", timeout=LIMIT_SECONDS))
        except BaseException as exc:
            errors.append(exc)

    threads = [threading.Thread(target=export, args=(pages,)) for pages in (SHORT, LONG)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert not errors, errors
    assert len(results) == 2
    for data in results:
        assert data.startswith(b"%PDF-") and b"%%EOF" in data[-64:], "not a complete PDF"


def _written(target: Path) -> bool:
    # AppKit replaces the file while printing, so it can be missing for a moment.
    try:
        return target.stat().st_size > 0
    except FileNotFoundError:
        return False


def _time_limit_while_printing(url: str) -> None:
    """The limit is reached when the print's first bytes are on disk."""
    targets: list[Path] = []
    real_scratch = wkwebview.pdf_scratch

    @contextlib.contextmanager
    def watched() -> Iterator[Path]:
        with real_scratch() as target:
            targets.append(target)
            yield target

    class LimitWhilePrinting(queue.Queue):
        def get(self, block: bool = True, timeout: float | None = None) -> object:
            deadline = time.monotonic() + LIMIT_SECONDS
            while not _written(targets[0]):
                assert time.monotonic() < deadline, "the print never wrote"
                time.sleep(0.001)
            raise queue.Empty

    with (
        patch.object(wkwebview, "pdf_scratch", watched),
        patch.object(wkwebview.queue, "Queue", LimitWhilePrinting),
    ):
        try:
            wkwebview.render(f"{url}{LONG}", timeout=1)
        except RuntimeError as exc:
            assert "did not respond within 1s" in str(exc), exc
        else:
            raise AssertionError("the export did not report its time limit")
    # Either the running print's objects were released, or the run proved nothing.
    assert wkwebview._alive, "nothing is kept for the running print"


def _time_limit_before_printing(url: str) -> None:
    try:
        wkwebview.render(f"{url}{SHORT}", timeout=0)
    except RuntimeError as exc:
        assert "did not respond within 0s" in str(exc), exc
    else:
        raise AssertionError("the export did not report its time limit")


def _time_limit_before_the_first_byte(url: str) -> None:
    """The manual step of T-620: the limit is reached as soon as the print runs."""
    # A fix that does not hold shows as an alert or a hang: neither is left behind.
    faulthandler.dump_traceback_later(3 * LIMIT_SECONDS, exit=True)
    targets: list[Path] = []
    real_scratch = wkwebview.pdf_scratch

    @contextlib.contextmanager
    def watched() -> Iterator[Path]:
        with real_scratch() as target:
            targets.append(target)
            yield target

    class LimitOncePrinting(queue.Queue):
        def get(self, block: bool = True, timeout: float | None = None) -> object:
            deadline = time.monotonic() + LIMIT_SECONDS
            while not any(export.printing for export in list(wkwebview._alive)):
                assert time.monotonic() < deadline, "the print never started"
                time.sleep(0.001)
            raise queue.Empty

    with (
        patch.object(wkwebview, "pdf_scratch", watched),
        patch.object(wkwebview.queue, "Queue", LimitOncePrinting),
    ):
        try:
            wkwebview.render(f"{url}{LONG}", timeout=1)
        except RuntimeError as exc:
            assert "did not respond within 1s" in str(exc), exc
        else:
            raise AssertionError("the export did not report its time limit")
    folder = targets[0].parent
    printing = any(export.printing for export in list(wkwebview._alive))
    there = folder.is_dir()
    written = _written(targets[0])
    _diagnosis(f"at the time limit: printing {printing}, folder {there}, written {written}")
    deadline = time.monotonic() + LIMIT_SECONDS
    while wkwebview._alive and time.monotonic() < deadline:
        time.sleep(0.05)
    ended = not wkwebview._alive
    _diagnosis(f"after the print's end: print ended {ended}, folder {folder.is_dir()}")
    assert printing and there, "the folder was not there under the running print"
    assert ended and not folder.is_dir(), "the folder did not go with the print's end"
    assert not _closed_alerts, "AppKit raised an alert"


def _product_with_a_book() -> tuple[Any, Callable[..., tuple[int, bytes]], str]:
    """The product's server with this renderer and a book in it: a title, two chapters and an empty
    one. Returns the application, a signed-in request and the book's world."""
    from quiltor.hosts.desktop.app import _start_server, owner_url
    from quiltor.hosts.web import server

    application, port = _start_server(
        server, lambda: server.build_web_application(render_pdf=wkwebview.render)
    )
    base = f"http://127.0.0.1:{port}"
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor())
    opener.open(owner_url(port, application.identity), timeout=REQUEST_TIMEOUT).close()

    def call(method: str, path: str, body: object = None) -> tuple[int, bytes]:
        request = urllib.request.Request(
            base + path,
            data=None if body is None else json.dumps(body).encode(),
            headers={"Content-Type": "application/json", "Origin": base},
            method=method,
        )
        try:
            with opener.open(request, timeout=2 * LIMIT_SECONDS) as answer:
                return answer.status, answer.read()
        except urllib.error.HTTPError as error:
            return error.code, error.read()

    status, raw = call("POST", "/api/worlds/create", {"title": "Die Überfahrt"})
    assert status == 200, (status, raw)
    world = json.loads(raw)["world"]["id"]
    path = f"/api/manuscript?world={world}"
    status, raw = call("GET", path)
    assert status == 200, (status, raw)
    document = json.loads(raw)
    # The new world's structure names the chapter these replace, so it goes.
    payload = {name: value for name, value in document["payload"].items() if name != "structure"}
    chapters = (
        ("Am Hafen", "Der Morgen lag still über dem Hafen, und die Boote schliefen noch. " * 60),
        ("Die Fahrt", "Gegen Mittag kam Wind auf, und sie setzten die Segel zur Insel. " * 60),
        ("Noch leer", ""),
    )
    payload["chapters"] = [
        {"id": f"kapitel-{number}", "title": title, "body": body, "note": ""}
        for number, (title, body) in enumerate(chapters, start=1)
    ]
    document["payload"] = payload
    status, raw = call("PUT", path, document)
    assert status == 200, (status, raw)
    return application, call, world


def _the_products_own_page(_url: str) -> None:
    """The book through the product's route: the built client with its bundled web fonts."""
    application, call, world = _product_with_a_book()
    printed: list[bytes] = []
    real = wkwebview._shows_text

    def looked_at(pdf: bytes) -> bool:
        printed.append(pdf)
        return real(pdf)

    with patch.object(wkwebview, "_shows_text", looked_at):
        status, data = call("POST", "/api/book.pdf", {"worldId": world})
    if printed and os.environ.get(KEEP_PDF):
        Path(os.environ[KEEP_PDF]).write_bytes(printed[0])
    application.close()
    assert status == 200, (status, data[:500], "printed" if printed else "nothing printed")
    assert data.startswith(b"%PDF-") and data == printed[0], "not the printed book"
    assert b"EBGaramond" in data, "printed without the client's bundled font"


def _text_operators(pdf: bytes) -> int:
    found = 0
    for stream in re.findall(rb"stream\r?\n(.*?)endstream", pdf, re.S):
        with contextlib.suppress(zlib.error):
            found += len(re.findall(rb"T[jJ]\b", zlib.decompressobj().decompress(stream)))
    return found


#: Set when the export under an ended content process ran into its time limit.
_hung: list[str] = []


def _diagnose_the_printed_file(target: Path) -> None:
    """What the renderer's check of the PDF makes of this print, also where the notice of the
    ended process wins and render() never gets to ask."""
    try:
        data = target.read_bytes()
    except OSError as exc:
        _diagnosis(f"printed file not read: {exc!r}")
        return
    _diagnosis(f"printed file: {len(data)} bytes, draws text: {wkwebview._shows_text(data)}")


def _record_the_two_events() -> None:
    """Which of the print's callback and WebKit's notice comes first, and on which thread. For
    the diagnosis of a hang: the methods of the product's classes, with a line before each."""
    import AppKit
    import objc

    def record(cls: Any, name: str, signature: bytes) -> None:
        original = cls.__dict__[name].callable

        def recorded(self: Any, *arguments: Any) -> None:
            main = bool(AppKit.NSThread.isMainThread())
            ended = self.export.content_process_ended
            _diagnosis(f"{name} main thread: {main}, end already noted: {ended}")
            if name.startswith("printOperationDidRun"):
                _diagnose_the_printed_file(self.target)
            original(self, *arguments)

        selector = name.replace("_", ":").encode()
        setattr(cls, name, objc.selector(recorded, selector=selector, signature=signature))

    record(wkwebview._print_sink(), "printOperationDidRun_success_contextInfo_", b"v@:@Z^v")
    record(wkwebview._navigation_delegate(), "webViewWebContentProcessDidTerminate_", b"v@:@")


def _is_content_process(pid: int) -> bool:
    """Never 0 or below, which SIGKILL takes for a whole process group. An XPC service is
    launchd's child, not this test's: what ties it to this test is the view that named it."""
    if pid <= 0:
        return False
    command = subprocess.run(
        ["/bin/ps", "-p", str(pid), "-o", "comm="], capture_output=True, text=True, check=False
    ).stdout.strip()
    return command.endswith("com.apple.WebKit.WebContent")


#: Content processes of this child's own views it has ended, and whether it still has one to end.
_ended: list[int] = []
_end_next_print = threading.Event()


def _end_the_content_process_of_a_started_print() -> None:
    """Main thread, between two turns of the loop: the print has started and not finished."""
    if not _end_next_print.is_set():
        return
    for export, objects in list(wkwebview._alive.items()):
        if export.printing:
            _end_next_print.clear()
            # Private WebKit, for this test only: the process of this view and no other.
            view: Any = objects[0]
            pid = view._webProcessIdentifier()
            if not _is_content_process(pid):
                _diagnosis(f"not ended: {pid} is not the view's content process")
                return
            _diagnosis(f"ending content process {pid}")
            # Only ever on a Mac; named so for the type check on Windows, which has no SIGKILL.
            os.kill(pid, getattr(signal, "SIGKILL", signal.SIGTERM))
            _ended.append(pid)


def _content_process_ends_while_printing(url: str) -> None:
    # AppKit answers a print it cannot save with a modal alert: end this process, and the
    # alert with it, rather than leave it on the desktop.
    # Under the parent's limit of 300 s, so the lines above reach it.
    faulthandler.dump_traceback_later(3 * LIMIT_SECONDS, exit=True)
    _record_the_two_events()
    _end_next_print.set()
    try:
        data = wkwebview.render(f"{url}{LONG}", timeout=LIMIT_SECONDS)
    except RuntimeError as exc:
        # Every error is a right answer while exactly one process was ended (below): what must
        # not happen is a success. The line names the one it was: WebKit's notice, blank pages,
        # a print that says it failed, or the time limit (a print that never finished, seen once
        # in about 12 runs, cause unknown).
        _diagnosis(f"render raised: {exc}")
        if "did not respond within" in str(exc):
            _hung.append(str(exc))
    else:
        raise AssertionError(
            f"a success of {len(data)} bytes with {_text_operators(data)} text operators,"
            f" content processes ended: {len(_ended)}"
        )
    assert len(_ended) == 1, "no content process was ended during the print"
    data = wkwebview.render(f"{url}{LONG}", timeout=LIMIT_SECONDS)
    assert _text_operators(data) >= LONG, "the next export of the same book lacks its text"


CHILDREN = {
    "two": _two_at_once,
    "printing": _time_limit_while_printing,
    "before": _time_limit_before_printing,
    "ended": _content_process_ends_while_printing,
    "product": _the_products_own_page,
    "unwritten": _time_limit_before_the_first_byte,
}
#: The children that can raise a system alert: they run only with the opt-in.
OPT_IN_CHILDREN = ("ended", "printing", "unwritten")


class _RealPrints(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = Path(tempfile.mkdtemp(prefix="quiltor-test-612-")).resolve()
        self.addCleanup(shutil.rmtree, self.temp, True)

    def assert_every_run_ends_cleanly(self, child: str, runs: int) -> None:
        env = {
            **os.environ,
            "PYTHONPATH": os.pathsep.join([str(ROOT / "src"), str(ROOT / "tests" / "python")]),
            "TMPDIR": str(self.temp),
        }
        for run in range(1, runs + 1):
            done = subprocess.run(
                [sys.executable, "-m", "tests.python.test_wkwebview_concurrent_prints", child],
                env=env,
                cwd=ROOT,
                capture_output=True,
                text=True,
                check=False,
                timeout=300,
            )
            for line in done.stderr.splitlines():
                if line.startswith("DIAGNOSIS "):
                    print(line, file=sys.stderr)
            self.assertEqual(done.returncode, 0, f"run {run} of {runs}:\n{done.stderr[-3000:]}")
            self.assertEqual(list(self.temp.rglob("*.pdf")), [], f"run {run} left a PDF")


# Not on a Mac: a child that did not refuse would end a process there.
@unittest.skipIf(AVAILABLE, "only where the child cannot reach a process")
class ChildByNameTests(unittest.TestCase):
    def test_a_child_that_can_raise_an_alert_refuses_without_the_opt_in(self):
        for child in ("ended", "printing", "unwritten"):
            with self.subTest(child):
                self.assert_refuses(child)

    def test_without_the_opt_in_a_mac_skips_both_tests_that_can_raise_an_alert(self):
        # The module as a Mac with pyobjc would load it; nothing of it runs.
        script = (
            "import importlib, importlib.util\n"
            "import _isolation\n"
            "from quiltor.infrastructure.pdf import wkwebview\n"
            "from quiltor.infrastructure.platform import system\n"
            "system.os_name = lambda: 'macos'\n"
            "importlib.util.find_spec = lambda name, *rest: object()\n"
            "module = importlib.import_module('test_wkwebview_concurrent_prints')\n"
            "for case in (module._RealPrints.__subclasses__()):\n"
            "    for name in unittest.defaultTestLoader.getTestCaseNames(case):\n"
            "        method = getattr(case, name)\n"
            "        skipped = any(\n"
            "            getattr(item, '__unittest_skip__', False) for item in (case, method))\n"
            "        print(name, skipped)\n"
        )
        env = {name: value for name, value in os.environ.items() if name != END_PROCESS}
        env["PYTHONPATH"] = os.pathsep.join([str(ROOT / "src"), str(ROOT / "tests" / "python")])
        done = subprocess.run(
            [sys.executable, "-c", "import unittest\n" + script],
            env=env,
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=False,
            timeout=60,
        )
        self.assertEqual(done.returncode, 0, done.stderr)
        skipped = {line.split()[0] for line in done.stdout.splitlines() if line.endswith(" True")}
        self.assertEqual(
            skipped,
            {
                "test_a_time_limit_during_the_print_is_reported_and_the_process_lives",
                "test_an_export_whose_content_process_ends_during_the_print_raises",
            },
        )
        self.assertEqual(len(done.stdout.splitlines()), 5, done.stdout)

    def assert_refuses(self, child: str) -> None:
        env = {name: value for name, value in os.environ.items() if name != END_PROCESS}
        env["PYTHONPATH"] = os.pathsep.join([str(ROOT / "src"), str(ROOT / "tests" / "python")])
        done = subprocess.run(
            [sys.executable, "-m", "tests.python.test_wkwebview_concurrent_prints", child],
            env=env,
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=False,
            timeout=60,
        )
        self.assertEqual(done.returncode, 1, done.stderr)
        self.assertIn(END_PROCESS_NEEDS, done.stderr)
        self.assertNotIn("Traceback", done.stderr)


class CrashRunJudgementTests(unittest.TestCase):
    """What the run that ends a content process takes for right. No engine and no process here."""

    def run_child(self, outcome: str | None, *, ends: int = 1) -> list[str]:
        lines: list[str] = []
        ended: list[int] = []
        module = sys.modules[__name__]

        def render(_url: str, timeout: int) -> bytes:
            if ended or lines:
                return b"the next export"
            ended.extend([4711] * ends)
            lines.append("")
            if outcome is None:
                return b"blank"
            raise RuntimeError(outcome)

        with (
            patch.object(wkwebview, "render", render),
            patch.object(module, "_ended", ended),
            patch.object(module, "_hung", []),
            patch.object(module, "_end_next_print", threading.Event()),
            patch.object(module, "_record_the_two_events", lambda: None),
            patch.object(module, "_diagnosis", lines.append),
            patch.object(module, "_text_operators", lambda _pdf: LONG),
            patch.object(faulthandler, "dump_traceback_later"),
        ):
            _content_process_ends_while_printing("http://127.0.0.1:1/")
        return lines

    def test_every_error_is_right_and_is_named(self):
        for error in (
            wkwebview.CONTENT_PROCESS_ENDED,
            wkwebview.WITHOUT_TEXT,
            "The print operation did not produce a PDF.",
            "PDF export did not respond within 90s.",
        ):
            with self.subTest(error):
                self.assertIn(f"render raised: {error}", self.run_child(error))

    def test_a_success_is_wrong(self):
        with self.assertRaisesRegex(AssertionError, "a success of"):
            self.run_child(None)

    def test_an_error_without_an_ended_process_is_wrong(self):
        with self.assertRaisesRegex(AssertionError, "no content process was ended"):
            self.run_child(wkwebview.CONTENT_PROCESS_ENDED, ends=0)


@unittest.skipUnless(AVAILABLE, NEEDS)
class ConcurrentPrintTests(_RealPrints):
    def test_the_products_own_print_page_comes_out_as_a_pdf(self):
        self.assert_every_run_ends_cleanly("product", 1)

    def test_two_exports_at_once_both_return_a_pdf(self):
        self.assert_every_run_ends_cleanly("two", 20)

    def test_an_export_given_up_before_its_print_releases_its_objects(self):
        self.assert_every_run_ends_cleanly("before", 3)


@unittest.skipUnless(AVAILABLE, NEEDS)
@unittest.skipUnless(os.environ.get(END_PROCESS) == "1", END_PROCESS_NEEDS)
class TimeLimitUnderAPrintTests(_RealPrints):
    def test_a_time_limit_during_the_print_is_reported_and_the_process_lives(self):
        self.assert_every_run_ends_cleanly("printing", 50)


@unittest.skipUnless(AVAILABLE, NEEDS)
@unittest.skipUnless(os.environ.get(END_PROCESS) == "1", END_PROCESS_NEEDS)
class EndedContentProcessTests(_RealPrints):
    def test_an_export_whose_content_process_ends_during_the_print_raises(self):
        # One run: it ends a process on purpose.
        self.assert_every_run_ends_cleanly("ended", 1)


if __name__ == "__main__":
    # Named by hand as well: the opt-in is for the process that gets ended, not for unittest.
    if sys.argv[1] in OPT_IN_CHILDREN and os.environ.get(END_PROCESS) != "1":
        sys.exit(END_PROCESS_NEEDS)
    # A child with a function for each turn of the loop gets the alert closer too.
    on_turn = {
        "ended": _end_the_content_process_of_a_started_print,
        "unwritten": lambda: None,
    }.get(sys.argv[1])
    _run_in_app(CHILDREN[sys.argv[1]], on_turn)
