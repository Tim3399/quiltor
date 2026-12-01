"""NEVER MERGE: T-459-2 evidence probe, throwaway branch only.

The first probe (run 46770076287) found that the PDF export's hidden window loads the book, signed
in, and never gets past paginating it. Paged.js paces itself with requestAnimationFrame, which a
page nobody sees does not get. Every case starts the real desktop `app.main()`; nothing in the
product is changed, this process wraps functions to watch or to vary them.

  visible_view    the book view in a window on the screen, not printed: is it the runner?
  hidden          POST /api/book.pdf as shipped
  private_false   the same with private_mode=False and a folder of its own
  offscreen       the second window is shown, but outside the screen
  raf_shim        hidden as shipped, but the page's requestAnimationFrame does not wait for frames
  system_browser  QUILTOR_PDF_RENDERER=system_browser: an installed Edge or Chrome, by Playwright
  edge_cli        the installed Edge alone: msedge --headless --print-to-pdf, no driver

In every case with a PDF the print is tried as shipped and, where that fails, once more on the
window's own thread; both answers are kept. Every one ends with saves for 95 s.
A failing PDF is a result. Only what could not be measured turns the run red.

    python probe/T-459-2/pdf_variants_probe.py run --out probe-out
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import traceback
from contextlib import contextmanager, suppress
from importlib import metadata
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = Path(os.environ.get("PROBE_ROOT", HERE.parents[1])).resolve()
FAKE = os.environ.get("PROBE_FAKE", "")
# How long after the PDF the sign-in is watched; a render session lives 90 s.
WATCH_SECONDS = float(os.environ.get("PROBE_WATCH_SECONDS", "95"))
WATCH_STEP = min(15.0, WATCH_SECONDS / 3)
# Hard limits: every process has one, every wait inside it as well.
CASES = {
    "visible_view": 300,
    "hidden": 460,
    "private_false": 460,
    "offscreen": 460,
    "raf_shim": 460,
    "system_browser": 460,
    "edge_cli": 460,
}
#: What the page itself says about being seen, at these seconds after the window was made.
LOOKS = (3, 6, 12, 30, 60)
LOOK_JS = (
    "(function () { if (!window.__frames) { window.__frames = { n: 0, since: Date.now() };"
    "var count = function () { window.__frames.n += 1; setTimeout(function () { window.requestAnimationFrame(count); }, 15); };"
    "window.requestAnimationFrame(count); }"
    "var root = document.querySelector('.print-document');"
    "return JSON.stringify({ visibility: document.visibilityState, frames: window.__frames.n,"
    "frameSeconds: (Date.now() - window.__frames.since) / 1000, fonts: document.fonts.status,"
    "size: [innerWidth, innerHeight], root: !!root,"
    "ready: root && root.getAttribute('data-book-ready'),"
    "error: root && root.getAttribute('data-book-error'),"
    "stage: document.querySelectorAll('.book-pagination-stage').length,"
    "pages: document.querySelectorAll('.pagedjs_page').length,"
    "shim: window.__rafShim || false }); })()"
)
#: Runs the page's frame callbacks without a frame. A message, not a timer: timers of a page
#: nobody sees are slowed down to one a second.
SHIM_JS = """(function () {
  var channel = new MessageChannel(), waiting = [], next = 1;
  channel.port1.onmessage = function () {
    var now = waiting; waiting = [];
    now.forEach(function (entry) { if (!entry.gone) entry.run(performance.now()); });
  };
  window.requestAnimationFrame = function (run) {
    waiting.push({ id: next, run: run, gone: false });
    channel.port2.postMessage(0);
    return next++;
  };
  window.cancelAnimationFrame = function (id) {
    waiting.forEach(function (entry) { if (entry.id === id) entry.gone = true; });
  };
  window.__rafShim = true;
})();
"""
LOAD_SECONDS = 90
ANSWER_SECONDS = 130
EVALUATE_SECONDS = 20
SECRET_PATTERN = re.compile(
    r"((?:code|token|renderToken|quiltor_session)=)[^&\s\"'<>;,)\\]+", re.IGNORECASE
)


# ------------------------------------------------------------------ the window process


class Journal:
    """What happened, as JSON lines in the scratch folder; redacted before it is published."""

    def __init__(self, folder: Path) -> None:
        self._events = (folder / "events.jsonl").open("a", encoding="utf-8")
        self._secrets = (folder / "secrets.txt").open("a", encoding="utf-8")
        self._lock = threading.Lock()
        self._started = time.monotonic()

    def add(self, kind: str, **fields) -> None:
        line = json.dumps(
            {"t": round(time.monotonic() - self._started, 2), "kind": kind, **fields}, default=str
        )
        with self._lock:
            self._events.write(line + "\n")
            self._events.flush()

    def secret(self, value: object) -> None:
        with self._lock:
            self._secrets.write(f"{value}\n")
            self._secrets.flush()


class Frozen(Exception):
    """The window's own thread did not answer."""


class Driver:
    def __init__(self, journal: Journal, case: str, result_file: Path) -> None:
        self.journal = journal
        self.case = case
        self.result_file = result_file
        self.result: dict = {"case": case, "controls": {}, "saves": [], "finished": False}
        self.application = None
        self.world = ""
        self.origin = ""
        self.contract = ""
        self.payload: dict = {}
        self.revision: int | None = None
        self._lock = threading.Lock()

    def keep(self) -> None:
        """Written after every step: a killed process must not take its findings along."""
        with self._lock:
            self.result_file.write_text(json.dumps(self.result, default=str), encoding="utf-8")

    def evaluate(self, window, script: str):
        box: dict = {}

        def run() -> None:
            try:
                box["value"] = window.evaluate_js(script)
            except Exception as error:  # noqa: BLE001 - reported to the caller
                box["error"] = error

        thread = threading.Thread(target=run, daemon=True)
        thread.start()
        thread.join(EVALUATE_SECONDS)
        if thread.is_alive():
            raise Frozen(f"evaluate_js did not return within {EVALUATE_SECONDS} s")
        if "error" in box:
            raise box["error"]
        value = box.get("value")
        if isinstance(value, str):
            with suppress(ValueError):
                return json.loads(value)
        return value

    def wait_for(self, window, script: str, seconds: float):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            try:
                value = self.evaluate(window, script)
            except Frozen:
                raise
            except Exception:  # noqa: BLE001 - the page is still loading; asked again
                value = None
            if value:
                return value
            time.sleep(0.4)
        return None

    def call(self, window, tag: str, method: str, url: str, body=None, seconds=30.0) -> dict:
        """One request made by the page itself, with the window's own cookies."""
        options: dict = {"method": method, "headers": {"X-Probe": tag}}
        if body is not None:
            options["headers"]["Content-Type"] = "application/json"
            options["body"] = json.dumps(body)
        name = json.dumps(tag)
        self.evaluate(
            window,
            "(function () { window.__probe = window.__probe || {}; var name = " + name + ";"
            "delete window.__probe[name]; var at = Date.now();"
            "fetch(" + json.dumps(url) + ", " + json.dumps(options) + ")"
            ".then(async function (r) { var b = new Uint8Array(await r.arrayBuffer());"
            "var type = r.headers.get('Content-Type') || '';"
            "var json = type.indexOf('json') >= 0;"
            "window.__probe[name] = { status: r.status, type: type, bytes: b.length,"
            "ms: Date.now() - at, requestId: r.headers.get('X-Request-ID'),"
            "head: json ? '' : String.fromCharCode.apply(null, b.slice(0, 5)),"
            "text: json ? new TextDecoder().decode(b) : null }; })"
            ".catch(function (e) { window.__probe[name] = { error: String(e),"
            "ms: Date.now() - at }; }); return true; })()",
        )
        answer = self.wait_for(
            window, f"JSON.stringify((window.__probe || {{}})[{name}] || null)", seconds
        )
        answer = dict(answer or {"error": f"no answer within {seconds:.0f} s"})
        text = answer.pop("text", None)
        if text:
            with suppress(ValueError):
                answer["json"] = json.loads(text)
        self.journal.add(
            "call",
            tag=tag,
            method=method,
            path=url.split("?")[0],
            **{key: value for key, value in answer.items() if key != "json"},
        )
        return answer

    def save(self, window, tag: str) -> dict:
        """A real save of the manuscript by the page, with the revision it last saw."""
        chapters = [
            {
                "id": "kap-1",
                "title": "Am Hafen",
                "body": "Der Morgen lag still. " * 400,
                "note": "",
            },
            {"id": "kap-2", "title": f"Stand {tag}", "body": "Der Tag kam. " * 400, "note": ""},
        ]
        body: dict = {
            "contract": self.contract,
            "version": 1,
            # Without the new world's structure: it names the chapter these two replace.
            "payload": {k: v for k, v in self.payload.items() if k != "structure"}
            | {"chapters": chapters},
        }
        if self.revision is not None:
            body["revision"] = self.revision
        answer = self.call(window, tag, "PUT", f"/api/manuscript?world={self.world}", body)
        saved = answer.get("json") or {}
        if answer.get("status") == 200:
            self.revision = saved.get("revision", self.revision)
        problem = saved.get("error")
        return {
            "status": answer.get("status"),
            "error": answer.get("error"),
            "code": problem.get("code") if isinstance(problem, dict) else None,
        }

    def window_state(self, window) -> dict:
        return self.evaluate(
            window,
            "JSON.stringify({ path: location.pathname, title: document.title,"
            "rootChildren: (document.getElementById('root') || {childElementCount: 0})"
            ".childElementCount, characters: document.body.innerText.length,"
            "notices: Array.from(document.querySelectorAll('[role=alert],[role=status],.app-notice'))"
            ".map(function (n) { return n.innerText.trim(); }).filter(Boolean).join(' / ')"
            ".slice(0, 400), dialogs: document.querySelectorAll('[role=dialog]').length,"
            "storageKeys: Object.keys(localStorage).sort(),"
            "storageEvents: window.__storage || null, locksSeen: window.__locks || null,"
            "saysSignedOut: document.body.innerText.indexOf('abgelaufen') >= 0,"
            "saysNotSaved: document.body.innerText.indexOf('Nicht gespeichert') >= 0 })",
        )

    # -- the steps

    def prepare(self, window) -> None:
        ready = self.wait_for(
            window,
            "!!(document.getElementById('root') && document.body.innerText.length > 20"
            " && location.search.indexOf('code=') < 0)",
            LOAD_SECONDS,
        )
        controls = self.result["controls"]
        controls["window_loaded"] = bool(ready)
        self.keep()
        if not ready:
            return
        self.result["userAgent"] = self.evaluate(window, "navigator.userAgent")
        self.origin = str(self.evaluate(window, "location.origin"))
        controls["whoami"] = self.call(window, "whoami", "GET", "/api/whoami").get("status")
        created = self.call(
            window, "create", "POST", "/api/worlds/create", {"title": "Probe T-459"}
        )
        controls["create"] = created.get("status")
        self.world = str(((created.get("json") or {}).get("world") or {}).get("id", ""))
        loaded = self.call(window, "load", "GET", f"/api/manuscript?world={self.world}")
        document = loaded.get("json") or {}
        controls["load"] = loaded.get("status")
        self.contract = document.get("contract")
        self.payload = document.get("payload") or {}
        self.revision = document.get("revision")
        before = self.save(window, "save-before")
        controls["save_before"] = before["status"]
        self.result["saveBefore"] = before
        # The page shows the world while the PDF is made, as it does for the author.
        self.evaluate(window, f"location.assign('/?world={self.world}'); true")
        time.sleep(3)
        self.wait_for(
            window, "!!(document.body && document.body.innerText.length > 60)", LOAD_SECONDS
        )
        # The hidden window loads the whole app in the same profile: what reaches this page of it
        # (storage events, Web Locks held by another page)? T-458 review, note on case E.
        self.evaluate(
            window,
            "(function () { window.__storage = []; window.__locks = {};"
            "addEventListener('storage', function (e) { if (window.__storage.length < 50)"
            "window.__storage.push({ key: e.key, gone: e.newValue === null }); });"
            "if (navigator.locks) setInterval(function () { navigator.locks.query()"
            ".then(function (q) { (q.held || []).concat(q.pending || []).forEach(function (l) {"
            "window.__locks[l.name] = (window.__locks[l.name] || 0) + 1; }); }); }, 500);"
            "return true; })()",
        )
        # Not a PDF, made by the page: if this failed, so would anything else.
        controls["export_preview"] = self.call(
            window,
            "export-preview",
            "POST",
            f"/api/manuscript-export/preview?world={self.world}",
            {"preset": "normseite"},
        ).get("status")
        self.result["windowBefore"] = self.window_state(window)
        self.keep()

    def watch_saves(self, window) -> None:
        since = time.monotonic()
        number = 0
        while True:
            elapsed = time.monotonic() - since
            answer = self.save(window, f"save-after-{number}")
            self.result["saves"].append({"after": round(elapsed, 1), **answer})
            self.keep()
            if elapsed >= WATCH_SECONDS:
                break
            number += 1
            time.sleep(min(WATCH_STEP, max(0.5, WATCH_SECONDS - elapsed)))
        self.result["whoamiAfter"] = self.call(window, "whoami-after", "GET", "/api/whoami").get(
            "status"
        )
        self.keep()

    def save_once(self, window) -> None:
        self.result["saves"].append({"after": 0, **self.save(window, "save-after-0")})

    def book_pdf(self, window) -> None:
        answer = self.call(
            window,
            "book-pdf",
            "POST",
            "/api/book.pdf",
            {"worldId": self.world},
            seconds=ANSWER_SECONDS,
        )
        detail = answer.pop("json", None)
        self.result["pdfAnswer"] = {**answer, "body": detail}
        self.keep()

    def visible_view(self) -> None:
        from quiltor.infrastructure.pdf import webview2
        from quiltor.infrastructure.pdf.book_document import PAPER_GEOMETRY_JS

        assert self.application is not None  # noqa: S101 - throwaway probe
        token = self.application.issue_render_token(self.application.identity.master_sub)
        url = f"{self.origin}/?world={self.world}&renderToken={token}&bookRender=1"
        try:
            with webview2.printable_window(url, 60) as hidden:
                self.result["hiddenGeometry"] = str(hidden.evaluate_js(PAPER_GEOMETRY_JS))
                time.sleep(6)  # the looks at 3 and 6 s
        except Exception as error:  # noqa: BLE001 - a result
            self.result["hiddenError"] = repr(error)
        self.keep()

    def drive(self, window) -> None:
        try:
            self.prepare(window)
            ready = self.result["controls"].get("export_preview") == 200
            if ready and self.case == "visible_view":
                self.visible_view()
                self.save_once(window)
            elif ready:
                self.book_pdf(window)
                self.watch_saves(window)
            self.result["windowAfter"] = self.window_state(window)
            self.result["finished"] = True
        except Frozen as error:
            self.result["frozen"] = str(error)
            self.journal.add("frozen", message=str(error))
        except Exception as error:  # noqa: BLE001 - a probe failure, shown as such
            self.result["probeError"] = repr(error)
            self.journal.add("probe-error", traceback=traceback.format_exc())
        finally:
            self.keep()
            # A window that cannot be closed must not hold the run up.
            watchdog = threading.Timer(25, lambda: os._exit(0))
            watchdog.daemon = True
            watchdog.start()
            with suppress(Exception):
                window.destroy()


def watch_identity(journal: Journal) -> None:
    """Which kind of cookie each request carried and which one was set; never its value."""
    from quiltor.modules.identity import service

    resolve = service.LocalIdentity.resolve
    queue = service.queue_session_cookie
    issue_code = service.LocalIdentity.issue_open_code
    issue_render = service.Identity.issue_render_token

    def kind_of(identity, cookie) -> str:
        if not cookie:
            return "none"
        if identity.is_render_session(cookie):
            return "render"
        if service._digest(cookie) in identity._owner_cookies:
            return "owner"
        return "unknown"

    def watched_resolve(self, handler):
        path = handler.path.split("?")[0]
        cookie = kind_of(self, handler.get_cookie(service.SESSION_COOKIE))
        session = resolve(self, handler)
        if path == "/" or path.startswith("/api/"):
            journal.add(
                "request",
                method=handler.command,
                path=path,
                cookie=cookie,
                signedIn=session is not None,
                probe=handler.headers.get("X-Probe"),
                renderToken="renderToken=" in handler.path,
            )
        return session

    def watched_queue(handler, session_id, *, max_age):
        journal.secret(session_id)
        journal.add("set-cookie", path=handler.path.split("?")[0], maxAge=max_age)
        queue(handler, session_id, max_age=max_age)

    def watched_code(self):
        code = issue_code(self)
        journal.secret(code)
        return code

    def watched_render(self, subject):
        token = issue_render(self, subject)
        journal.secret(token)
        return token

    service.LocalIdentity.resolve = watched_resolve
    service.queue_session_cookie = watched_queue
    service.LocalIdentity.issue_open_code = watched_code
    service.Identity.issue_render_token = watched_render


def print_on_the_window_thread(window, target, timeout, paper_mm) -> None:
    """Diagnosis only: webview2._print with every WebView2 call on the form's own thread."""
    from quiltor.infrastructure.pdf import webview2

    form = window.native

    def start():
        core = form.webview.CoreWebView2
        settings = core.Environment.CreatePrintSettings()
        settings.PageWidth = paper_mm[0] / webview2.MM_PER_INCH
        settings.PageHeight = paper_mm[1] / webview2.MM_PER_INCH
        settings.MarginTop = settings.MarginBottom = 0.0
        settings.MarginLeft = settings.MarginRight = 0.0
        settings.ShouldPrintBackgrounds = True
        settings.ShouldPrintHeaderAndFooter = False
        return core.PrintToPdfAsync(str(target), settings)

    if FAKE:
        task = form.Invoke(start)
    else:
        from System import Func, Object  # pyright: ignore[reportMissingImports]

        # Kept in Python as well: Invoke hands the task back as a plain System.Object, whose
        # IsCompleted pythonnet would not find.
        box: dict = {}

        def keep_task():
            box["task"] = start()

        form.Invoke(Func[Object](keep_task))
        task = box["task"]
    deadline = time.monotonic() + timeout
    while not task.IsCompleted:
        if time.monotonic() > deadline:
            raise RuntimeError(f"PrintToPdfAsync did not respond within {timeout}s.")
        time.sleep(0.05)
    if task.IsFaulted:
        raise RuntimeError(f"PrintToPdfAsync failed: {task.Exception}")
    if task.Result is False:
        raise RuntimeError("WebView2 did not produce a PDF.")


def watch_pdf(journal: Journal, driver: Driver, folder: Path) -> None:
    from quiltor.infrastructure import pdf
    from quiltor.infrastructure.pdf import hidden_window, webview2

    render = webview2.render
    opened = webview2.printable_window
    printed = webview2._print
    state_of = hidden_window.render_state
    last: dict = {}

    def stage(name: str, **fields) -> None:
        driver.result["stage"] = name
        journal.add("stage", name=name, thread=threading.current_thread().name, **fields)
        driver.keep()

    def watched_state(value):
        state = state_of(value)
        if state != last.get("state"):
            last["state"] = state
            driver.result.setdefault("renderStates", []).append(state)
            stage("hidden window answered", state=state, raw=type(value).__name__)
        return state

    @contextmanager
    def watched_window(url, timeout):
        stage("opening the hidden window")
        with opened(url, timeout) as window:
            stage("book view ready")
            with suppress(Exception):
                # Does the render show a dialog, such as the offer of a draft?
                driver.result["hiddenDialogs"] = window.evaluate_js(
                    "document.querySelectorAll('[role=dialog]').length"
                )
            yield window
        stage("hidden window closed")

    def watched_print(window, target, timeout, paper_mm):
        stage("printing", paper=list(paper_mm))
        try:
            printed(window, target, timeout, paper_mm)
            driver.result["printAsShipped"] = "ok"
        except Exception as error:  # noqa: BLE001 - both ways are measured
            driver.result["printAsShipped"] = f"{type(error).__name__}: {error}"
            driver.result["printTraceback"] = traceback.format_exc()
            driver.keep()
            print_on_the_window_thread(window, target, timeout, paper_mm)
            driver.result["printOnWindowThread"] = "ok"
        stage("printed")

    def watched_render(url, timeout=90, way=render):
        started = time.monotonic()
        try:
            data = way(url, timeout)
        except BaseException as error:
            driver.result["pdfError"] = {
                "type": type(error).__name__,
                "module": type(error).__module__,
                "message": str(error),
                "stage": driver.result.get("stage"),
                "seconds": round(time.monotonic() - started, 1),
                "traceback": traceback.format_exc(),
            }
            journal.add("pdf-error", **driver.result["pdfError"])
            driver.keep()
            raise
        (folder / "book.pdf").write_bytes(data)
        driver.result["pdfFile"] = describe_pdf(data) | {
            "seconds": round(time.monotonic() - started, 1)
        }
        stage("rendered")
        return data

    hidden_window.render_state = watched_state
    webview2.printable_window = watched_window
    webview2._print = watched_print
    pdf._BY_NAME["webview2"] = watched_render
    browser = pdf._BY_NAME["system_browser"]
    if driver.case == "edge_cli":
        browser = lambda url, timeout: edge_prints(url, timeout, folder)  # noqa: E731
    pdf._BY_NAME["system_browser"] = lambda url, timeout=80: watched_render(url, timeout, browser)


def describe_pdf(data: bytes) -> dict:
    boxes = {box.decode("latin-1") for box in re.findall(rb"/MediaBox\s*\[[^\]]*\]", data)}
    return {
        "magic": data[:5].decode("latin-1"),
        "bytes": len(data),
        "endsWithEof": b"%%EOF" in data[-64:],
        "pages": len(re.findall(rb"/Type\s*/Page(?![a-zA-Z])", data)),
        "counts": sorted({int(count) for count in re.findall(rb"/Count\s+(\d+)", data)}),
        "mediaBoxes": sorted(boxes)[:4],
    }


def watch_windows(journal: Journal, driver: Driver, webview) -> None:
    create, start = webview.create_window, webview.start

    def watched_create(title, url=None, *args, **kwargs):
        hidden = bool(kwargs.get("hidden"))
        if hidden and driver.case == "visible_view":
            kwargs |= {"hidden": False, "x": 40, "y": 40}
        if hidden and driver.case == "offscreen":
            # Shown, so the page counts as seen; where no screen is; without taking the focus.
            kwargs |= {"hidden": False, "x": -20000, "y": -20000, "focus": False}
        journal.add(
            "window",
            title=title,
            second=hidden,
            options={k: str(v) for k, v in kwargs.items() if k in ("hidden", "x", "y", "focus")},
        )
        window = create(title, url, *args, **kwargs)
        if hidden:

            def look() -> None:
                made = time.monotonic()
                for at in LOOKS:
                    time.sleep(max(0.0, made + at - time.monotonic()))
                    try:
                        seen = window.evaluate_js(LOOK_JS)
                        seen = json.loads(seen) if isinstance(seen, str) else seen
                    except Exception as error:  # noqa: BLE001 - the window is gone
                        journal.add("look-ended", error=repr(error))
                        return
                    driver.result.setdefault("looks", []).append({"after": at, "page": seen})
                    journal.add("look", after=at, page=seen)

            threading.Thread(target=look, daemon=True).start()

            def loaded(*_args) -> None:
                driver.result["hiddenLoaded"] = driver.result.get("hiddenLoaded", 0) + 1
                journal.add("hidden-loaded")

            with suppress(Exception):
                window.events.loaded += loaded
        return window

    def watched_start(*args, **kwargs):
        # What the product passes is passed on; only the function that drives the page is added.
        if driver.case == "private_false":
            kwargs |= {"private_mode": False, "storage_path": os.environ["PROBE_STORAGE"]}
        driver.result["startArguments"] = {key: str(value) for key, value in kwargs.items()}
        return start(driver.drive, (webview.windows[0],), *args, **kwargs)

    webview.create_window = watched_create
    webview.start = watched_start


def edge_prints(url: str, timeout: int, folder: Path) -> bytes:
    """The installed Edge by itself. Virtual time, because it cannot be told to wait for the book.

    The render token stands on its command line, which a real renderer would have to avoid.
    """
    edges = [
        Path(os.environ.get(name, "")) / "Microsoft" / "Edge" / "Application" / "msedge.exe"
        for name in ("ProgramFiles(x86)", "ProgramFiles")
    ]
    edge = next((path for path in edges if path.is_file()), None)
    if edge is None:
        raise RuntimeError("No installed Edge was found.")
    target = folder / "edge.pdf"
    command = [str(edge), "--headless=new", "--disable-gpu", "--no-first-run"]
    command += [f"--user-data-dir={folder / 'edge'}", "--no-pdf-header-footer"]
    command += ["--virtual-time-budget=30000", f"--print-to-pdf={target}", url]
    done = subprocess.run(command, capture_output=True, timeout=timeout, check=False)
    if not target.exists():
        raise RuntimeError(f"Edge ended with {done.returncode} and wrote no file.")
    return target.read_bytes()


def serve_the_shim(server) -> None:
    """The book view's page with one script more, before the app's own; allowed by the policy."""
    serve = server.Handler.serve_client

    def answer(handler, kind: str, body: bytes) -> None:
        handler.send_response(200)
        handler.send_header("Content-Type", kind)
        handler.send_header("Content-Length", str(len(body)))
        handler.send_header("Cache-Control", "no-store")
        handler.end_headers()
        handler.wfile.write(body)

    def watched_serve(handler) -> None:
        path, _, query = handler.path.partition("?")
        if path == "/probe-shim.js":
            return answer(handler, "text/javascript; charset=utf-8", SHIM_JS.encode())
        if path == "/" and "bookRender=1" in query:
            page = (ROOT / "dist" / "index.html").read_text(encoding="utf-8")
            page = page.replace("<head>", '<head><script src="/probe-shim.js"></script>', 1)
            return answer(handler, "text/html; charset=utf-8", page.encode())
        return serve(handler)

    server.Handler.serve_client = watched_serve


def child(case: str, folder: Path) -> int:
    home = folder / "home"
    # The same values app.main() sets: they must stand before the server module is imported.
    os.environ["QUILTOR_HOME"] = str(home)
    os.environ["QUILTOR_DATA_DIR"] = str(home / "data")
    os.environ["QUILTOR_RUNTIME_HOST"] = "desktop"
    os.environ["QUILTOR_LOG_FILE"] = str(folder / "server.log")
    os.environ.pop("QUILTOR_PDF_RENDERER", None)
    if case in ("system_browser", "edge_cli"):
        os.environ["QUILTOR_PDF_RENDERER"] = "system_browser"
    os.environ["PROBE_STORAGE"] = str(folder / "storage")
    sys.path.insert(0, str(ROOT / "src"))
    journal = Journal(folder)
    driver = Driver(journal, case, folder / "result.json")
    if FAKE:
        sys.path.insert(0, str(HERE))
        import fake_webview

        sys.modules["webview"] = fake_webview
    try:
        import webview  # pyright: ignore[reportMissingImports]

        from quiltor.hosts.desktop import app
        from quiltor.hosts.web import server

        driver.result["source"] = Path(app.__file__).resolve().relative_to(ROOT).as_posix()
        watch_identity(journal)
        watch_pdf(journal, driver, folder)
        watch_windows(journal, driver, webview)
        if case == "raf_shim":
            serve_the_shim(server)
        build = server.build_web_application

        def watched_build(*args, **kwargs):
            driver.application = build(*args, **kwargs)
            journal.secret(getattr(driver.application.identity, "token", ""))
            return driver.application

        server.build_web_application = watched_build
        app.main()
        guilib = getattr(webview, "guilib", None)
        driver.result["backend"] = getattr(guilib, "renderer", None) or getattr(
            guilib, "__name__", None
        )
    except BaseException as error:  # noqa: BLE001 - shown as a probe failure
        driver.result["probeError"] = repr(error)
        traceback.print_exc()
    driver.keep()
    sys.stdout.flush()
    sys.stderr.flush()
    os._exit(0)


# ---------------------------------------------------------------------- the harness


def kill_tree(process: subprocess.Popen) -> None:
    if sys.platform == "win32":
        subprocess.run(
            ["taskkill", "/F", "/T", "/PID", str(process.pid)], capture_output=True, check=False
        )
    process.kill()


def port_is_free(port: int) -> bool:
    with socket.socket() as probe:
        try:
            probe.bind(("127.0.0.1", port))
        except OSError:
            return False
        return True


def run_case(case: str, scratch: Path) -> tuple[dict, Path]:
    folder = scratch / case
    folder.mkdir()
    started = time.monotonic()
    command = [sys.executable, str(Path(__file__).resolve()), "child"]
    command += ["--case", case, "--folder", str(folder)]
    timed_out = False
    with (folder / "process.log").open("w", encoding="utf-8") as log:
        process = subprocess.Popen(
            command, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT
        )
        try:
            process.wait(timeout=CASES[case])
        except subprocess.TimeoutExpired:
            timed_out = True
            kill_tree(process)
            process.wait(timeout=20)
    result: dict = {"case": case}
    with suppress(OSError, ValueError):
        result = json.loads((folder / "result.json").read_text(encoding="utf-8"))
    result["timedOut"] = timed_out
    result["seconds"] = round(time.monotonic() - started, 1)
    return result, folder


def controls_failed(result: dict) -> str | None:
    controls = result.get("controls") or {}
    if not controls.get("window_loaded"):
        return "the window never loaded the app"
    for name in ("whoami", "create", "load", "save_before", "export_preview"):
        if controls.get(name) != 200:
            return f"control {name} answered {controls.get(name)!r} before any PDF"
    return None


def describe_saves(result: dict) -> str:
    saves = [
        f"{save['after']}s:{save.get('status') or save.get('error')}"
        for save in result.get("saves") or []
    ]
    return ", ".join(saves) or "none"


def verdict(result: dict) -> tuple[str | None, str]:
    """(why nothing was measured, the finding)."""
    case = result["case"]
    reason = result.get("probeError") or controls_failed(result)
    if reason:
        return reason, ""
    saves = describe_saves(result)
    states = result.get("renderStates") or []
    # The server handing out the page is not enough: the window itself must have said so.
    looks = result.get("looks") or []
    if (
        case not in ("system_browser", "edge_cli")
        and not result.get("hiddenLoaded")
        and "ready" not in states
        and not looks
    ):
        return f"the second window never loaded (served: {result.get('servedHidden')})", ""
    seen = "; ".join(
        f"{look['after']}s {p.get('visibility')} frames {p.get('frames')}/{p.get('frameSeconds')}s "
        f"fonts {p.get('fonts')} stage {p.get('stage')} pages {p.get('pages')}"
        for look in looks[:3]
        if isinstance(p := look.get("page"), dict)
    )
    if case == "visible_view":
        outcome = "ready" if "ready" in states else f"not ready: {result.get('hiddenError')}"
        return None, f"book view {outcome}, {result.get('hiddenGeometry')}; {seen}; saves {saves}"
    answer = result.get("pdfAnswer") or {}
    frozen = result.get("frozen")
    if not answer and not frozen and not result.get("timedOut"):
        return "no answer to POST /api/book.pdf was recorded", ""
    file, error = result.get("pdfFile"), result.get("pdfError")
    if file and file["magic"] == "%PDF-" and answer.get("status") == 200:
        outcome = (
            f"{'PDF OK' if file['pages'] > 2 else 'PDF EMPTY, the book has more pages'}: {file['bytes']} bytes, {file['pages']} pages, {file['seconds']} s; print as "
            f"shipped: {result.get('printAsShipped')}; on the window's thread: "
            f"{result.get('printOnWindowThread')}"
        )
    elif error:
        outcome = (
            f"PDF FAILED in stage '{error['stage']}': {error['type']}: {error['message']}; "
            f"window got {answer.get('status') or answer.get('error')}"
        )
    else:
        outcome = f"PDF NOT DELIVERED in stage '{result.get('stage')}': {answer or 'no answer'}"
    if frozen:
        outcome += f"; WINDOW FROZEN ({frozen})"
    if result.get("timedOut"):
        outcome += "; process had to be killed"
    if seen:
        outcome += f" [{seen}]"
    if not result.get("whoamiAfter") and not frozen and not result.get("timedOut"):
        return f"the sign-in was not watched to the end; so far: {outcome}; saves {saves}", ""
    return None, f"{outcome}; saves {saves}; whoami {result.get('whoamiAfter')}"


def version_of(name: str) -> str:
    try:
        return metadata.version(name)
    except metadata.PackageNotFoundError:
        return "not installed"


def webview2_runtime() -> str:
    if sys.platform != "win32":
        return "not Windows"
    import winreg

    client = r"Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
    for hive, path in (
        (winreg.HKEY_LOCAL_MACHINE, "SOFTWARE\\WOW6432Node\\" + client),
        (winreg.HKEY_LOCAL_MACHINE, "SOFTWARE\\" + client),
        (winreg.HKEY_CURRENT_USER, "Software\\" + client),
    ):
        with suppress(OSError), winreg.OpenKey(hive, path) as key:
            return str(winreg.QueryValueEx(key, "pv")[0])
    return "key not found"


def redact(text: str, secrets: list[str]) -> str:
    for secret in secrets:
        text = text.replace(secret, "<redacted>")
    return SECRET_PATTERN.sub(r"\1<redacted>", text)


def publish(folder: Path, out: Path, case: str, result: dict) -> dict:
    """Copies the evidence, redacted. The secrets file and the home folder stay behind."""
    secrets: list[str] = []
    with suppress(OSError):
        lines = (folder / "secrets.txt").read_text(encoding="utf-8").split()
        secrets = sorted({line for line in lines if len(line) >= 16}, key=len, reverse=True)
    target = out / case
    target.mkdir(parents=True)
    for name in ("events.jsonl", "server.log", "process.log"):
        source = folder / name
        if source.exists():
            text = source.read_text(encoding="utf-8", errors="replace")
            (target / name).write_text(redact(text, secrets), encoding="utf-8")
    if (folder / "book.pdf").exists():
        shutil.copyfile(folder / "book.pdf", target / "book.pdf")
    cleaned = json.loads(redact(json.dumps(result, default=str), secrets))
    (target / "result.json").write_text(json.dumps(cleaned, indent=2), encoding="utf-8")
    leaks = [
        path.name
        for path in target.iterdir()
        if any(secret.encode() in path.read_bytes() for secret in secrets)
    ]
    if leaks:
        shutil.rmtree(target)
        raise SystemExit(f"A secret survived the redaction of {case}: {leaks}; nothing published.")
    cleaned["secretsRedacted"] = len(secrets)
    return cleaned


def with_server_view(result: dict, folder: Path) -> dict:
    """What the server saw: the book view's first request and the cookies of every save."""
    events = []
    with suppress(OSError):
        for line in (folder / "events.jsonl").read_text(encoding="utf-8").splitlines():
            with suppress(ValueError):
                events.append(json.loads(line))
    requests = [event for event in events if event.get("kind") == "request"]
    result["servedHidden"] = any(r.get("renderToken") and r.get("signedIn") for r in requests)
    result["hiddenCookie"] = [r["cookie"] for r in requests if r.get("renderToken")]
    result["cookies"] = [
        {"probe": r["probe"], "cookie": r["cookie"], "signedIn": r["signedIn"]}
        for r in requests
        if r.get("probe")
    ]
    result["setCookies"] = [
        {"t": event["t"], "path": event["path"], "maxAge": event["maxAge"]}
        for event in events
        if event.get("kind") == "set-cookie"
    ]
    return result


ROW_FIELDS = (
    "seconds",
    "userAgent",
    "backend",
    "stage",
    "renderStates",
    "hiddenLoaded",
    "hiddenCookie",
    "hiddenDialogs",
    "looks",
    "printAsShipped",
    "printOnWindowThread",
    "printTraceback",
    "pdfFile",
    "pdfError",
    "pdfAnswer",
    "saves",
    "cookies",
    "setCookies",
    "windowBefore",
    "windowAfter",
    "startArguments",
    "source",
    "finished",
    "secretsRedacted",
)


def harness(out: Path, wanted: list[str]) -> int:
    if not port_is_free(8843):
        print("Port 8843 is taken; the run would not be the usual one.", file=sys.stderr)
        return 2
    out.mkdir(parents=True, exist_ok=True)
    environment = {
        "pywebview": "fake" if FAKE else version_of("pywebview"),
        "pythonnet": version_of("pythonnet"),
        "playwright": version_of("playwright"),
        "webview2": webview2_runtime(),
        "python": sys.version.split()[0],
        "platform": platform.platform(),
        "fake": FAKE or None,
    }
    scratch = Path(tempfile.mkdtemp(prefix="probe-T459-2-"))
    rows: list[dict] = []
    try:
        for case in wanted:
            result, folder = run_case(case, scratch)
            result = publish(folder, out, case, with_server_view(result, folder))
            not_measured, finding = verdict(result)
            rows.append(
                {"case": case, "notMeasured": not_measured, "finding": finding}
                | {name: result.get(name) for name in ROW_FIELDS}
                | environment
            )
            shown = f"NOT MEASURED: {not_measured}" if not_measured else finding
            print(f"{case}: {shown}", flush=True)
            time.sleep(3)  # let the web view's own processes go
    finally:
        shutil.rmtree(scratch, ignore_errors=True)
        (out / "results.jsonl").write_text(
            "".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8"
        )
        summary(out, rows, environment)
    return 1 if any(row["notMeasured"] for row in rows) or len(rows) < len(wanted) else 0


def cell(value: object) -> str:
    return str(value).replace("|", "\\|").replace("\r", "").replace("\n", " ")[:1100]


def summary(out: Path, rows: list[dict], environment: dict) -> None:
    lines = [
        "### T-459-2: why the book PDF stops, and what would not",
        ", ".join(f"{name} {value}" for name, value in environment.items() if value),
        "",
        "| case | result | stage | seconds | window after |",
        "|---|---|---|---|---|",
    ]
    for row in rows:
        result = f"NOT MEASURED: {row['notMeasured']}" if row["notMeasured"] else row["finding"]
        cells = (row["case"], result, row["stage"], row["seconds"], row["windowAfter"])
        lines.append("| " + " | ".join(cell(value) for value in cells) + " |")
    (out / "results.md").write_text("\n".join(lines) + "\n", encoding="utf-8")


#: What the step log shows of a case: the result in short, then the beginning of each file.
SHOWN_FILES = ("process.log", "server.log")
SHOWN_LINES = 40
SHOWN_RESULT = (
    "stage",
    "renderStates",
    "hiddenLoaded",
    "hiddenError",
    "hiddenGeometry",
    "looks",
    "printAsShipped",
    "printOnWindowThread",
    "printTraceback",
    "pdfFile",
    "pdfAnswer",
    "pdfError",
    "hiddenCookie",
    "setCookies",
    "frozen",
    "probeError",
    "controls",
    "saves",
    "windowAfter",
)


def show(out: Path) -> int:
    """The published evidence once more, for the step log. Reads nothing but `out`.

    publish() has looked for every known secret in these files; they are looked through again
    here for anything that has the shape of one, all of them before the first line is printed.
    """
    parts: list[tuple[str, str]] = []
    with suppress(OSError):
        parts.append(("results.md", (out / "results.md").read_text(encoding="utf-8")))
    for case in CASES:
        with suppress(OSError, ValueError):
            result = json.loads((out / case / "result.json").read_text(encoding="utf-8"))
            short = {name: result[name] for name in SHOWN_RESULT if result.get(name) is not None}
            parts.append((f"{case}/result.json (short)", json.dumps(short, indent=1)))
        for name in SHOWN_FILES:
            with suppress(OSError):
                lines = (out / case / name).read_text(encoding="utf-8").splitlines()
                # An error stands where it happened, not at the beginning.
                errors = [line for line in lines if '"level": "error"' in line]
                shown = lines[:SHOWN_LINES] + errors[:SHOWN_LINES]
                parts.append((f"{case}/{name}", "\n".join(line[:2000] for line in shown)))
    suspicious = [title for title, text in parts if SECRET_PATTERN.search(text)]
    if suspicious:
        print(f"Something that looks like a secret is in {suspicious}; nothing is shown.")
        return 1
    for title, text in parts or [("nothing", "The probe published no evidence.")]:
        print(f"===== {title}\n{text}\n", flush=True)
    return 0


def main() -> int:
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest="command", required=True)
    run = commands.add_parser("run")
    run.add_argument("--out", required=True)
    run.add_argument("--case", action="append", choices=list(CASES))
    shown = commands.add_parser("show")
    shown.add_argument("--out", required=True)
    one = commands.add_parser("child")
    one.add_argument("--case", required=True)
    one.add_argument("--folder", required=True)
    arguments = parser.parse_args()
    if arguments.command == "child":
        return child(arguments.case, Path(arguments.folder))
    if arguments.command == "show":
        return show(Path(arguments.out).resolve())
    return harness(Path(arguments.out).resolve(), arguments.case or list(CASES))


if __name__ == "__main__":
    sys.exit(main())
