"""Renders through WebKitGTK's print operation on Linux.

Printed so far under Xvfb in the gate container only (T-619): the window smoke's book
of two chapters. No Linux desktop build ships yet. `QUILTOR_PDF_RENDERER=system_browser`
switches to driving an installed Chrome without a new build. Two things are easy to
lose again:
  - every call into GTK is made on the thread of its main loop, through `idle_add`;
  - the print goes to GTK's own file printer by name. Without a name WebKit takes the
    system's default printer, which would put the book on paper, or finds none.

Linux is where removing the browser dependency actually matters. Windows ships
Edge and macOS now prints natively, but a Linux desktop guarantees no browser at
all -- so "install Chrome to export your book" was a real dead end rather than a
theoretical one.

Like the Windows renderer this borrows a hidden pywebview window rather than
building its own view, because a WebKitGTK view needs a running GTK main loop
and pywebview already owns one.
"""

# Optional platform imports cannot resolve where the type check runs: Linux-only renderer (system PyGObject).
# pyright: reportMissingImports=false

from __future__ import annotations

import math
import queue
import time
from collections.abc import Callable
from ctypes import c_float
from pathlib import Path

from quiltor.infrastructure.pdf.book_document import PAPER_GEOMETRY_JS, validate_paper_mm
from quiltor.infrastructure.pdf.hidden_window import printable_window
from quiltor.infrastructure.pdf.read_page import read_page
from quiltor.infrastructure.platform.restore_staging import pdf_scratch


def render(url: str, timeout: int = 90) -> bytes:
    with printable_window(url, timeout) as window:
        paper_mm = validate_paper_mm(read_page(window, PAPER_GEOMETRY_JS))
        with pdf_scratch() as target:
            _print(window, target, timeout, paper_mm)
            data = target.read_bytes()
    if not data:
        raise RuntimeError("PDF export produced an empty file.")
    return data


def _find_webview(widget):
    """The WebKit2.WebView inside pywebview's window.

    Found by walking the widget tree rather than by reaching for a private
    attribute: `window.native` is the Gtk.Window, and what sits between it and
    the view is pywebview's business, not ours.
    """
    import gi

    gi.require_version("WebKit2", "4.1")
    from gi.repository import WebKit2

    if isinstance(widget, WebKit2.WebView):
        return widget
    for child in getattr(widget, "get_children", lambda: [])():
        found = _find_webview(child)
        if found is not None:
            return found
    return None


def _paper_points(paper_mm: tuple[float, float]) -> tuple[int, int]:
    """The paper told to GTK, in whole points: high enough that every sheet fits its page.

    A sheet is as large as the paper. GTK's PDF has whole points, and WebKit gives the page the
    width of the sheet in whole pixels and a height in the paper's proportion, cut to a whole
    pixel. Where that is a fraction less than the sheet, an empty page follows every sheet, as it
    did for A5 and A4 (T-619). So the width is rounded down, by less than a point (0.35 mm), and
    the height is the least that leaves room for the sheet, up to about 1.5 mm more than it.
    """
    # Rounded first, as 152.4 mm are 432 points and not a trace less.
    width_px, height_px = (round(side * 96 / 25.4, 3) for side in paper_mm)
    width = math.floor(round(paper_mm[0] * 72 / 25.4, 3))
    height = math.ceil(round(math.ceil(height_px) * width / math.floor(width_px), 3))
    # WebKit counts in 32 bits: where the height comes out exact, it can lose the last pixel.
    while _page_pixels(math.floor(width_px), width, height) < height_px:
        height += 1
    return width, height


def _page_pixels(width_px: int, width: int, height: int) -> int:
    """The height WebKit gives a page of `width_px` on paper of `width` by `height`."""
    ratio = c_float(height / width).value
    return math.floor(c_float(width_px * ratio).value)


def _print(window, target: Path, timeout: int, paper_mm: tuple[float, float]) -> None:
    import gi

    gi.require_version("Gtk", "3.0")
    gi.require_version("WebKit2", "4.1")
    from gi.repository import GLib, Gtk, WebKit2

    # Unbounded: a put from the GTK thread must never wait, and "finished" follows "failed".
    outcome: queue.SimpleQueue = queue.SimpleQueue()

    def start():
        view = _find_webview(window.native)
        if view is None:
            raise RuntimeError("The WebKitGTK component was not found.")

        settings = Gtk.PrintSettings()
        # GTK's file printer goes by its translated name, asked for as GTK itself does.
        settings.set_printer(GLib.dgettext("gtk30", "Print to File"))
        settings.set(Gtk.PRINT_SETTINGS_OUTPUT_URI, target.resolve().as_uri())
        settings.set(Gtk.PRINT_SETTINGS_OUTPUT_FILE_FORMAT, "pdf")

        width, height = _paper_points(paper_mm)
        paper = Gtk.PaperSize.new_custom(
            "quiltor-book", "Quiltor book", width, height, Gtk.Unit.POINTS
        )
        setup = Gtk.PageSetup()
        setup.set_paper_size(paper)
        for edge in ("top", "bottom", "left", "right"):
            getattr(setup, f"set_{edge}_margin")(0, Gtk.Unit.MM)

        operation = WebKit2.PrintOperation.new(view)
        operation.set_print_settings(settings)
        operation.set_page_setup(setup)
        operation.connect("finished", lambda _op: outcome.put(("ok", None)))
        operation.connect("failed", lambda _op, error: outcome.put(("error", str(error))))
        # Non-interactive -- run_dialog() is the one that would show UI. PyGObject renames
        # the method, as print was a keyword (T-619).
        operation.print_()
        return operation

    deadline = time.monotonic() + timeout
    # Held until the outcome is there: nothing else keeps the operation alive.
    operation = _on_gtk_thread(GLib.idle_add, start, timeout)
    try:
        kind, payload = outcome.get(timeout=max(0.0, deadline - time.monotonic()))
    except queue.Empty:
        raise RuntimeError(f"The print operation did not respond within {timeout}s.") from None
    finally:
        del operation
    if kind == "error":
        raise RuntimeError(f"The print operation failed: {payload}")


def _on_gtk_thread(idle_add: Callable[..., object], work: Callable[[], object], timeout: int):
    """`work()` run by pywebview's main loop, its answer or its error handed back."""
    answers: queue.SimpleQueue = queue.SimpleQueue()

    def run() -> None:
        # Returns None, so that the main loop calls it once.
        try:
            answers.put((work(), None))
        except Exception as error:  # noqa: BLE001 - handed to the caller, which raises it
            answers.put((None, error))

    idle_add(run)
    try:
        value, error = answers.get(timeout=timeout)
    except queue.Empty:
        raise RuntimeError(f"The window did not respond within {timeout}s.") from None
    if error is not None:
        raise RuntimeError(f"Printing through WebKitGTK failed: {error}") from error
    return value
