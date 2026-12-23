"""One PDF export does not end the process under another, or under itself (T-612).

The engine is the real WKWebView and its print operation, so this runs on macOS with pyobjc only.
What is kept and released is held everywhere by test_wkwebview_export_bookkeeping.
Every run is a process of its own: the failure is a segmentation fault.
"""

# Optional platform imports cannot resolve where the type check runs: macOS only (pyobjc).
# pyright: reportMissingImports=false

from __future__ import annotations

import contextlib
import os
import queue
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from collections.abc import Callable, Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.util import find_spec
from pathlib import Path
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.infrastructure.pdf import wkwebview

ROOT = Path(__file__).resolve().parents[2]
#: Unlike lengths, so one export ends while the other is still printing.
SHORT, LONG = 100, 300
#: The product's own limit: a loaded machine prints many times slower.
LIMIT_SECONDS = 90
#: How long the run loop goes on after the last export, so a late callback can arrive.
DRAIN_SECONDS = 90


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
AVAILABLE = bool(sys.platform == "darwin" and find_spec("WebKit") and find_spec("AppKit"))
if not AVAILABLE and __name__ != "__main__":
    # Without -v a skip is one letter; a run that proved nothing about the crash says so.
    # Worded as tools/dev/report-skips.mjs reads a skip, so that it finds this line without -v.
    print(f"SKIPPED_all_real_print_tests ({__name__}) skipped {NEEDS!r}", file=sys.stderr)


class _Page(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.end_headers()
        self.wfile.write(_document(int(self.path.rsplit("/", 1)[1])))

    def log_message(self, format: str, *args: object) -> None:
        pass


def _run_in_app(work: Callable[[str], None]) -> None:
    """Run `work` off the main thread while the main thread runs AppKit's loop, as the app does."""
    import AppKit
    import Foundation

    AppKit.NSApplication.sharedApplication()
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

    while worker.is_alive():
        turn()
    deadline = time.monotonic() + DRAIN_SECONDS
    while wkwebview._alive and time.monotonic() < deadline:
        turn()
    for _ in range(20):
        turn()
    server.shutdown()
    if failures:
        raise failures[0]
    assert not wkwebview._alive, "an export kept its objects"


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


CHILDREN = {
    "two": _two_at_once,
    "printing": _time_limit_while_printing,
    "before": _time_limit_before_printing,
}


@unittest.skipUnless(AVAILABLE, NEEDS)
class ConcurrentPrintTests(unittest.TestCase):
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
            self.assertEqual(done.returncode, 0, f"run {run} of {runs}:\n{done.stderr[-3000:]}")
            self.assertEqual(list(self.temp.rglob("*.pdf")), [], f"run {run} left a PDF")

    def test_two_exports_at_once_both_return_a_pdf(self):
        self.assert_every_run_ends_cleanly("two", 20)

    def test_a_time_limit_during_the_print_is_reported_and_the_process_lives(self):
        self.assert_every_run_ends_cleanly("printing", 50)

    def test_an_export_given_up_before_its_print_releases_its_objects(self):
        self.assert_every_run_ends_cleanly("before", 3)


if __name__ == "__main__":
    _run_in_app(CHILDREN[sys.argv[1]])
