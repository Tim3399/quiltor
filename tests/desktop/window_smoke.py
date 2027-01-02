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
  E  a book of two chapters in A5 comes out as a PDF of several pages, one for each sheet, and
     95 s later -- longer than a render session lives -- the page still saves. Then the same book
     on the other papers the app offers, one 32 bits are too few for, and one on its side

  F  after the window lost its session (the cookie is gone and the process no longer knows it),
     the page asks the native bridge for a fresh open code, spends it on its own origin, and the
     next save goes through (T-460). With `open_code=None`, a wrong attribute name, the process
     token instead of a code, or a bridge that gives no code, this step is red. Then the window
     shows a page of another loopback origin, which finds no function of ours and gets no code
     through the port (step G). With a port that takes any key, this step is red as well.

  G  in the same start, before the other origin: the port of T-277, which needs no `eval`. The page
     starts without a key, takes it from the refusal, saves a file (the save dialog is replaced in
     this process), has an address opened, once and only while it waits for it, gets a new key with
     the next load, and signs in again through it. The page of
     the other origin asks through the port as well: judged here in the host, no code was made and
     no dialog asked for. What it left in pywebview's state does not run in the app's next page,
     and messages pywebview cannot read leave the window alive.

  H  in the same start, between the two: the app's own client on that port. It loses its session,
     what is typed then comes out as a file through "Entwurf retten", the app's own button signs in
     again and the text is saved. The host wrote the file. This step asks the shipped `dist/`: with
     one older than the client's sources it is red.

  P  every start runs under the enforced content policy, and nothing is refused in it; the second
     and a seventh start, without the browser AI, try what it allows and what not
     (`window_policy.py`).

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
import webbrowser
import zlib
from collections.abc import Callable
from contextlib import suppress
from functools import partial
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "src"), str(Path(__file__).resolve().parent)]
import window_book  # noqa: E402 -- beside this file
import window_policy  # noqa: E402 -- beside this file

from quiltor.infrastructure.pdf.read_page import read_page  # noqa: E402 -- the checkout's own
from quiltor.infrastructure.platform import system  # noqa: E402

WINDOWS = system.os_name() == "windows"
USUAL_PORT = 8843
KEY = "quiltor-window-smoke"
VALUE = "kept"
LOAD_SECONDS = 90
START_SECONDS = 180
PDF_SECONDS = 130
#: The papers the book offers by name, one that 32 bits make too small, and one that lies on its
#: side; in millimetres.
PAPERS = (
    ("6x9", 152.4, 228.6),
    ("a5", 148, 210),
    ("5.5x8.5", 139.7, 215.9),
    ("custom", 180, 255),
    ("custom", 210, 148),
)
#: What printing them adds to the start with the export.
PAPERS_SECONDS = 300
#: What the port adds to the start that loses its session: two loads and a save of 100 MB.
PORT_SECONDS = 240
#: The page gives a save of 100 MB 20 s until it is accepted (`desktopPort.ts`); this leaves room.
LARGE_SECONDS = 15
#: The store is written behind; a window closed at once could lose what any browser would lose.
SETTLE_SECONDS = 3


class NotMeasured(Exception):
    """The window, not the product, was in the way."""


# ------------------------------------------------------------------ the window process


def pdf_parts(data: bytes) -> list[bytes]:
    """A PDF's objects, in the open or in a compressed stream."""
    parts = [data]
    for stream in re.finditer(rb"stream\r?\n(.*?)endstream", data, re.DOTALL):
        with suppress(zlib.error):
            parts.append(zlib.decompressobj().decompress(stream[1]))
    return parts


def pdf_pages(data: bytes) -> int:
    """How many page objects a PDF has."""
    pattern = rb"/Type\s*/Page(?![a-zA-Z])"
    return sum(len(re.findall(pattern, part)) for part in pdf_parts(data))


def pdf_boxes(data: bytes) -> list[str]:
    """The sizes of the pages a PDF names, in points."""
    pattern = rb"/MediaBox\s*\[\s*([^\]]*?)\s*\]"
    return sorted(
        {m.decode("latin1") for part in pdf_parts(data) for m in re.findall(pattern, part)}
    )


class Page:
    """The page in the window: scripts and requests of its own, with its own cookies."""

    def __init__(self, window: Any) -> None:
        self.window = window
        self.calls = 0

    def evaluate(self, expression: str) -> Any:
        # Longer than the product's limit: one of the scripts here hands over 100 MB.
        return read_page(self.window, expression, 60)

    def wait_for(self, expression: str, seconds: float) -> Any:
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            value = None
            # The page is still loading; asked again.
            with suppress(Exception):
                value = self.evaluate(expression)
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
        answer = self.wait_for(f"(window.__smoke || {{}})[{name}] || null", seconds) or {
            "error": f"no answer within {seconds:.0f} s"
        }
        text = answer.pop("text", None)
        file = answer.pop("file", None)
        data = base64.b64decode(file) if file else b""
        measured = {"pages": pdf_pages(data), "boxes": pdf_boxes(data)}
        return {**answer, **measured, "json": json.loads(text) if text else None}

    def status(self, method: str, url: str, body: object = None) -> object:
        answer = self.call(method, url, body)
        return answer.get("status") or answer.get("error")

    def bridge(self, operation: str, payload: dict, seconds: float = 30) -> dict:
        """One request of the native bridge's v1 envelope through the port, with a fresh key."""
        self.listen()
        try:
            name = self.send(self.key(), operation, json.dumps(payload))
            return self.heard(name, "answer", seconds).get("answer") or {}
        except NotMeasured as error:
            return {"error": str(error)}

    def functions(self) -> object:
        """The functions pywebview offers the page the window shows."""
        return self.evaluate("Object.keys((window.pywebview || {}).api || { none: 1 })")

    def listen(self) -> None:
        """Keep what the port sends to this page, with the time it came.

        The requests of the smoke take their messages as the client does, but for those a page
        would have given up (`gone-`).
        """
        self.evaluate(
            "(function () { if (window.__native) return; window.__native = [];"
            "window.addEventListener('quiltor:native', function (event) {"
            "var one = JSON.parse(event.detail);"
            "if (String(one.id).indexOf('port-') === 0) event.preventDefault();"
            "window.__native.push(Object.assign(one, { at: performance.now() })); }); })()"
        )

    def send(self, key: str, operation: str, payload: str, prefix: str = "port") -> str:
        """Write a request to the port; `payload` is a JavaScript expression. Gives its ID."""
        self.calls += 1
        name = f"{prefix}-{self.calls}"
        self.evaluate(
            "(function () { var state = window.pywebview.state;"
            f"var request = {{ version: 1, id: {json.dumps(name)},"
            f" operation: {json.dumps(operation)}, payload: {payload} }};"
            "window.__sent = performance.now();"
            f"state.quiltorRequest = {{ key: {json.dumps(key)}, request: request }};"
            "state.__pywebviewHaltUpdate__quiltorRequest = null; return true; })()"
        )
        return name

    def heard(self, name: str, kind: str, seconds: float = 30) -> dict:
        message = self.wait_for(
            "(window.__native || []).filter(function (one) {"
            f" return one.id === {json.dumps(name)} && one.kind === {json.dumps(kind)}; }})[0]"
            " || null",
            seconds,
        )
        if not message:
            raise NotMeasured(f"the port sent no {kind} for {name} within {seconds:.0f} s")
        return message

    def key(self) -> str:
        """The current key, the way a page without one gets it: from a refusal."""
        refused = self.heard(self.send("", "session.reopen", "{}"), "refused")
        return str((refused.get("greeting") or {}).get("key", ""))


#: The identity the window's app runs with, taken from the call that builds the window's address;
#: the open codes the bridge has made (`codes`), the file names it was asked for (`asked`), the
#: addresses it opened (`opened`), and how often the port has greeted a load and refused a request.
RUNNING: dict[str, Any] = {"codes": 0, "asked": [], "opened": [], "greeted": 0, "refused": 0}


def keep(result: dict[str, Any]) -> None:
    """Report at once, so that a start that ends early has still said what it measured."""
    RUNNING["report"].write_text(json.dumps(result), encoding="utf-8")


def stage(name: str, result: dict[str, Any], measure: Callable[[], None]) -> None:
    """One step of a start. A step that cannot go on ends alone: its results are missing."""
    try:
        measure()
    except Exception as error:
        text = str(error) if isinstance(error, NotMeasured) else traceback.format_exc()
        result["broken"] = {**result.get("broken", {}), name: text}
    keep(result)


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
    keep(result)
    stage("port", result, lambda: port(page, result))
    stage("client", result, lambda: client(page, result, world))
    # The window leaves the app's own page; the way back is part of what is measured.
    stage("foreign", result, lambda: foreign(page, result))
    stage("malformed", result, lambda: malformed(page, result))


def port(page: Page, result: dict[str, Any]) -> None:
    """The app's own page on the port, in the protocol's own words (T-277)."""
    folder: Path = RUNNING["folder"]
    page.listen()
    key = page.key()
    result["portKeyFromRefusal"] = bool(key)
    text = "# Kapitel\n\nÜber dem Hafen.\n".encode()
    small = {"name": "Kapitel.md", "content": base64.b64encode(text).decode(), "encoding": "base64"}
    name = page.send(key, "file.save", json.dumps(small))
    result["portAccepted"] = bool(page.heard(name, "accepted"))
    result["portSaved"] = page.heard(name, "answer").get("answer")
    saved = folder / "Kapitel.md"
    result["portBytes"] = saved.is_file() and saved.read_bytes() == text
    # How long the page waits until a very large export is accepted: the client's limit.
    name = page.send(
        key,
        "file.save",
        "{ name: 'Gross.bin', content: 'QUJD'.repeat(33333333), encoding: 'base64' }",
    )
    accepted = page.heard(name, "accepted", 90)
    result["portLargeSeconds"] = round((accepted["at"] - page.evaluate("window.__sent")) / 1000, 2)
    result["portLargeSaved"] = page.heard(name, "answer", 90).get("answer")
    large = folder / "Gross.bin"
    result["portLargeBytes"] = large.stat().st_size if large.is_file() else 0
    large.unlink(missing_ok=True)
    # An address: opened once for a page that waits, not at all for one that has given up.
    address = json.dumps({"url": "https://example.org/"})
    opened = len(RUNNING["opened"])
    page.heard(page.send(key, "browser.open", address, "gone"), "answer")
    result["portOpenedLate"] = RUNNING["opened"][opened:]
    answer = page.heard(page.send(key, "browser.open", address), "answer").get("answer") or {}
    result["portOpened"] = [answer.get("result"), *RUNNING["opened"][opened:]]
    # A new load, a new key.
    greeted = RUNNING["greeted"]
    page.evaluate("(window.setTimeout(function () { location.reload(); }), true)")
    wait_until_greeted(greeted)
    wait_until_loaded(page)
    page.listen()
    refused = page.heard(page.send(key, "session.reopen", "{}"), "refused")
    fresh = str((refused.get("greeting") or {}).get("key", ""))
    result["portOldKeyRefused"] = bool(fresh) and fresh != key
    end_session()
    answer = page.heard(page.send(fresh, "session.reopen", "{}"), "answer").get("answer") or {}
    code = (answer.get("result") or {}).get("code")
    result["portReopen"] = "code" if code else answer
    if code:
        result["portSpent"] = page.status("GET", f"/api/whoami?code={code}")
    result["portWhoami"] = page.status("GET", "/api/whoami")


def client(page: Page, result: dict[str, Any], world: str) -> None:
    """The shipped client itself on the port (T-277): its own buttons, no request of the smoke's."""
    home = page.evaluate("location.origin")
    page.evaluate("(localStorage.setItem('quiltor-interface-language', 'de'), true)")
    greeted = RUNNING["greeted"]
    page.window.load_url(f"{home}/?world={world}")
    if not page.wait_for(
        "!!(document.querySelector('.prose-editor .cm-content') && window.pywebview"
        " && window.pywebview.state)",
        LOAD_SECONDS,
    ):
        raise NotMeasured("the window never showed the chapter")
    wait_until_greeted(greeted)  # so the first request of the app has the key
    page.wait_for("document.readyState === 'complete'", 30)
    page.listen()
    page.evaluate(
        "(function () { window.__press = function (name) {"
        "var found = Array.from(document.querySelectorAll('button')).filter(function (one) {"
        "return !one.disabled && (one.getAttribute('aria-label') || one.textContent).trim()"
        " === name; })[0]; if (found) found.click(); return !!found; }; return true; })()"
    )

    def press(name: str) -> bool:
        return bool(page.wait_for(f"window.__press({json.dumps(name)})", 30))

    end_session()
    page.evaluate(
        "(function () { document.querySelector('.prose-editor .cm-content').focus();"
        "return document.execCommand('insertText', false, 'Im Fenster getippt. '); })()"
    )
    # What was typed can be taken out while the window is signed out: a file through the dialog.
    asked = len(RUNNING["asked"])
    pressed = press("Entwurf retten") and press("Manuskripttext herunterladen")
    folder: Path = RUNNING["folder"]
    deadline = time.monotonic() + 30
    while pressed and time.monotonic() < deadline and len(RUNNING["asked"]) == asked:
        time.sleep(0.4)
    if len(RUNNING["asked"]) == asked:
        raise NotMeasured(f"the app's own export asked for no file (buttons there: {pressed})")
    result["clientSaid"] = bool(
        page.wait_for("document.body.innerText.indexOf('wurde heruntergeladen') >= 0", 30)
    )
    files = [folder / name for name in RUNNING["asked"][asked:]]
    result["clientFile"] = [
        file.is_file() and "Im Fenster getippt." in file.read_text(encoding="utf-8")
        for file in files
    ]
    press("Dialog schließen")
    result["clientSignIn"] = press("Erneut anmelden")
    path = f"/api/manuscript?world={world}"
    deadline = time.monotonic() + 30
    kept = False
    while not kept and time.monotonic() < deadline:
        time.sleep(1)
        document = page.call("GET", path)["json"] or {}
        kept = "Im Fenster getippt." in json.dumps(document, ensure_ascii=False)
    result["clientTextSaved"] = kept
    result["clientHeard"] = page.evaluate(
        "window.__native.map(function (one) { return one.kind; })"
        ".filter(function (kind) { return kind !== 'greeting'; })"
    )
    result["homeFunctions"] = page.functions()


def malformed(page: Page, result: dict[str, Any]) -> None:
    """Messages pywebview fails on before the port sees them. On macOS its own handler would end
    the app; ours takes its place (`bridge/messages.py`)."""
    page.listen()
    result["afterMalformed"] = "the app ended"
    keep(result)
    page.evaluate(
        "(function () { var call = window.pywebview._jsApiCallback;"
        "call('pywebviewStateUpdate', {}, '1');"
        "call('pywebviewStateDelete', 5, '3'); call('pywebviewStateDelete', 'none', '4');"
        "return true; })()"
    )
    time.sleep(1)
    result["afterMalformed"] = "the port is silent"
    if page.key():
        result["afterMalformed"] = "alive"


def foreign(page: Page, result: dict[str, Any]) -> None:
    """The window shows a page of another loopback origin and asks the bridge from there.

    pywebview gives its state to every page the window shows, so the key is the only guard (T-277).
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

    home = page.evaluate("location.origin")
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        origin = f"http://127.0.0.1:{server.server_address[1]}"
        page.window.load_url(f"{origin}/")
        result["foreignOrigin"] = page.wait_for(
            f"location.origin === {json.dumps(origin)} ? location.origin : ''", 30
        )
        page.wait_for("!!(window.pywebview && window.pywebview.state)", 30)
        page.listen()
        codes, asked, refused = RUNNING["codes"], len(RUNNING["asked"]), RUNNING["refused"]
        for key in ("", "guessed"):
            page.send(key, "session.reopen", "{}")
            page.send(key, "file.save", '{ name: "x.md", content: "QQ==", encoding: "base64" }')
        # Written unescaped into the next page by pywebview's own state: then the marker is there.
        page.evaluate("(window.pywebview.state.note = \"';window.__smokeMarker=1;'\", true)")
        time.sleep(3)  # longer than an operation waits before it starts
        result["foreignRefused"] = RUNNING["refused"] - refused  # so all four have arrived
        result["foreignCodes"] = RUNNING["codes"] - codes
        result["foreignAsked"] = len(RUNNING["asked"]) - asked
        result["foreignFunctions"] = page.functions()
        result["foreignHeard"] = page.evaluate("window.__native")
        page.window.load_url(f"{home}/")
        wait_until_loaded(page)
        result["homeAgain"] = page.evaluate("location.origin") == home
        result["markerAfterForeign"] = page.wait_for(
            "window.pywebview && window.pywebview.state ? typeof window.__smokeMarker : ''", 30
        )
        result["stateAfterForeign"] = page.evaluate(
            "window.pywebview.state ? window.pywebview.state.note || '' : 'no state'"
        )
    finally:
        server.shutdown()
        server.server_close()


def wait_until_greeted(before: int, seconds: float = LOAD_SECONDS) -> None:
    """Wait for the next load's greeting: only then is the key before it over, and the port there."""
    deadline = time.monotonic() + seconds
    while RUNNING["greeted"] <= before:
        if time.monotonic() > deadline:
            raise NotMeasured("the port did not greet the new load")
        time.sleep(0.1)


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
        page.evaluate(f"(localStorage.setItem({json.dumps(KEY)}, {json.dumps(VALUE)}), true)")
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
    # A5 is no whole number of points or pixels: a paper a trace too small costs a page per sheet.
    fixture = ROOT / "contracts/fixtures/application-api/manuscript/wire.v1.json"
    layout = json.loads(fixture.read_text(encoding="utf-8"))["payload"]["bookLayout"]
    payload["bookLayout"] = {
        **layout,
        "pageFormat": "a5",
        "pageWidthMm": 148,
        "pageHeightMm": 210,
    }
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
    result["pdfSheets"] = RUNNING.get("sheets")
    result["pdfWait"] = wait()
    time.sleep(watch_seconds)
    result["saveAfter"] = save().get("status")
    result["whoamiAfter"] = page.status("GET", "/api/whoami")
    keep(result)

    def printed(name: str, width: float, height: float) -> dict:
        size = {"pageFormat": name, "pageWidthMm": width, "pageHeightMm": height}
        payload["bookLayout"] = {**layout, **size}
        if (saved := save()).get("status") != 200:
            raise NotMeasured(f"saving the paper {width} x {height} failed: {saved}")
        for old in ("sheets", "appkit", "lines", "wait"):
            RUNNING.pop(old, None)
        return page.call("POST", "/api/book.pdf", {"worldId": world}, PDF_SECONDS)

    stage("papers", result, partial(print_the_papers, printed, result))
    payload["chapters"] = [window_book.chapter()]
    stage("words", result, partial(break_the_words, printed, result))


def break_the_words(printed: Callable[[str, float, float], dict], result: dict[str, Any]) -> None:
    """Many small pages that end inside a word (T-336)."""
    RUNNING["exact"] = False
    paper = window_book.PAPER
    answer = printed(paper["pageFormat"], paper["pageWidthMm"], paper["pageHeightMm"])
    body = window_book.chapter()["body"]
    result["words"] = {
        "status": answer.get("status") or answer.get("error"),
        "wait": wait(),
        **window_book.judge(RUNNING.get("lines"), body),
    }


def print_the_papers(printed: Callable[[str, float, float], dict], result: dict[str, Any]) -> None:
    """The book on every paper. On macOS a second time with the paper told as it is, not judged:
    it shows what WebKit and AppKit make of it."""
    rows = result["papers"] = []
    for exact in (False, True) if system.os_name() == "macos" else (False,):
        RUNNING["exact"] = exact
        for name, width, height in PAPERS:
            answer = printed(name, width, height)
            rows.append(
                {
                    "paper": [width, height],
                    "told": "as it is" if exact else "by the rule",
                    "status": answer.get("status") or answer.get("error"),
                    "sheets": RUNNING.get("sheets"),
                    "pages": answer.get("pages"),
                    "boxes": answer.get("boxes"),
                    "appkit": RUNNING.get("appkit"),
                    "wait": wait(),
                }
            )
            keep(result)


def drive(window: Any, step: str, report: Path, watch_seconds: float) -> None:
    result: dict[str, Any] = {}
    RUNNING["report"] = report
    try:
        page = Page(window)
        wait_until_loaded(page)
        look(page, result, store=step == "store")
        if step == "export":
            export(page, result, watch_seconds)
        if step == "reopen":
            reopen(page, result)
        if step in ("policy", "no-ai"):
            window_policy.probe(page, step, result, RUNNING["reports"])
        result["finished"] = True
    except NotMeasured as error:
        result["notMeasured"] = str(error)
    except Exception:
        result["notMeasured"] = traceback.format_exc()
    finally:
        result["policies"] = sorted(RUNNING.get("policies", ()))
        report.write_text(json.dumps(result), encoding="utf-8")
        # A window that does not close must not hold the run up.
        watchdog = threading.Timer(30, lambda: os._exit(0))
        watchdog.daemon = True
        watchdog.start()
        window.destroy()


#: What a print page that is not ready is doing. Only states and counts, no text of the book and no
#: address: the log is public. `step` says what the pagination is at, `frames` is "late" where a
#: page that calls itself visible got no animation frame in time.
VIEW_JS = """
(function () {
  var root = document.querySelector('.print-document');
  return {
    loaded: document.readyState,
    visible: document.visibilityState,
    frames: root && root.getAttribute('data-book-frames'),
    book: Boolean(root),
    step: root && root.getAttribute('data-book-step'),
    sheets: document.querySelectorAll('.pagedjs_page').length,
    fonts: document.fonts.status
  };
})()
"""


def wait() -> dict[str, Any]:
    """What the renderer's questions to the print page have brought so far."""
    return RUNNING.get("wait") or {"answers": 0, "view": None}


def count_the_sheets() -> None:
    """Note how many sheets the book had when its renderer found it ready, and the lines of its long
    words. In this process only: the renderers of all three systems ask the page with the same script."""
    from quiltor.infrastructure.pdf import book_document, hidden_window, wkwebview

    script = (
        f"(function () {{ var answer = {book_document.RENDER_STATE_JS.strip()};"
        " if (answer.state === 'ready')"
        " { answer.sheets = document.querySelectorAll('.pagedjs_page').length;"
        f" answer.lines = {window_book.LINES_JS.strip()}; }}"
        f" answer.view = {VIEW_JS.strip()};"
        " return answer; })()"
    )

    def render_state(value: Any) -> str:
        state = book_document.render_state(value)
        RUNNING["wait"] = {"answers": wait()["answers"] + 1, "view": (value or {}).get("view")}
        if state == "ready":
            RUNNING["sheets"] = int(value.get("sheets"))
            RUNNING["lines"] = value.get("lines")
        return state

    read_page = hidden_window.read_page

    def noted_read(window: Any, expression: str, seconds: float) -> Any:
        try:
            return read_page(window, expression, seconds)
        except Exception as error:
            # Its kind only: the message could quote the page.
            RUNNING["wait"] = {**wait(), "failed": type(error).__name__}
            raise

    setattr(hidden_window, "read_page", noted_read)  # noqa: B010 -- a stand-in
    for module in (hidden_window, wkwebview):
        setattr(module, "RENDER_STATE_JS", script)  # noqa: B010 -- a stand-in
        setattr(module, "render_state", render_state)  # noqa: B010 -- a stand-in


def watch_the_paper() -> None:
    """Note on macOS what AppKit makes of the paper the print is told, or tell it the paper as it
    is. In this process only."""
    from quiltor.infrastructure.pdf import wkwebview

    by_the_rule = wkwebview.webkit_paper_points

    def points(paper_mm: tuple[float, float]) -> tuple[float, float]:
        import AppKit  # pyright: ignore[reportMissingImports] -- pyobjc

        told = by_the_rule(paper_mm)
        if RUNNING.get("exact"):
            told = (paper_mm[0] * 72 / 25.4, paper_mm[1] * 72 / 25.4)
        info = AppKit.NSPrintInfo.sharedPrintInfo().copy()
        info.setPaperSize_(AppKit.NSMakeSize(*told))
        size, bounds = info.paperSize(), info.imageablePageBounds().size
        RUNNING["appkit"] = {
            "told": told,
            "paper": [size.width, size.height],
            "imageable": [bounds.width, bounds.height],
        }
        return told

    setattr(wkwebview, "webkit_paper_points", points)  # noqa: B010 -- a stand-in


def count_what_the_bridge_does(app: Any, folder: Path) -> None:
    """Count what the bridge does, and answer the save dialog and the start of the browser. In this
    process only, no setting."""
    from quiltor.hosts.desktop.bridge import NativeBridge
    from quiltor.hosts.desktop.bridge.port import Greeter, Outbox

    RUNNING["folder"] = folder
    make_open_code = app.bridge_open_code

    def bridge_open_code(identity: Any) -> Any:
        issue = make_open_code(identity)

        def counted() -> str:
            RUNNING["codes"] += 1
            return issue()

        return counted

    def choose_path(_bridge: Any, name: str) -> str:
        RUNNING["asked"].append(name)
        return str(folder / name)

    def open_address(address: str, *_: Any) -> bool:
        RUNNING["opened"].append(address)
        return True

    send, refuse = Outbox._send, Greeter.refuse

    def counted_send(outbox: Any, delivery: Any) -> None:
        send(outbox, delivery)
        RUNNING["greeted"] += delivery.message["kind"] == "greeting"

    def counted_refuse(greeter: Any, request_id: str) -> None:
        RUNNING["refused"] += 1
        refuse(greeter, request_id)

    webbrowser.open = open_address
    setattr(Outbox, "_send", counted_send)  # noqa: B010 -- a stand-in
    setattr(Greeter, "refuse", counted_refuse)  # noqa: B010 -- a stand-in
    app.bridge_open_code = bridge_open_code
    setattr(NativeBridge, "choose_path", choose_path)  # noqa: B010 -- a stand-in


def window_main(step: str, report: Path, watch_seconds: float) -> None:
    sys.path.insert(0, str(ROOT / "src"))
    import webview  # pyright: ignore[reportMissingImports] -- desktop extra

    from quiltor.hosts.desktop import app

    window_policy.install(os.environ["SMOKE_REPORTS"], RUNNING)
    if step == "reopen":
        make_url = app.owner_url

        def owner_url(port: int, identity: Any) -> str:
            RUNNING["identity"] = identity
            return make_url(port, identity)

        app.owner_url = owner_url
        count_what_the_bridge_does(app, report.parent)

    if step == "export":
        count_the_sheets()
        watch_the_paper()

    def ask_author(title: str, _texts: Any) -> bool:
        # The app's own start, but nobody is here to answer: a message would hold it for minutes.
        report.write_text(
            json.dumps({"notMeasured": f"{title} says that the web view is missing"}),
            encoding="utf-8",
        )
        return False

    system.ask_author = ask_author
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


def start_once(
    home: Path, name: str, step: str, watch_seconds: float, reports: window_policy.Reports
) -> dict[str, Any]:
    report = home.parent / f"{name}.json"
    environment = os.environ | {"QUILTOR_HOME": str(home), "PYTHONUTF8": "1"}
    environment["SMOKE_REPORTS"] = reports.url
    environment.pop("QUILTOR_CSP", None)  # the policy as it ships
    environment["QUILTOR_ASSISTANT_CLIENT_AI"] = "0" if step == "no-ai" else "1"
    environment.pop("QUILTOR_DATA_DIR", None)
    environment.pop("QUILTOR_MODELS_DIR", None)
    command = [sys.executable, str(Path(__file__).resolve()), "--window", step]
    command += ["--report", str(report), "--watch-seconds", str(watch_seconds)]
    if os.environ.get("SMOKE_DIAGNOSE") == "1":
        diagnose(name)
    process = subprocess.Popen(command, env=environment, stdin=subprocess.DEVNULL)
    more = {"export": PDF_SECONDS + watch_seconds + PAPERS_SECONDS, "reopen": PORT_SECONDS}
    limit = START_SECONDS + more.get(step, 0)
    try:
        process.wait(limit)
    except subprocess.TimeoutExpired:
        kill_tree(process)
    result: dict[str, Any] = {"notMeasured": "the window process reported nothing"}
    with suppress(OSError, ValueError):
        result = json.loads(report.read_text(encoding="utf-8"))
    result["closed"] = report.with_suffix(".closed").exists()
    time.sleep(3)  # the web view's own processes end a moment later
    result |= reports.take()
    print(f"{name}: {json.dumps(result)}", flush=True)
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


def check_port(failures: list[str], result: dict[str, Any]) -> None:
    def holds(name: str, expected: object, message: str) -> None:
        value = result.get(name)
        step = "H" if name.startswith("client") else "G"
        check(failures, value == expected, f"{step}: {message} ({json.dumps(value)})")

    saved = {"status": "saved"}
    holds("portKeyFromRefusal", True, "a page without a key gets it with the refusal")
    holds("portAccepted", True, "a request with the key is accepted")
    check(
        failures,
        (result.get("portSaved") or {}).get("result") == saved,
        f"G: the save is answered ({json.dumps(result.get('portSaved'))})",
    )
    holds("portBytes", True, "the file holds what the page sent")
    large = result.get("portLargeSeconds")
    check(
        failures,
        large is not None and large <= LARGE_SECONDS,
        f"G: 100 MB are accepted within {LARGE_SECONDS} s, before the page gives up ({large} s)",
    )
    check(
        failures,
        (result.get("portLargeSaved") or {}).get("result") == saved,
        f"G: a save of 100 MB is answered ({json.dumps(result.get('portLargeSaved'))})",
    )
    holds("portLargeBytes", 99_999_999, "and all of it is written")
    opened = [{"status": "opened"}, "https://example.org/"]
    holds("portOpened", opened, "an address is opened once for a page that waits")
    holds("portOpenedLate", [], "and not for a page that has given up")
    holds("portOldKeyRefused", True, "after a load the old key is refused and a new one given")
    holds("portReopen", "code", "the new key gets an open code")
    holds("portSpent", 200, "spending it signs the window in again")
    holds("portWhoami", 200, "the window is signed in again")
    holds("clientSaid", True, "the app's own export says that it was written")
    holds("clientFile", [True], "one file with the typed text came out of it")
    holds("clientSignIn", True, "the app offers to sign in again")
    holds("clientTextSaved", True, "and saves the text typed meanwhile")
    holds("clientHeard", ["accepted", "answer"] * 2, "both went through the port at first try")
    holds("homeFunctions", [], "the host offers the page no function")
    holds("foreignRefused", 4, "all four requests of the page of another origin were refused")
    holds("foreignCodes", 0, "the page of another origin made the host give no code")
    holds("foreignAsked", 0, "nor ask where to save a file")
    holds("foreignHeard", [], "and heard nothing from the port")
    holds("homeAgain", True, "the window goes back to the app")
    holds("markerAfterForeign", "undefined", "what that page left behind does not run there")
    holds("stateAfterForeign", "", "and is not kept")
    holds("afterMalformed", "alive", "messages pywebview cannot read leave the window alive")


def check_papers(failures: list[str], result: dict[str, Any]) -> None:
    rows = result.get("papers") or []
    for row in rows:
        print("paper " + json.dumps(row), flush=True)
    judged = {tuple(row["paper"]): row for row in rows if row["told"] == "by the rule"}
    for _, width, height in PAPERS:
        row = judged.get((width, height), {})
        pages, sheets = row.get("pages"), row.get("sheets")
        check(
            failures,
            row.get("status") == 200 and bool(pages) and pages == sheets,
            f"E: on {width} x {height} mm one page for each sheet"
            f" ({row.get('status')}, {pages} pages for {sheets} sheets)",
        )


def check_words(failures: list[str], result: dict[str, Any]) -> None:
    words = result.get("words") or {}
    print("words " + json.dumps(words, ensure_ascii=False), flush=True)
    wrong = words.get("wrong")
    check(
        failures,
        words.get("status") == 200 and wrong == [],
        f"E: every word breaks where the one list allows it, with one hyphen ({wrong})",
    )
    for name, message in (
        ("breaks", "lines break inside a word"),
        ("pageEnds", "pages end inside a word"),
        ("beforeUmlaut", "pages end before an umlaut"),
    ):
        check(failures, bool(words.get(name)), f"E: {message} ({words.get(name)})")


def run(watch_seconds: float) -> int:
    failures: list[str] = []
    usual = f"http://127.0.0.1:{USUAL_PORT}"
    with taken_port():
        pass  # proves that nobody else has it
    folder = Path(tempfile.mkdtemp(prefix="quiltor-smoke-"))
    home = folder / "home"
    try:
        with window_policy.Reports() as reports:

            def start(name: str, step: str) -> dict[str, Any]:
                return start_once(home, name, step, watch_seconds, reports)

            first = start("1-store", "store")
            second = start("2-read", "policy")
            with taken_port():
                other = start("3-other-port", "read")
            third = start("4-read-again", "read")
            exported = start("5-export", "export")
            reopened = start("6-reopen", "reopen")
            without_ai = start("7-no-ai", "no-ai")
    finally:
        shutil.rmtree(folder, ignore_errors=True)

    for name, step, result in (
        ("first start", "store", first),
        ("second start", "policy", second),
        ("start on another port", "read", other),
        ("start after that", "read", third),
        ("start with the export", "export", exported),
        ("start that loses its session", "reopen", reopened),
        ("start without the browser AI", "no-ai", without_ai),
    ):
        reason = result.get("notMeasured")
        check(failures, not reason, f"{name}: measured{f' -- {reason}' if reason else ''}")
        check(failures, result.get("whoami") == 200, f"{name}: signed in")
        check(failures, result["closed"], f"{name}: the window closed and the app ended")
        window_policy.judge(step, name, result, partial(check, failures))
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
    check(
        failures,
        reopened.get("foreignOrigin") not in (None, "", usual),
        f"F: the window showed a page of another origin ({reopened.get('foreignOrigin')})",
    )
    functions = reopened.get("foreignFunctions")
    check(
        failures,
        functions == [],
        f"F: that page finds no function of ours ({json.dumps(functions)})",
    )
    broken = reopened.get("broken")
    check(failures, not broken, f"G, H: every step came to its end ({json.dumps(broken)})")
    check_port(failures, reopened)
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
        f" {exported.get('pdfPages')} pages for {exported.get('pdfSheets')} sheets"
    )
    check(failures, pdf, f"E: the book comes out as a PDF of several pages ({summary})")
    check(
        failures,
        bool(exported.get("pdfPages")) and exported["pdfPages"] == exported.get("pdfSheets"),
        f"E: with one page for each sheet ({summary})",
    )
    check_papers(failures, exported)
    check_words(failures, exported)
    return 1 if failures else 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--watch-seconds", type=float, default=95)
    parser.add_argument(
        "--window",
        choices=["store", "read", "policy", "export", "reopen", "no-ai"],
        help=argparse.SUPPRESS,
    )
    parser.add_argument("--report", type=Path, help=argparse.SUPPRESS)
    arguments = parser.parse_args()
    if arguments.window:
        window_main(arguments.window, arguments.report, arguments.watch_seconds)
        return 0
    return run(arguments.watch_seconds)


if __name__ == "__main__":
    sys.exit(main())
