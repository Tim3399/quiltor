"""The proof that the desktop window works under the enforced content policy (T-277, part 5).

The harness (`window_smoke.py`) runs one small server for reports beside all its starts. In the
window's process, and only there, every answer that carries the product's policy
  - names that server as `report-uri`, the policy itself unchanged, and
  - carries a second, report-only policy that allows nothing. It blocks nothing and makes every
    document report from its first moment: the control that shows that reports arrive at all.

A silent web view would otherwise look like a clean one. The product keeps no `report-uri`.
"""

from __future__ import annotations

import http.server
import json
import threading
import time
import urllib.request
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl, urlsplit

ROOT = Path(__file__).resolve().parents[2]
POLICY = "Content-Security-Policy"
REPORT_ONLY = "Content-Security-Policy-Report-Only"
#: A report is sent beside the page's work; what it says is read this much later.
REPORT_SECONDS = 3
#: What a page shows of itself in its address when it is the book that is being printed.
PRINT_PAGE = "bookRender"
PROBE, INLINE, EVAL = "/smoke-policy.js", "/smoke-inline.js", "/smoke-eval.js"
#: A name the server's own rule for the model's worker matches, so it gets the real header.
WORKER = "/assets/browserAi.worker-smoke.js"

#: The smallest valid module, started: WebKit compiles one under any policy and refuses to start it
#: (measured in WebKitGTK 2.52).
START_MODULE = """
function startModule(tell) {
  WebAssembly.instantiate(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])).then(
    function () { tell("runs"); },
    function () { tell("refused"); },
  );
}
"""
#: Served by the app's origin: WebView2 lets code injected by the host past the policy.
SCRIPTS = {
    PROBE: START_MODULE
    + """
window.__policy = {};
startModule(function (found) { window.__policy.page = found; });
(function () {
  var worker = new Worker("%s");
  worker.onmessage = function (event) { window.__policy.worker = event.data; };
  worker.onerror = function () { window.__policy.worker = "no worker"; };
  var shipped = %s;
  if (!shipped) { window.__policy.shipped = "missing"; return; }
  var real = new Worker(shipped, { type: "module" });
  real.onerror = function (event) {
    window.__policy.shipped = "error: " + (event.message || "it did not load");
  };
  setTimeout(function () {
    window.__policy.shipped = window.__policy.shipped || "started";
    real.terminate();
  }, 5000);
})();
""",
    INLINE: """
var script = document.createElement("script");
script.textContent = "window.__smokeInline = 1;";
document.head.append(script);
window.__policy.inline = typeof window.__smokeInline;
""",
    EVAL: """
try {
  new Function("return 1")();
  window.__policy.eval = "ran";
} catch (error) { window.__policy.eval = "refused"; }
""",
    WORKER: START_MODULE + "startModule(function (found) { postMessage(found); });",
}


# ---------------------------------------------------------------------- the harness


def address(url: str) -> str:
    """An address without its values: an open code or a render token may stand in it."""
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https"):
        return url[:40]
    names = "&".join(sorted({name for name, _ in parse_qsl(parts.query, True)}))
    return parts.path + (f"?{names}" if names else "")


def read_report(kind: str, body: bytes) -> Iterator[dict[str, str]]:
    """One report in either form a web view sends: `report-uri`'s own, or the Reporting API's."""
    data = json.loads(body)
    for one in data if isinstance(data, list) else [data]:
        report = one.get("csp-report") or one.get("body") or {}
        directive = (
            report.get("effective-directive")
            or report.get("effectiveDirective")
            or report.get("violated-directive")
            or ""
        )
        yield {
            "policy": kind,
            "document": address(report.get("document-uri") or report.get("documentURL") or ""),
            "directive": directive.split(" ")[0],
            "blocked": address(report.get("blocked-uri") or report.get("blockedURL") or ""),
        }


class Reports:
    """Collects what the web view reports, start by start."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._seen: list[dict[str, str]] = []
        reports = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                try:
                    found = list(read_report(self.path.strip("/"), body))
                except (ValueError, AttributeError):
                    found = [{"policy": "unreadable", "document": body[:200].decode("latin-1")}]
                with reports._lock:
                    reports._seen += found
                self._answer(b"")

            def do_GET(self) -> None:
                with reports._lock:
                    self._answer(json.dumps(reports._seen).encode())

            def do_OPTIONS(self) -> None:
                self._answer(b"")

            def _answer(self, body: bytes) -> None:
                self.send_response(200)
                self.send_header("Access-Control-Allow-Origin", "*")
                self.send_header("Access-Control-Allow-Headers", "Content-Type")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, format: str, *args: Any) -> None:
                pass

        self._server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self._server.server_address[1]}"

    def __enter__(self) -> Reports:
        threading.Thread(target=self._server.serve_forever, daemon=True).start()
        return self

    def __exit__(self, *_: object) -> None:
        self._server.shutdown()
        self._server.server_close()

    def take(self) -> dict[str, Any]:
        """What has come since the last start: every refusal, and which documents reported."""
        with self._lock:
            seen, self._seen = self._seen, []
        return {
            "refused": [one for one in seen if one["policy"] != "control"],
            "control": sorted({one["document"] for one in seen if one["policy"] == "control"}),
        }


def judge(step: str, name: str, result: dict[str, Any], check: Callable[[bool, str], None]) -> None:
    """The policy in one start. `policy` and `no-ai` are the starts with the steps of `probe`."""
    refused = result.get("refused")
    control = result.get("control") or []
    headers = result.get("policies")
    check(headers == [POLICY], f"P: {name}: every page came under the enforced policy ({headers})")
    check(
        any(PRINT_PAGE not in one for one in control),
        f"P: {name}: the control heard from the app's page ({json.dumps(control)})",
    )
    if step == "export":
        check(
            any(PRINT_PAGE in one for one in control),
            f"P: {name}: and from the book that is printed",
        )
    if step not in ("policy", "no-ai"):
        check(refused == [], f"P: {name}: nothing was refused ({json.dumps(refused)})")
        return

    before = result.get("refusedBefore")
    check(before == [], f"P: {name}: nothing was refused by itself ({json.dumps(before)})")
    wanted = "runs" if step == "policy" else "refused"
    for place in ("page", "worker"):
        found = (result.get("probe") or {}).get(place)
        check(
            found == wanted,
            f"P: {name}: WebAssembly in the {place} {wanted if wanted == 'runs' else 'is refused'} ({found})",
        )
    if step == "no-ai":
        found = result.get("eval")
        check(found == "refused", f"P: {name}: text is not run as a script ({found})")
        return
    found = (result.get("probe") or {}).get("shipped")
    check(found == "started", f"P: {name}: the worker of the browser AI starts ({found})")
    between = result.get("refusedBetween")
    check(between == [], f"P: {name}: and none of it was refused ({json.dumps(between)})")
    found = result.get("inline")
    check(found == "undefined", f"P: {name}: a script written into the page does not run ({found})")
    kinds = {(one.get("directive", "")[:10], one.get("blocked")) for one in refused or []}
    check(
        kinds == {("script-src", "inline")},
        f"P: {name}: and exactly that is reported as refused ({json.dumps(refused)})",
    )


# ------------------------------------------------------------------ the window process


def install(url: str, running: dict[str, Any]) -> None:
    """Add the reports to what the server of this process sends, and serve the scripts."""
    from quiltor.hosts.web import server

    names: set[str] = set()
    running["policies"] = names
    running["reports"] = url
    handler: Any = server.Handler
    send_header, end_headers, do_get = handler.send_header, handler.end_headers, handler.do_GET

    def reporting_header(self: Any, keyword: str, value: str) -> None:
        if keyword in (POLICY, REPORT_ONLY):
            self._smoke_policy = keyword
            send_header(self, keyword, f"{value}; report-uri {url}/enforce")
            send_header(self, REPORT_ONLY, f"default-src 'none'; report-uri {url}/control")
        else:
            send_header(self, keyword, value)

    def noting_end(self: Any) -> None:
        self._smoke_policy = "none"
        html = server.is_html(self._content_type)
        end_headers(self)
        if html:
            names.add(self._smoke_policy)

    def serving_get(self: Any) -> None:
        path = self.path.split("?", 1)[0]
        if path not in SCRIPTS:
            do_get(self)
            return
        body = SCRIPTS[path]
        if path == PROBE:
            shipped = sorted((ROOT / "dist" / "assets").glob("browserAi.worker-*.js"))
            body = body % (WORKER, json.dumps(f"/assets/{shipped[0].name}" if shipped else ""))
        self.send_response(200)
        self._under_policy = server.MODEL_WORKER.search(path) is not None
        self.send_header("Content-Type", "text/javascript; charset=utf-8")
        self.send_header("Content-Length", str(len(body.encode())))
        self.end_headers()
        self.wfile.write(body.encode())

    handler.send_header = reporting_header
    handler.end_headers = noting_end
    handler.do_GET = serving_get


def probe(page: Any, step: str, result: dict[str, Any], url: str) -> None:
    """WebAssembly in the page and in a worker; last, what the policy refuses in every start: a
    script written into the page, or `eval` where refused WebAssembly has already reported."""

    def refused() -> list[dict[str, str]]:
        time.sleep(REPORT_SECONDS)
        with urllib.request.urlopen(url, timeout=10) as answer:  # the harness's own server
            return [one for one in json.load(answer) if one["policy"] != "control"]

    def run(script: str) -> None:
        page.evaluate(
            "(function () { var script = document.createElement('script');"
            f"script.src = {json.dumps(script)}; document.head.append(script); return true; }})()"
        )

    result["refusedBefore"] = refused()
    run(PROBE)
    page.wait_for(
        "!!(window.__policy && window.__policy.page && window.__policy.worker"
        " && window.__policy.shipped)",
        30,
    )
    result["probe"] = page.evaluate("window.__policy || null")
    result["refusedBetween"] = refused()
    script, name = (INLINE, "inline") if step == "policy" else (EVAL, "eval")
    run(script)
    result[name] = page.wait_for(f"(window.__policy || {{}}).{name} || ''", 30)
    time.sleep(REPORT_SECONDS)
