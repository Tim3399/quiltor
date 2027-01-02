"""The WebKitGTK renderer prints a page of two sheets into a PDF of two pages (T-619).

The sheets are as large as the paper, as a book's are, and in A5, whose size is no whole number of
points: with a paper a trace too small, an empty page follows each sheet.

    python tests/desktop/webkitgtk_export.py

Linux only. Needs pywebview with PyGObject and WebKitGTK and a display, which the gate container
has (`tools/dev/window-smoke-container.sh` starts this first). Not a unittest module, like
window_smoke.py beside it: the backend suite must run without any of these. The page is only what
the renderer asks a book for; the real book is step E of window_smoke.py.
"""

from __future__ import annotations

import http.server
import os
import sys
import threading
import traceback
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
from window_smoke import pdf_pages

from quiltor.infrastructure.pdf import webkitgtk

SHEETS = 2
RENDER_SECONDS = 60
PAGE = b"""<!doctype html><meta charset="utf-8"><title>Two sheets</title>
<style>
@page { size: 148mm 210mm; margin: 0 }
body { margin: 0 }
.pagedjs_page { width: 148mm; height: 210mm; break-after: page }
.pagedjs_page:last-child { break-after: auto }
</style>
<div class="print-document" data-book-ready="true" data-book-width-mm="148"
 data-book-height-mm="210"><div class="pagedjs_page">First sheet</div><div
 class="pagedjs_page">Second sheet</div></div>
"""


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(PAGE)))
        self.end_headers()
        self.wfile.write(PAGE)

    def log_message(self, format: str, *args: Any) -> None:
        pass


def main() -> int:
    import webview  # pyright: ignore[reportMissingImports] -- desktop extra

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    result: dict[str, Any] = {}

    def export(window: Any) -> None:
        # On a thread of its own, as the server's request handler is.
        try:
            url = f"http://127.0.0.1:{server.server_address[1]}/"
            result["pdf"] = webkitgtk.render(url, RENDER_SECONDS)
        except Exception:
            result["error"] = traceback.format_exc()
        finally:
            window.destroy()

    window = webview.create_window("Quiltor", html="<p>the app's own window</p>")
    # A main loop that hangs must not hold the run up.
    watchdog = threading.Timer(3 * RENDER_SECONDS, lambda: os._exit(1))
    watchdog.daemon = True
    watchdog.start()
    webview.start(export, (window,))

    pdf = result.get("pdf", b"")
    pages = pdf_pages(pdf)
    ok = pdf.startswith(b"%PDF-") and pages == SHEETS
    print(("ok    " if ok else "FAIL  ") + f"the WebKitGTK PDF: {len(pdf)} bytes, {pages} pages")
    print(result.get("error", ""), end="", flush=True)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
