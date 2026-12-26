"""The desktop app in a real window: what it keeps, and that a PDF leaves it signed in (T-458).

Starts the real `quiltor.hosts.desktop.app.main()` of this checkout, one process per start, in the
system's own web view. Nothing in the product knows about it: this process wraps `webview.start`
to get a thread that drives the page, and nothing else.

  A  what the page stored is there after closing and starting again, and the old process's cookie
     does not stand in the way of signing in
  C  on another port (8843 is taken) the window does not see it, and it is still there afterwards;
     the page on 8843 is told its store is kept, the page on the other port that it is not
     (T-476: on every platform, macOS included, where the store outlives the window but the port
     does not)
  E  a book of two chapters comes out as a PDF of several pages (Windows and Linux; reported
     only on macOS until a runner has printed), and 95 s later -- longer than a render session lives --
     the page still saves

  F  after the window lost its session (the cookie is gone and the process no longer knows it),
     the page asks the native bridge for a fresh open code, spends it on its own origin, and the
     next save goes through (T-460). With `open_code=None`, a wrong attribute name, the process
     token instead of a code, or a bridge that gives no code, this step is red. Then the window
     shows a page of another loopback origin and asks again from there: no code. With a check of
     the window's address that lets any address through, or an address that does not follow the
     navigation, this step is red as well.

A window that never loads is a failure too: nothing was measured.

    python tests/desktop/window_smoke.py [--watch-seconds 95]

Needs pywebview (the release's requirements.lock), a session that can show windows and a free
port 8843. Not a unittest module: the backend suite must run without any of these.
"""

from __future__ import annotations

import argparse
import base64
import http.server
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import zlib
from contextlib import suppress
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))
from quiltor.infrastructure.platform import system  # noqa: E402 -- the checkout's own sources

WINDOWS = system.os_name() == "windows"
LINUX = system.os_name() == "linux"
USUAL_PORT = 8843
KEY = "quiltor-window-smoke"
VALUE = "kept"
LOAD_SECONDS = 90
START_SECONDS = 180
PDF_SECONDS = 130
#: The store is written behind; a window closed at once could lose what any browser would lose.
SETTLE_SECONDS = 3


class NotMeasured(Exception):
    """The window, not the product, was in the way."""


# ------------------------------------------------------------------ the window process


def pdf_pages(data: bytes) -> int:
    """How many page objects a PDF has, in the open or in a compressed stream."""
    parts = [data]
    for stream in re.finditer(rb"stream\r?\n(.*?)endstream", data, re.DOTALL):
        with suppress(zlib.error):
            parts.append(zlib.decompressobj().decompress(stream[1]))
    return sum(len(re.findall(rb"/Type\s*/Page(?![a-zA-Z])", part)) for part in parts)


class Page:
    """The page in the window: scripts and requests of its own, with its own cookies."""

    def __init__(self, window: Any) -> None:
        self.window = window
        self.calls = 0

    def evaluate(self, script: str) -> Any:
        value = self.window.evaluate_js(script)
        if isinstance(value, str):
            with suppress(ValueError):
                return json.loads(value)
        return value

    def wait_for(self, script: str, seconds: float) -> Any:
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            value = None
            # The page is still loading; asked again.
            with suppress(Exception):
                value = self.evaluate(script)
            if value:
                return value
            time.sleep(0.4)
        return None

    def call(self, method: str, url: str, body: object = None, seconds: float = 30) -> dict:
        self.calls += 1
        name = json.dumps(f"call-{self.calls}")
        options: dict[str, Any] = {"method": method}
        if body is not None:
            options["headers"] = {"Content-Type": "application/json"}
            options["body"] = json.dumps(body)
        self.evaluate(
            "(function () { window.__smoke = window.__smoke || {};"
            f"fetch({json.dumps(url)}, {json.dumps(options)}).then(async function (r) {{"
            "var type = r.headers.get('Content-Type') || '';"
            "var json = type.indexOf('json') >= 0;"
            "var body = await r.arrayBuffer();"
            # A PDF is handed over whole: its pages may stand in compressed objects.
            "var pdf = type.indexOf('pdf') >= 0"
            " ? new TextDecoder('latin1').decode(body) : '';"
            f"window.__smoke[{name}] = {{ status: r.status, bytes: body.byteLength,"
            "head: pdf.slice(0, 5),"
            "file: pdf ? btoa(Array.from(new Uint8Array(body),"
            " function (b) { return String.fromCharCode(b); }).join('')) : null,"
            "text: json ? new TextDecoder().decode(body) : null };"
            "}).catch(function (e) {"
            f"window.__smoke[{name}] = {{ error: String(e) }}; }}); return true; }})()"
        )
        answer = self.wait_for(
            f"JSON.stringify((window.__smoke || {{}})[{name}] || null)", seconds
        ) or {"error": f"no answer within {seconds:.0f} s"}
        text = answer.pop("text", None)
        file = answer.pop("file", None)
        pages = pdf_pages(base64.b64decode(file)) if file else 0
        return {**answer, "pages": pages, "json": json.loads(text) if text else None}

    def status(self, method: str, url: str, body: object = None) -> object:
        answer = self.call(method, url, body)
        return answer.get("status") or answer.get("error")

    def bridge(self, operation: str, payload: dict, seconds: float = 30) -> dict:
        """One request of the native bridge's v1 envelope, the way the client sends it."""
        self.calls += 1
        name = json.dumps(f"bridge-{self.calls}")
        request = {
            "version": 1,
            "id": f"smoke-{self.calls}",
            "operation": operation,
            "payload": payload,
        }
        self.evaluate(
            "(function () { window.__smoke = window.__smoke || {};"
            f"window.pywebview.api.invoke({json.dumps(request)}).then(function (r) {{"
            f"window.__smoke[{name}] = r; }}).catch(function (e) {{"
            f"window.__smoke[{name}] = {{ error: String(e) }}; }}); return true; }})()"
        )
        return self.wait_for(
            f"JSON.stringify((window.__smoke || {{}})[{name}] || null)", seconds
        ) or {"error": f"no answer within {seconds:.0f} s"}


#: The identity the window's app runs with, taken from the call that builds the window's address.
RUNNING: dict[str, Any] = {}


def end_session() -> None:
    """The window loses its session: the process forgets the cookie it gave, and its sessions.

    What a cookie lost to the print window leaves behind (T-458), and what the sign-in button
    of T-460 is for. The cookie is HttpOnly, so the page cannot drop it itself.
    """
    identity = RUNNING["identity"]
    with identity._lock:
        identity._owner_cookies.clear()
    identity.auth.clear()


def reopen(page: Page, result: dict[str, Any]) -> None:
    created = page.call("POST", "/api/worlds/create", {"title": "Fenster"})
    world = str((((created["json"] or {}).get("world")) or {}).get("id", ""))
    if not world:
        raise NotMeasured(f"no world was made: {created}")
    path = f"/api/manuscript?world={world}"
    document = page.call("GET", path)["json"] or {}
    # The new world's structure names the chapter these replace, and the server refuses a
    # document whose structure names a chapter that is gone, so it goes (as in step E).
    document["payload"] = {
        **{key: value for key, value in document.get("payload", {}).items() if key != "structure"},
        "chapters": [{"id": "kapitel-1", "title": "Neu", "body": "Vorher getippt.", "note": ""}],
    }
    # One save while the session lives, so the saves after it differ only in the session.
    before = page.call("PUT", path, document)
    if before.get("status") != 200:
        raise NotMeasured(f"saving failed before the session ended: {before}")
    document["revision"] = before["json"]["revision"]
    document["payload"]["chapters"][0]["body"] = "Danach getippt."
    end_session()
    result["whoamiEnded"] = page.status("GET", "/api/whoami")
    result["saveEnded"] = page.call("PUT", path, document).get("status")
    answer = page.bridge("session.reopen", {})
    code = ((answer.get("result") or {}) if answer.get("ok") else {}).get("code")
    result["bridge"] = "code" if code else answer
    if code:
        # The page spends it the way the client does: on its own origin, the cookie follows.
        result["spent"] = page.status("GET", f"/api/whoami?code={code}")
    result["whoamiAfter"] = page.status("GET", "/api/whoami")
    result["saveAfter"] = page.call("PUT", path, document).get("status")
    # Last: the window leaves the app's own page for good.
    foreign(page, result)


def foreign(page: Page, result: dict[str, Any]) -> None:
    """The window shows a page of another loopback origin and asks the bridge from there.

    pywebview hands `window.pywebview.api` to every page the window shows, so the bridge's own
    check of the window's address (`get_current_url`) is the only guard (T-460). Asked here of
    the real web view, which may report an address that lags behind a navigation.
    """

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            body = b"<!doctype html><title>foreign</title><p>another origin</p>"
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: Any) -> None:
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        origin = f"http://127.0.0.1:{server.server_address[1]}"
        page.window.load_url(f"{origin}/")
        result["foreignOrigin"] = page.wait_for(
            f"location.origin === {json.dumps(origin)} ? location.origin : ''", 30
        )
        result["foreignHasBridge"] = bool(
            page.wait_for(
                "!!(window.pywebview && window.pywebview.api && window.pywebview.api.invoke)", 30
            )
        )
        if result["foreignHasBridge"]:
            result["foreignBridge"] = page.bridge("session.reopen", {})
    finally:
        server.shutdown()
        server.server_close()


def wait_until_loaded(page: Page) -> None:
    ready = page.wait_for(
        "!!(document.getElementById('root') && document.body.innerText.length > 20"
        " && location.search.indexOf('code=') < 0)",
        LOAD_SECONDS,
    )
    if not ready:
        raise NotMeasured("the window never showed the app")


def look(page: Page, result: dict[str, Any], store: bool) -> None:
    result["origin"] = page.evaluate("location.origin")
    result["whoami"] = page.status("GET", "/api/whoami")
    # What the page is told, the way it learns it.
    instance = (page.call("GET", "/api/capabilities")["json"] or {}).get("instance") or {}
    result["kept"] = instance.get("windowStoreKept")
    result["value"] = page.evaluate(f"localStorage.getItem({json.dumps(KEY)}) || ''")
    if store:
        page.evaluate(f"localStorage.setItem({json.dumps(KEY)}, {json.dumps(VALUE)}); true")
        result["stored"] = page.evaluate(f"localStorage.getItem({json.dumps(KEY)})")
        time.sleep(SETTLE_SECONDS)


def export(page: Page, result: dict[str, Any], watch_seconds: float) -> None:
    created = page.call("POST", "/api/worlds/create", {"title": "Fenster"})
    world = str((((created["json"] or {}).get("world")) or {}).get("id", ""))
    if not world:
        raise NotMeasured(f"no world was made: {created}")
    path = f"/api/manuscript?world={world}"
    document = page.call("GET", path)["json"] or {}
    # A book with something in it: two chapters of about a thousand words each. The new world's
    # structure names the chapter these replace, so it goes.
    payload = {
        key: value for key, value in document.get("payload", {}).items() if key != "structure"
    }
    payload["chapters"] = [
        {"id": f"kapitel-{number}", "title": title, "body": body * 125, "note": ""}
        for number, (title, body) in enumerate(
            (
                ("Am Hafen", "Der Morgen lag still über dem Hafen, und die Boote schliefen noch. "),
                ("Die Fahrt", "Gegen Mittag kam Wind auf, und sie setzten die Segel zur Insel. "),
            ),
            start=1,
        )
    ]
    document["payload"] = payload

    def save() -> dict:
        answer = page.call("PUT", path, document)
        if answer.get("status") == 200:
            document["revision"] = answer["json"]["revision"]
        return answer

    before = save()
    if before.get("status") != 200:
        raise NotMeasured(f"saving failed before any PDF: {before}")
    answer = page.call("POST", "/api/book.pdf", {"worldId": world}, PDF_SECONDS)
    result["pdf"] = answer.get("status") or answer.get("error")
    result["pdfBytes"] = answer.get("bytes")
    result["pdfHead"] = answer.get("head")
    result["pdfPages"] = answer.get("pages")
    time.sleep(watch_seconds)
    result["saveAfter"] = save().get("status")
    result["whoamiAfter"] = page.status("GET", "/api/whoami")


def drive(window: Any, step: str, report: Path, watch_seconds: float) -> None:
    result: dict[str, Any] = {}
    try:
        page = Page(window)
        wait_until_loaded(page)
        look(page, result, store=step == "store")
        if step == "export":
            export(page, result, watch_seconds)
        if step == "reopen":
            reopen(page, result)
        result["finished"] = True
    except NotMeasured as error:
        result["notMeasured"] = str(error)
    except Exception:
        result["notMeasured"] = traceback.format_exc()
    finally:
        report.write_text(json.dumps(result), encoding="utf-8")
        # A window that does not close must not hold the run up.
        watchdog = threading.Timer(30, lambda: os._exit(0))
        watchdog.daemon = True
        watchdog.start()
        window.destroy()


def window_main(step: str, report: Path, watch_seconds: float) -> None:
    sys.path.insert(0, str(ROOT / "src"))
    import webview  # pyright: ignore[reportMissingImports] -- desktop extra

    from quiltor.hosts.desktop import app

    if step == "reopen":
        make_url = app.owner_url

        def owner_url(port: int, identity: Any) -> str:
            RUNNING["identity"] = identity
            return make_url(port, identity)

        app.owner_url = owner_url

    start = webview.start

    def watched(*args: Any, **kwargs: Any) -> None:
        # Whatever the product passes is passed on.
        start(drive, (webview.windows[0], step, report, watch_seconds), *args, **kwargs)

    webview.start = watched
    app.main()
    report.with_suffix(".closed").touch()


# ---------------------------------------------------------------------- the harness


def kill_tree(process: subprocess.Popen[bytes]) -> None:
    if WINDOWS:
        subprocess.run(
            ["taskkill", "/F", "/T", "/PID", str(process.pid)], capture_output=True, check=False
        )
    process.kill()
    process.wait(20)


def start_once(home: Path, name: str, step: str, watch_seconds: float) -> dict[str, Any]:
    report = home.parent / f"{name}.json"
    environment = os.environ | {"QUILTOR_HOME": str(home), "PYTHONUTF8": "1"}
    environment.pop("QUILTOR_DATA_DIR", None)
    environment.pop("QUILTOR_MODELS_DIR", None)
    command = [sys.executable, str(Path(__file__).resolve()), "--window", step]
    command += ["--report", str(report), "--watch-seconds", str(watch_seconds)]
    if os.environ.get("SMOKE_DIAGNOSE") == "1":
        diagnose(name)
    process = subprocess.Popen(command, env=environment, stdin=subprocess.DEVNULL)
    limit = START_SECONDS + (PDF_SECONDS + watch_seconds if step == "export" else 0)
    try:
        process.wait(limit)
    except subprocess.TimeoutExpired:
        kill_tree(process)
    result: dict[str, Any] = {"notMeasured": "the window process reported nothing"}
    with suppress(OSError, ValueError):
        result = json.loads(report.read_text(encoding="utf-8"))
    result["closed"] = report.with_suffix(".closed").exists()
    print(f"{name}: {json.dumps(result)}", flush=True)
    time.sleep(3)  # the web view's own processes end a moment later
    return result


def diagnose(name: str) -> None:
    """Before a start: who holds the usual port, in which state, and which Pythons still run."""
    if WINDOWS:
        commands = [
            ["netstat", "-ano", "-p", "TCP"],
            ["tasklist", "/FI", "IMAGENAME eq python.exe"],
        ]
    else:
        commands = [
            ["lsof", "-nP", f"-iTCP:{USUAL_PORT}"],
            ["netstat", "-an", "-p", "tcp"],
            ["ps", "-axo", "pid,ppid,stat,etime,command"],
        ]
    for command in commands:
        try:
            done = subprocess.run(command, capture_output=True, text=True, timeout=20, check=False)
            lines = done.stdout.splitlines()
        except (OSError, subprocess.SubprocessError) as error:
            lines = [f"{command[0]} failed: {error!r}"]
        if command[0] in ("netstat", "lsof"):
            lines = [line for line in lines if str(USUAL_PORT) in line]
        if command[0] in ("ps", "tasklist"):
            lines = [
                line for line in lines if "python" in line.lower() or "quiltor" in line.lower()
            ]
        print(f"diagnose before {name}: {' '.join(command)}", flush=True)
        for line in lines[:40]:
            print(f"  {line}", flush=True)


def taken_port() -> socket.socket:
    holder = socket.socket()
    if os.name != "nt":
        # As the app asks: beside the last window's connections in TIME_WAIT (POSIX only; on
        # Windows the option would let the app share the port with this holder).
        holder.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    holder.bind(("127.0.0.1", USUAL_PORT))
    holder.listen()
    return holder


def check(failures: list[str], condition: bool, message: str) -> None:
    print(("ok    " if condition else "FAIL  ") + message, flush=True)
    if not condition:
        failures.append(message)


def run(watch_seconds: float) -> int:
    failures: list[str] = []
    usual = f"http://127.0.0.1:{USUAL_PORT}"
    with taken_port():
        pass  # proves that nobody else has it
    folder = Path(tempfile.mkdtemp(prefix="quiltor-smoke-"))
    home = folder / "home"
    try:
        first = start_once(home, "1-store", "store", watch_seconds)
        second = start_once(home, "2-read", "read", watch_seconds)
        with taken_port():
            other = start_once(home, "3-other-port", "read", watch_seconds)
        third = start_once(home, "4-read-again", "read", watch_seconds)
        exported = start_once(home, "5-export", "export", watch_seconds)
        reopened = start_once(home, "6-reopen", "reopen", watch_seconds)
    finally:
        shutil.rmtree(folder, ignore_errors=True)

    for name, result in (
        ("first start", first),
        ("second start", second),
        ("start on another port", other),
        ("start after that", third),
        ("start with the export", exported),
        ("start that loses its session", reopened),
    ):
        reason = result.get("notMeasured")
        check(failures, not reason, f"{name}: measured{f' -- {reason}' if reason else ''}")
        check(failures, result.get("whoami") == 200, f"{name}: signed in")
        check(failures, result["closed"], f"{name}: the window closed and the app ended")
    check(failures, first.get("stored") == VALUE, "A: the page could store something")
    check(failures, second.get("origin") == first.get("origin") == usual, "A: both on 8843")
    check(failures, second.get("value") == VALUE, "A: it is there after closing and starting")
    check(failures, other.get("origin") not in (None, usual), "C: the window took another port")
    check(failures, other.get("value") == "", "C: the other port does not see it")
    check(failures, third.get("value") == VALUE, "C: it is still there on 8843 afterwards")
    check(failures, first.get("kept") is True, "C: the page on 8843 is told its store is kept")
    check(
        failures,
        other.get("kept") is False,
        f"C: the page on another port is told its store is not kept ({other.get('kept')})",
    )
    check(failures, reopened.get("whoamiEnded") == 401, "F: the window lost its session")
    check(failures, reopened.get("saveEnded") == 401, "F: so a save is refused")
    check(
        failures,
        reopened.get("bridge") == "code",
        f"F: the page gets an open code through the bridge ({reopened.get('bridge')})",
    )
    check(failures, reopened.get("spent") == 200, "F: spending it signs the window in again")
    check(failures, reopened.get("whoamiAfter") == 200, "F: the window is signed in again")
    check(failures, reopened.get("saveAfter") == 200, "F: the text typed meanwhile is saved")
    foreign_answer = reopened.get("foreignBridge") or {}
    check(
        failures,
        reopened.get("foreignOrigin") not in (None, "", usual),
        f"F: the window showed a page of another origin ({reopened.get('foreignOrigin')})",
    )
    check(
        failures,
        reopened.get("foreignHasBridge") is True,
        "F: that page has the bridge object, so only the bridge's own check stands in its way",
    )
    refusal = (foreign_answer.get("error") or {}).get("code")
    check(
        failures,
        foreign_answer.get("ok") is False and refusal == "native_bridge.capability_unavailable",
        f"F: the page of another origin gets no code ({json.dumps(foreign_answer)})",
    )
    # What the file promises: that a PDF, or a failed attempt at one, leaves the window signed
    # in (T-458).
    check(failures, exported.get("saveAfter") == 200, "E: saving works long after the PDF")
    check(failures, exported.get("whoamiAfter") == 200, "E: still signed in long after the PDF")
    pdf = (
        exported.get("pdf") == 200
        and exported.get("pdfHead") == "%PDF-"
        and (exported.get("pdfPages") or 0) > 1
    )
    summary = (
        f"the PDF answered {exported.get('pdf')}, {exported.get('pdfBytes')} bytes,"
        f" {exported.get('pdfPages')} pages"
    )
    if WINDOWS or LINUX:
        check(failures, pdf, f"E: the book comes out as a PDF of several pages ({summary})")
    else:
        # Until a macOS runner has printed: then the PDF of the Mac app is a documented limit.
        print(f"note  {summary}")
    return 1 if failures else 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--watch-seconds", type=float, default=95)
    parser.add_argument(
        "--window", choices=["store", "read", "export", "reopen"], help=argparse.SUPPRESS
    )
    parser.add_argument("--report", type=Path, help=argparse.SUPPRESS)
    arguments = parser.parse_args()
    if arguments.window:
        window_main(arguments.window, arguments.report, arguments.watch_seconds)
        return 0
    return run(arguments.watch_seconds)


if __name__ == "__main__":
    sys.exit(main())
