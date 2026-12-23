"""A PDF export leaves no manuscript text behind, however it ends (T-606).

Each renderer runs with its print engine replaced: the engine writes the text into the file it was
given and then returns, fails, or ends the process the way a killed one does.
"""

from __future__ import annotations

import contextlib
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from collections.abc import Callable
from functools import lru_cache
from pathlib import Path
from types import SimpleNamespace
from typing import Any, NoReturn
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.infrastructure.pdf import node_chromium, webkitgtk, webview2, wkwebview
from quiltor.infrastructure.platform.restore_staging import (
    MARKER,
    MIN_AGE_SECONDS,
    PDF_PREFIX,
    UNMARKED_MIN_AGE_SECONDS,
    pdf_scratch,
    sweep_restore_staging,
)

ROOT = Path(__file__).resolve().parents[2]
#: Draws text, as a book PDF does: the wkwebview renderer refuses one that does not.
TEXT = b"stream\n(private manuscript text) Tj\nendstream"
PAPER = (148.0, 210.0)


class _EngineFailed(Exception):
    pass


Finish = Callable[[], None]


def _hard_end() -> NoReturn:
    os._exit(9)


def _succeed() -> None:
    return None


def _fail() -> NoReturn:
    raise _EngineFailed("the engine failed")


def _write(target: object, finish: Finish) -> None:
    Path(str(target)).write_bytes(TEXT)
    finish()


def _through_node(finish: Finish) -> bytes:
    def run(argv: list[str], **_options: object) -> subprocess.CompletedProcess[str]:
        _write(argv[2], finish)
        return subprocess.CompletedProcess(argv, 0, "", "")

    with patch.object(node_chromium, "_run", run):
        return node_chromium.renderer(Path("render.mjs"), Path())("http://127.0.0.1:1/")


def _through_a_hidden_window(module: Any, finish: Finish) -> bytes:
    window = contextlib.nullcontext(MagicMock())
    with (
        patch.object(module, "printable_window", lambda _url, _timeout: window),
        patch.object(module, "validate_paper_mm", lambda _value: PAPER),
        patch.object(module, "_print", lambda _window, target, *_rest: _write(target, finish)),
    ):
        return module.render("http://127.0.0.1:1/")


def _through_wkwebview(finish: Finish) -> bytes:
    """The real delegates print, against stand-ins for the macOS frameworks."""

    class NSObject:
        def init(self) -> NSObject:
            return self

        @classmethod
        def alloc(cls) -> NSObject:
            return cls()

    appkit, foundation, webkit = MagicMock(), MagicMock(), MagicMock()
    appkit.NSObject = NSObject
    objc = SimpleNamespace(
        super=super,
        python_method=lambda function: function,
        selector=lambda function, **_options: function,
    )
    saved: dict[str, str] = {}
    view = webkit.WKWebView.alloc.return_value.initWithFrame_configuration_.return_value
    operation = view.printOperationWithPrintInfo_.return_value

    def on_main_queue(block: Any) -> None:
        block()

    def save_to(path: str) -> str:
        saved["target"] = path
        return path

    def print_operation(_window: object, sink: Any, *_rest: object) -> None:
        _write(saved["target"], finish)
        sink.printOperationDidRun_success_contextInfo_(operation, True, None)

    def load(_request: object) -> None:
        view.setNavigationDelegate_.call_args.args[0].print_(view, PAPER)

    foundation.NSOperationQueue.mainQueue.return_value.addOperationWithBlock_ = on_main_queue
    foundation.NSURL.fileURLWithPath_ = save_to
    operation.runOperationModalForWindow_delegate_didRunSelector_contextInfo_ = print_operation
    view.loadRequest_ = load
    fakes = {"AppKit": appkit, "Foundation": foundation, "WebKit": webkit, "objc": objc}
    # The run builds delegate classes of its own. The ones of this process stay cached, because an
    # Objective-C class name can be registered only once.
    delegate = lru_cache(maxsize=1)(wkwebview._navigation_delegate.__wrapped__)
    sink = lru_cache(maxsize=1)(wkwebview._print_sink.__wrapped__)
    with (
        patch.dict(sys.modules, fakes),
        patch.object(wkwebview, "_navigation_delegate", delegate),
        patch.object(wkwebview, "_print_sink", sink),
    ):
        return wkwebview.render("http://127.0.0.1:1/", timeout=5)


ENGINES: dict[str, Callable[[Finish], bytes]] = {
    "node": _through_node,
    "webkitgtk": lambda finish: _through_a_hidden_window(webkitgtk, finish),
    "webview2": lambda finish: _through_a_hidden_window(webview2, finish),
    "wkwebview": _through_wkwebview,
}


class PdfScratchStagingTests(unittest.TestCase):
    def setUp(self) -> None:
        # Only this test's own folder is ever swept, never the real system temp.
        self.temp = Path(tempfile.mkdtemp(prefix="quiltor-test-606-")).resolve()
        self.addCleanup(shutil.rmtree, self.temp, True)

    def age(self, folder: Path, seconds: float = MIN_AGE_SECONDS + 60) -> None:
        then = time.time() - seconds
        os.utime(folder, (then, then))

    def files_with_text(self) -> list[Path]:
        return [p for p in self.temp.rglob("*") if p.is_file() and TEXT in p.read_bytes()]

    def assert_gone_after_a_hard_end(self, engine: str) -> None:
        done = subprocess.run(
            [sys.executable, "-m", "tests.python.test_pdf_scratch_staging", engine],
            env={
                **os.environ,
                "PYTHONPATH": os.pathsep.join([str(ROOT / "src"), str(ROOT / "tests" / "python")]),
                "TMP": str(self.temp),
                "TEMP": str(self.temp),
                "TMPDIR": str(self.temp),
            },
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=False,
            timeout=120,
        )
        self.assertEqual(done.returncode, 9, done.stderr)
        self.assertEqual(len(self.files_with_text()), 1, "the export had not written yet")
        for folder in self.temp.iterdir():
            if folder.is_dir():
                self.age(folder)
        sweep_restore_staging(self.temp)
        self.assertEqual(self.files_with_text(), [])

    def temp_of(self, renderer: str) -> Path:
        # One folder per renderer: what one leaves behind must not turn the next one red.
        folder = self.temp / renderer
        folder.mkdir()
        return folder

    def test_a_finished_export_returns_the_bytes_and_leaves_nothing(self):
        for name, engine in ENGINES.items():
            temp = self.temp_of(name)
            with self.subTest(renderer=name), patch.object(tempfile, "tempdir", str(temp)):
                self.assertEqual(engine(_succeed), TEXT)
                self.assertEqual(list(temp.iterdir()), [])

    def test_a_failed_export_leaves_nothing(self):
        for name, engine in ENGINES.items():
            temp = self.temp_of(name)
            with self.subTest(renderer=name), patch.object(tempfile, "tempdir", str(temp)):
                # wkwebview hands the engine's error on as a RuntimeError with its text.
                with self.assertRaisesRegex((_EngineFailed, RuntimeError), "the engine failed"):
                    engine(_fail)
                self.assertEqual(list(temp.iterdir()), [])

    def test_the_wkwebview_stand_in_keeps_the_delegate_classes_of_the_process(self):
        for name in ("_navigation_delegate", "_print_sink"):
            builder = getattr(wkwebview, name).__wrapped__
            # A cache as the process holds it once a real export has built its class.
            process = lru_cache(maxsize=1)(object)
            built = process()
            process.__wrapped__ = builder
            with self.subTest(factory=name), patch.object(wkwebview, name, process):
                with patch.object(tempfile, "tempdir", str(self.temp)):
                    self.assertEqual(_through_wkwebview(_succeed), TEXT)
                self.assertIs(process(), built)

    def folder_without_a_start(self, seconds: float) -> Path:
        # What a sandboxed macOS build writes: it may not start `ps` (F-606s1-1).
        folder = self.temp / f"{PDF_PREFIX}nostart"
        folder.mkdir()
        (folder / MARKER).write_text('{"pid": 1, "started": null}', encoding="utf-8")
        (folder / "book.pdf").write_bytes(TEXT)
        self.age(folder, seconds)
        return folder

    def test_a_pdf_folder_whose_marker_names_no_start_goes_after_a_week(self):
        folder = self.folder_without_a_start(UNMARKED_MIN_AGE_SECONDS + 60)
        sweep_restore_staging(self.temp)
        self.assertFalse(folder.exists())

    def test_a_pdf_folder_whose_marker_names_no_start_stays_for_a_week(self):
        folder = self.folder_without_a_start(UNMARKED_MIN_AGE_SECONDS - 600)
        sweep_restore_staging(self.temp)
        self.assertEqual(self.files_with_text(), [folder / "book.pdf"])

    def test_the_node_renderer(self):
        self.assert_gone_after_a_hard_end("node")

    def test_the_webkitgtk_renderer(self):
        self.assert_gone_after_a_hard_end("webkitgtk")

    def test_the_webview2_renderer(self):
        self.assert_gone_after_a_hard_end("webview2")

    def test_the_wkwebview_renderer(self):
        self.assert_gone_after_a_hard_end("wkwebview")

    def test_the_file_of_a_live_export_stays(self):
        with patch.object(tempfile, "tempdir", str(self.temp)), pdf_scratch() as target:
            self.age(target.parent, UNMARKED_MIN_AGE_SECONDS + 60)
            sweep_restore_staging(self.temp)
            self.assertTrue(target.is_file())

    def test_an_old_pdf_folder_without_marker_and_a_file_with_the_prefix_stay(self):
        folder = self.temp / f"{PDF_PREFIX}mine"
        folder.mkdir()
        (folder / "book.pdf").write_bytes(TEXT)
        loose = self.temp / f"{PDF_PREFIX}loose.pdf"
        loose.write_bytes(TEXT)
        for entry in (folder, loose):
            self.age(entry, UNMARKED_MIN_AGE_SECONDS + 60)
        sweep_restore_staging(self.temp)
        self.assertEqual(len(self.files_with_text()), 2)


if __name__ == "__main__":
    ENGINES[sys.argv[1]](_hard_end)
