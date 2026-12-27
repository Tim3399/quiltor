"""An offscreen pywebview window holding a fully rendered book, for the
renderers that print through a widget rather than build one themselves.

Windows and Linux use this. macOS does not: src/quiltor/infrastructure/pdf/wkwebview.py creates its
own WKWebView, which is verified working and needs nothing from pywebview. The
other two would each have to reproduce work pywebview already does -- a WebView2
needs an initialised environment and a window handle, and a WebKitGTK view needs
a running GTK main loop -- so they borrow a window instead of building one.

Consequence worth knowing: this only works inside the desktop host, where
`webview.start()` is already running. That is the only place these renderers are
ever selected.
"""

from __future__ import annotations

import time
from contextlib import contextmanager, suppress

from quiltor.infrastructure.pdf.book_document import RENDER_STATE_JS, render_state
from quiltor.infrastructure.pdf.read_page import NoAnswerError, read_page

POLL_INTERVAL_SECONDS = 0.25


@contextmanager
def printable_window(url: str, timeout: int):
    """Yield a hidden pywebview window showing `url`, once the book has rendered.

    Destroyed on the way out, including when the caller raises -- a leaked
    hidden window would keep a whole browser process alive for the rest of the
    session.
    """
    try:
        import webview  # pyright: ignore[reportMissingImports] -- desktop extra
    except ImportError as exc:  # pragma: no cover - desktop extra only
        raise RuntimeError("PDF export requires the desktop components (pywebview).") from exc

    window = webview.create_window(
        "Quiltor PDF",
        url,
        hidden=True,
        width=800,
        height=1000,
    )
    try:
        _wait_until_rendered(window, timeout)
        yield window
    finally:
        # A failing destroy must never mask the real error.
        with suppress(Exception):
            window.destroy()


def _wait_until_rendered(window, timeout: float) -> None:
    """Poll the DOM until the book is on the page.

    Four times a second, not as fast as possible: hammering the web view with
    questions starves the content process, and the app then never gets far
    enough to render -- a mistake already made once against WKWebView.
    """
    deadline = time.monotonic() + timeout
    answered = True
    while time.monotonic() < deadline:
        state = "waiting"
        try:
            state = render_state(read_page(window, RENDER_STATE_JS))
            answered = True
            if state == "ready":
                return
            if state == "error":
                raise RuntimeError("The book view reported a pagination error.")
        except NoAnswerError:
            # Usual while the page is still loading; said below if it stays that way.
            answered = False
        except Exception:
            # Broad on purpose: run_js raises whatever the platform web view raises
            # (pywebview, WKWebView, WebView2, GTK) while the page is still loading, and
            # none of it matters -- the next poll asks again. Only the pagination error
            # raised above is real and is re-raised.
            if state == "error":
                raise
        time.sleep(POLL_INTERVAL_SECONDS)
    silent = "" if answered else " It did not answer the last question."
    raise RuntimeError(f"The book view was not ready after {timeout}s.{silent}")
