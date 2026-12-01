"""A stand-in for pywebview, for testing the probe itself without WebView2 (PROBE_FAKE).

Headless Chromium through Playwright's Node package plays the windows. It proves nothing about
pywebview or WebView2. PROBE_FAKE names what it plays: "ok" prints; "thread" refuses
CoreWebView2 outside Invoke; "freeze" stops answering evaluate_js once the print starts;
"never-loads" opens no hidden page; "no-app" opens no page at all; "keeps-cookies" is "ok"
without the deletion of cookies that pywebview's private mode does per window; "real" refuses
CoreWebView2 outside Invoke and gives a hidden page no frames, as a hidden WebView2 might.
"""

from __future__ import annotations

import json
import os
import subprocess
import threading
import time
from pathlib import Path
from types import SimpleNamespace

PLAYS = os.environ["PROBE_FAKE"]
settings = {"ALLOW_DOWNLOADS": False}
windows: list = []
guilib = SimpleNamespace(renderer="fake")
_private = True
_frozen = threading.Event()
_closed = threading.Event()


class _Node:
    def __init__(self) -> None:
        self.process = subprocess.Popen(
            ["node", str(Path(__file__).with_name("fake_window.mjs"))],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            cwd=os.environ["PROBE_ROOT"],
        )
        self.lock = threading.Lock()
        self.number = 0
        self.answers: dict = {}
        self.arrived = threading.Condition()
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self) -> None:
        for line in self.process.stdout:
            message = json.loads(line)
            with self.arrived:
                self.answers[message["id"]] = message
                self.arrived.notify_all()

    def ask(self, command: str, **fields):
        with self.lock:
            self.number += 1
            number = self.number
            message = {"id": number, "command": command, **fields}
            self.process.stdin.write(json.dumps(message) + "\n")
            self.process.stdin.flush()
        with self.arrived:
            self.arrived.wait_for(lambda: number in self.answers, timeout=100)
            answer = self.answers.pop(number)
        if "error" in answer:
            raise RuntimeError(answer["error"])
        return answer.get("value")


_node: _Node | None = None
_on_window_thread = threading.local()


class _Event:
    def __init__(self) -> None:
        self.handlers: list = []

    def __iadd__(self, handler):
        self.handlers.append(handler)
        return self


class _Core:
    def __init__(self, page: int) -> None:
        self.page = page
        self.Environment = SimpleNamespace(CreatePrintSettings=SimpleNamespace)

    def PrintToPdfAsync(self, target, print_settings):
        if PLAYS == "freeze":
            _frozen.set()
            return SimpleNamespace(IsCompleted=False)
        _node.ask(
            "pdf",
            page=self.page,
            target=target,
            width=print_settings.PageWidth,
            height=print_settings.PageHeight,
        )
        return SimpleNamespace(IsCompleted=True, IsFaulted=False, Result=True)


class _Control:
    def __init__(self, page: int) -> None:
        self._core = _Core(page)

    @property
    def CoreWebView2(self):
        if PLAYS in ("thread", "real") and not getattr(_on_window_thread, "here", False):
            raise RuntimeError("CoreWebView2 can only be accessed from the UI thread.")
        return self._core


class _Form:
    def __init__(self, page: int) -> None:
        self.webview = _Control(page)

    def Invoke(self, function):
        _on_window_thread.here = True
        try:
            return function()
        finally:
            _on_window_thread.here = False


class Window:
    def __init__(self, url: str, hidden: bool) -> None:
        self.url = url
        self.hidden = hidden
        self.events = SimpleNamespace(loaded=_Event())
        self.page = None

    def open(self) -> None:
        if PLAYS == "no-app" or (self.hidden and PLAYS == "never-loads"):
            return
        page = _node.ask(
            "open", url=self.url, clear=_private, frames=not (self.hidden and PLAYS == "real")
        )
        self.native = _Form(page)
        self.page = page
        for handler in self.events.loaded.handlers:
            handler()

    def evaluate_js(self, script):
        while _frozen.is_set():
            time.sleep(1)
        if self.page is None:
            return None
        return _node.ask("evaluate", page=self.page, script=script)

    def restore(self) -> None: ...

    def destroy(self) -> None:
        if self.page is not None:
            _node.ask("close", page=self.page)
        if self is windows[0]:
            _closed.set()


def create_window(title, url=None, *, hidden=False, **_options):
    window = Window(url, hidden)
    windows.append(window)
    if _node is not None:
        # The caller gets the window before it has loaded, as with pywebview.
        threading.Timer(0.2, window.open).start()
    return window


def start(function=None, arguments=(), private_mode=True, storage_path=None):
    global _node, _private
    _private = private_mode and PLAYS != "keeps-cookies"
    _node = _Node()
    windows[0].open()
    threading.Thread(target=function, args=arguments, daemon=True).start()
    _closed.wait()
    _node.process.kill()
