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

import threading
import time
from contextlib import contextmanager, suppress

from quiltor.infrastructure.pdf.book_document import RENDER_STATE_JS, render_state
from quiltor.infrastructure.pdf.read_page import PageScriptError, read_page

POLL_INTERVAL_SECONDS = 0.25
#: The least a question gets, so that one asked just before the limit is not called unanswered.
LAST_SECONDS = 1.0
CLOSE_SECONDS = 5.0


@contextmanager
def printable_window(url: str, timeout: float):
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
        _close(window)


def _wait_until_rendered(window, timeout: float) -> None:
    """Poll the DOM until the book is on the page.

    Four times a second, not as fast as possible: hammering the web view with
    questions starves the content process, and the app then never gets far
    enough to render -- a mistake already made once against WKWebView.
    """
    deadline = time.monotonic() + timeout
    cause = ""
    while (left := deadline - time.monotonic()) > 0:
        try:
            # One question may take all the time that is left: a second one beside it would only
            # wait for the same page.
            state = render_state(read_page(window, RENDER_STATE_JS, max(left, LAST_SECONDS)))
        except PageScriptError as error:
            cause = f" The page's script failed: {error}"
        except Exception as error:  # noqa: BLE001
            # Broad on purpose: while the page is still loading, none of it matters -- the next
            # poll asks again. What stays that way is named below.
            cause = f" {error}"
        else:
            if state == "ready":
                return
            if state == "error":
                raise RuntimeError("The book view reported a pagination error.")
            cause = ""
        time.sleep(POLL_INTERVAL_SECONDS)
    raise RuntimeError(f"The book view was not ready after {timeout}s.{cause}")


def _close(window) -> None:
    """Destroy the window, but do not wait for good: closing waits for the window's own thread."""

    def destroy() -> None:
        # A failing destroy must never mask the real error.
        with suppress(Exception):
            window.destroy()

    closing = threading.Thread(target=destroy, name="close-hidden-window", daemon=True)
    closing.start()
    closing.join(CLOSE_SECONDS)
