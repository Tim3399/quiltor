"""Renders through WebView2's own print engine on Windows.

Measured on a Windows runner with a real WebView2 (T-459, run 47516917970): the
way below printed the book. Two things it depends on were found there and are
easy to lose again:
  - every call into WebView2 is made on the window's own thread, through
    `Invoke`. From the HTTP handler thread even reading `CoreWebView2` throws
    ("can only be accessed from the UI thread");
  - the page has to paginate while nobody sees it, which the client takes care
    of (framesWhileHidden.ts); a hidden WebView2 gets no animation frames.
`QUILTOR_PDF_RENDERER=system_browser` still switches back to an installed Edge
without a new build. Linux (webkitgtk.py) has never run and stays a known limit.

Unlike the macOS renderer this does not build its own web view. A WebView2
needs an initialised environment and a window handle to attach to, and pywebview
already does that work -- so a hidden pywebview window is created, printed from,
and destroyed. That also means this only works inside the desktop host, which is
the only place it is ever selected.

`CoreWebView2.PrintToPdfAsync` returns a .NET Task. It is started on the window's
thread and polled from the HTTP handler thread, which is safe for a Task: there
is no asyncio loop here to hand the continuation to, and the window's thread must
keep pumping messages for the print to finish. `Invoke` itself has no time limit;
a window thread that hangs holds the request, as it already would in
`create_window`.
"""

from __future__ import annotations

import time
from pathlib import Path

from quiltor.infrastructure.pdf.book_document import PAPER_GEOMETRY_JS, validate_paper_mm
from quiltor.infrastructure.pdf.hidden_window import printable_window

MM_PER_INCH = 25.4


def render(url: str, timeout: int = 90) -> bytes:
    with printable_window(url, timeout) as window:
        paper_mm = validate_paper_mm(window.evaluate_js(PAPER_GEOMETRY_JS))
        target = Path(_temporary_pdf())
        try:
            _print(window, target, timeout, paper_mm)
            data = target.read_bytes()
        finally:
            target.unlink(missing_ok=True)
    if not data:
        raise RuntimeError("PDF export produced an empty file.")
    return data


def _temporary_pdf() -> str:
    import tempfile

    handle, name = tempfile.mkstemp(suffix=".pdf")
    import os

    os.close(handle)
    return name


def _print(window, target: Path, timeout: int, paper_mm: tuple[float, float]) -> None:
    """Drive CoreWebView2.PrintToPdfAsync on the widget pywebview built."""
    form = window.native

    def start():
        control = getattr(form, "webview", None)
        core = None if control is None else control.CoreWebView2
        if core is None:
            raise RuntimeError("The WebView2 component was not ready.")
        settings = core.Environment.CreatePrintSettings()
        settings.PageWidth = paper_mm[0] / MM_PER_INCH
        settings.PageHeight = paper_mm[1] / MM_PER_INCH
        settings.MarginTop = settings.MarginBottom = 0.0
        settings.MarginLeft = settings.MarginRight = 0.0
        settings.ShouldPrintBackgrounds = True
        settings.ShouldPrintHeaderAndFooter = False
        return core.PrintToPdfAsync(str(target), settings)

    task = _on_window_thread(form, start)
    if task is None:
        raise RuntimeError("WebView2 started no print.")
    deadline = time.monotonic() + timeout
    while not task.IsCompleted:
        if time.monotonic() > deadline:
            raise RuntimeError(f"PrintToPdfAsync did not respond within {timeout}s.")
        time.sleep(0.05)
    if task.IsFaulted:
        raise RuntimeError(f"PrintToPdfAsync failed: {task.Exception}")
    if task.Result is False:
        raise RuntimeError("WebView2 did not produce a PDF.")


def _on_window_thread(form, work):
    """`work()` run on the thread that owns the form, its answer or its error handed back.

    The answer is kept in Python: what `Invoke` itself returns is a bare System.Object,
    on which pythonnet would not find the Task's properties.
    """
    box: dict = {}

    def run() -> None:
        try:
            box["value"] = work()
        except Exception as error:  # noqa: BLE001 - handed to the caller, which raises it
            box["error"] = error

    form.Invoke(_delegate(run))
    if "error" in box:
        raise RuntimeError(f"Printing through WebView2 failed: {box['error']}") from box["error"]
    return box.get("value")


def _delegate(run):
    """A .NET delegate around `run`, the shape pywebview's own calls through `Invoke` take."""
    from System import Func, Object  # pyright: ignore[reportMissingImports] -- pythonnet

    return Func[Object](run)
