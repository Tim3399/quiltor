"""A PDF export that ends hard leaves no manuscript text behind (T-606).

Each renderer runs in a process of its own with its print engine replaced: the engine writes the
text into the file it was given and the process ends the way a killed one does.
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
from pathlib import Path
from types import ModuleType
from typing import Any, NoReturn
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.infrastructure.pdf import node_chromium, webkitgtk, webview2, wkwebview
from quiltor.infrastructure.platform.restore_staging import (
    MIN_AGE_SECONDS,
    PDF_PREFIX,
    UNMARKED_MIN_AGE_SECONDS,
    pdf_scratch,
    sweep_restore_staging,
)

ROOT = Path(__file__).resolve().parents[2]
TEXT = b"private manuscript text"
PAPER = (148.0, 210.0)


def _write_and_end(target: object) -> NoReturn:
    Path(str(target)).write_bytes(TEXT)
    os._exit(9)


def _end_in_node() -> None:
    with patch.object(node_chromium, "_run", lambda argv, **_options: _write_and_end(argv[2])):
        node_chromium.renderer(Path("render.mjs"), Path())("http://127.0.0.1:1/")


def _end_in_a_hidden_window(module: Any) -> None:
    window = contextlib.nullcontext(MagicMock())
    with (
        patch.object(module, "printable_window", lambda _url, _timeout: window),
        patch.object(module, "validate_paper_mm", lambda _value: PAPER),
        patch.object(module, "_print", lambda _window, target, *_rest: _write_and_end(target)),
    ):
        module.render("http://127.0.0.1:1/")


def _end_in_wkwebview() -> None:
    """The real delegate prints, against stand-ins for the macOS frameworks."""

    class NSObject:
        def init(self) -> NSObject:
            return self

        @classmethod
        def alloc(cls) -> NSObject:
            return cls()

    appkit, foundation, webkit, objc = (
        MagicMock(),
        MagicMock(),
        MagicMock(),
        ModuleType("objc"),
    )
    appkit.NSObject = NSObject
    objc.super = super  # type: ignore[attr-defined]
    objc.python_method = lambda function: function  # type: ignore[attr-defined]
    objc.selector = lambda function, **_options: function  # type: ignore[attr-defined]
    saved: dict[str, str] = {}
    view = webkit.WKWebView.alloc.return_value.initWithFrame_configuration_.return_value
    operation = view.printOperationWithPrintInfo_.return_value

    def on_main_queue(block: Any) -> None:
        block()

    def save_to(path: str) -> str:
        saved["target"] = path
        return path

    def print_and_end(*_args: object) -> NoReturn:
        _write_and_end(saved["target"])

    def load(_request: object) -> None:
        view.setNavigationDelegate_.call_args.args[0].print_(view, PAPER)

    foundation.NSOperationQueue.mainQueue.return_value.addOperationWithBlock_ = on_main_queue
    foundation.NSURL.fileURLWithPath_ = save_to
    operation.runOperationModalForWindow_delegate_didRunSelector_contextInfo_ = print_and_end
    view.loadRequest_ = load
    fakes = {"AppKit": appkit, "Foundation": foundation, "WebKit": webkit, "objc": objc}
    with patch.dict(sys.modules, fakes):
        wkwebview.render("http://127.0.0.1:1/", timeout=5)


ENGINES = {
    "node": _end_in_node,
    "webkitgtk": lambda: _end_in_a_hidden_window(webkitgtk),
    "webview2": lambda: _end_in_a_hidden_window(webview2),
    "wkwebview": _end_in_wkwebview,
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
    ENGINES[sys.argv[1]]()
