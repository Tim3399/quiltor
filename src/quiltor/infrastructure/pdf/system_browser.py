"""Renders by driving the OS's already-installed Chrome or Edge.

The desktop build's renderer wherever launching another application is allowed
-- the Developer ID `.dmg`, the Inno Setup `.exe`, and the Microsoft Store's
MSIX package, which is not sandboxed the way a Mac App Store app is.

Playwright for Python bundles a small driver of its own, so no system Node.js is
needed, and `channel="chrome"/"msedge"` reuses the installed browser instead of
downloading a dedicated Chromium -- worth ~250-300 MB in the frozen build.

Not usable in a Mac App Store build: the sandbox refuses to launch an executable
outside our own bundle, and "requires another app to be installed" is its own
review problem. wkwebview.py is the answer there.
"""

from __future__ import annotations

from quiltor.application.errors import PdfRendererError
from quiltor.infrastructure.pdf.book_document import RENDER_STATE_JS, render_state
from quiltor.infrastructure.pdf.node_chromium import classify_failure, sandbox_disabled

CHANNELS = ("chrome", "msedge")


def render(url: str, timeout: int = 90) -> bytes:
    """The PDF, or PdfRendererError with a category: Playwright's text can quote the URL and
    its token, so it never leaves this function."""
    # local import: `desktop` extra only
    from playwright.sync_api import sync_playwright  # pyright: ignore[reportMissingImports]

    refused: set[str] = set()
    with sync_playwright() as p:
        for channel in CHANNELS:
            try:
                # Playwright turns the sandbox off unless it is asked for.
                browser = p.chromium.launch(
                    channel=channel, headless=True, chromium_sandbox=not sandbox_disabled()
                )
            except Exception as error:  # noqa: BLE001 - try the next browser, keep the reason
                refused.add(classify_failure(str(error)))
                continue
            try:
                page = browser.new_page()
                page.goto(url, wait_until="networkidle", timeout=timeout * 1000)
                page.wait_for_function(
                    """() => {
                      const root = document.querySelector('.print-document');
                      return root?.dataset.bookError === 'true' ||
                        (root?.dataset.bookReady === 'true' &&
                          root.querySelector('.pagedjs_page'));
                    }""",
                    timeout=timeout * 1000,
                )
                state = render_state(page.evaluate(RENDER_STATE_JS))
                if state == "error":
                    raise RuntimeError("The book view reported a pagination error.")
                if state != "ready":
                    raise RuntimeError("The book view reported readiness without physical pages.")
                page.emulate_media(media="print")
                return page.pdf(
                    prefer_css_page_size=True, print_background=True, display_header_footer=False
                )
            except Exception as error:  # noqa: BLE001 - only its category leaves
                raise PdfRendererError(classify_failure(str(error))) from None
            finally:
                browser.close()
    # Any of them: the "not found" of Edge must not hide that Chrome could not start its sandbox.
    raise PdfRendererError(
        "sandbox_unavailable" if "sandbox_unavailable" in refused else "browser_launch_failed"
    )
