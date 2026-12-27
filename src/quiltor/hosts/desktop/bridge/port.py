"""The bridge's transport without `eval` in the page (T-277).

The page writes a request to pywebview's shared state, `window.pywebview.state.quiltorRequest =
{ key, request }`; the host answers with an event, sent by `run_js`. pywebview publishes the state
to every document the window shows, keeps what is written there and writes it unescaped into the
next page. So the port in its place keeps nothing, and a request counts only with the current key,
which goes to the app's own page alone. `contracts/native-bridge/README.md` describes the messages.
"""

from __future__ import annotations

import json
import secrets
import threading
from collections import deque
from collections.abc import Callable
from contextlib import suppress
from typing import Any

from quiltor.hosts.desktop.web_view import draws_natively

from .api import BROWSER_OPEN, NativeBridge, not_ready, usable_request_id

REQUEST_NAME = "quiltorRequest"
EVENT_NAME = "quiltor:native"
#: `run_js` waits for the window's thread without a limit; after this the next message goes out.
STUCK_SECONDS = 5.0
#: How long an operation waits for its `accepted`: a save dialog would hold that thread.
ACCEPTED_SECONDS = 2.0
#: A document without the key may ask as often as it likes; no more refusals than this wait.
MAX_REFUSALS = 64
_DELIVERED = "delivered"


def event_script(origin: str, message: dict[str, Any]) -> str:
    """The script that hands a message to the page, if the window shows a page of `origin`.

    A greeting waits for the page's own scripts: WebKitGTK can report a load before they have run,
    and then nobody would hear it.

    It returns `_DELIVERED` only if a request in the page still waited for the message: the page
    says so by `preventDefault`.

    The check comes first and `location` cannot be replaced by a page, so another document neither
    gets the message nor learns that there was one. That holds where the web view runs the script
    itself (`native_run_js`). ASCII only (see `read_page`).
    """
    detail = json.dumps(json.dumps(message))
    later = (
        " if (document.readyState !== 'complete')"
        " { window.addEventListener('load', send, { once: true }); return 'later'; }"
        if message["kind"] == "greeting"
        else ""
    )
    return (
        f"(function () {{ if (location.origin !== {json.dumps(origin)}) return null;"
        f" var send = function () {{ return window.dispatchEvent(new CustomEvent("
        f"{json.dumps(EVENT_NAME)}, {{ cancelable: true, detail: {detail} }})); }};{later}"
        f" return send() ? 'unheard' : {json.dumps(_DELIVERED)}; }})()"
    )


class Delivery:
    """One message on its way to the page."""

    def __init__(self, message: dict[str, Any], *, refusal: bool = False) -> None:
        self.message = message
        self.refusal = refusal
        self.arrived = False
        self._over = threading.Event()

    def end(self, arrived: bool) -> None:
        self.arrived = arrived
        self._over.set()

    def arrived_within(self, seconds: float) -> bool:
        """Whether a request in the app's page took it by then; a failed or a late one did not."""
        return self._over.wait(seconds) and self.arrived


class Outbox:
    """Sends messages to the page one after the other, never on the thread that asked.

    The request arrives on the window's own thread, which `run_js` waits for. A delivery that
    raises or never returns costs the page that one message and holds up none of the later ones.
    """

    def __init__(self, run_js: Callable[[str], Any], origin: str) -> None:
        self._run_js = run_js
        self._origin = origin
        self._waiting: deque[Delivery] = deque()
        self._refusals = 0
        self._news = threading.Condition()
        threading.Thread(target=self._work, name="quiltor-bridge-outbox", daemon=True).start()

    def put(self, message: dict[str, Any], *, refusal: bool = False) -> Delivery:
        delivery = Delivery(message, refusal=refusal)
        with self._news:
            if refusal and self._refusals >= MAX_REFUSALS:
                delivery.end(False)
                return delivery
            self._refusals += refusal
            self._waiting.append(delivery)
            self._news.notify()
        return delivery

    def _work(self) -> None:
        while True:
            with self._news:
                while not self._waiting:
                    self._news.wait()
                delivery = self._waiting.popleft()
                self._refusals -= delivery.refusal
            sender = threading.Thread(
                target=self._send, args=(delivery,), name="quiltor-bridge-send", daemon=True
            )
            sender.start()
            sender.join(STUCK_SECONDS)

    def _send(self, delivery: Delivery) -> None:
        arrived = False
        # It raises without a page to take it, and while the window closes.
        with suppress(Exception):
            arrived = self._run_js(event_script(self._origin, delivery.message)) == _DELIVERED
        delivery.end(arrived)


class Greeter:
    """The current key: a new one for every load, told to the app's own page."""

    def __init__(self, outbox: Outbox) -> None:
        self._outbox = outbox
        self._lock = threading.Lock()
        self._number = 1
        self._key = secrets.token_urlsafe(32)

    def greet(self) -> None:
        """A page has loaded. pywebview runs this in a thread per load, so two may overlap: the
        number, the key and the place in the outbox belong together."""
        with self._lock:
            self._number += 1
            self._key = secrets.token_urlsafe(32)
            self._outbox.put({"kind": "greeting", "greeting": self._greeting()})

    def fits(self, key: Any) -> bool:
        if type(key) is not str:
            return False
        with self._lock:
            current = self._key
        return secrets.compare_digest(key.encode("utf-8", "surrogatepass"), current.encode())

    def refuse(self, request_id: str) -> None:
        """Tells the app's page why, and the current key with it, so that it can ask again."""
        with self._lock:
            message = {
                "kind": "refused",
                "id": request_id,
                "answer": not_ready(request_id),
                "greeting": self._greeting(),
            }
            self._outbox.put(message, refusal=True)

    def _greeting(self) -> dict[str, Any]:
        return {"number": self._number, "key": self._key}


class Receiver:
    """Takes what a document wrote to the port. Runs on the window's thread and never raises."""

    def __init__(self, bridge: NativeBridge, outbox: Outbox, greeter: Greeter) -> None:
        self._bridge = bridge
        self._outbox = outbox
        self._greeter = greeter

    def __call__(self, message: Any) -> None:
        if type(message) is not dict:
            return
        request = message.get("request")
        request_id = usable_request_id(request)
        if request_id is None:
            return  # no page can wait for an answer without an ID
        if not self._greeter.fits(message.get("key")):
            self._greeter.refuse(request_id)
            return
        accepted = self._outbox.put({"kind": "accepted", "id": request_id})
        # Not a daemon: closing the window must not cut off a file that is being written.
        threading.Thread(
            target=self._serve, args=(request_id, request, accepted), name="quiltor-bridge-request"
        ).start()

    def _serve(self, request_id: str, request: dict[str, Any], accepted: Delivery) -> None:
        arrived = accepted.arrived_within(ACCEPTED_SECONDS)
        # A page that was not told or gave up opens the address itself: it must not happen twice.
        lost = request.get("operation") == BROWSER_OPEN and not arrived
        answer = not_ready(request_id) if lost else self._bridge.invoke(request)
        self._outbox.put({"kind": "answer", "id": request_id, "answer": answer})


def request_port(receive: Callable[[Any], None]) -> Any:
    """pywebview's shared state, reduced to one name that can be written and never read.

    pywebview takes only a `State`, and asks it with `__setattr__` and `delattr` for whatever name
    a document sends, those of Python's own attributes included.
    """
    from webview.state import (  # pyright: ignore[reportMissingImports] -- desktop extra
        State,
    )

    class RequestPort(State):  # pyright: ignore[reportUntypedBaseClass]
        def __init__(self) -> None:
            pass  # not State.__init__, which would hold the window

        def __setattr__(self, name: Any, value: Any, _tell_page: bool = True) -> None:
            if type(name) is str and name == REQUEST_NAME:
                receive(value)

        def __delattr__(self, name: Any) -> None:
            pass

        def __setitem__(self, name: Any, value: Any) -> None:
            pass

        def __delitem__(self, name: Any) -> None:
            pass

    return RequestPort()


def native_run_js(window: Any) -> Callable[[str], Any]:
    """The window's `run_js`, refused unless one of the three web views we support draws it."""

    def run(script: str) -> Any:
        import webview  # pyright: ignore[reportMissingImports] -- desktop extra

        if not draws_natively(webview):
            raise RuntimeError("This web view would show the page the key.")
        return window.run_js(script)

    return run


def open_port(window: Any, bridge: NativeBridge, origin: str) -> None:
    """Give the window its port, before `webview.start()`: no document finds another state."""
    outbox = Outbox(native_run_js(window), origin)
    greeter = Greeter(outbox)
    window.state = request_port(Receiver(bridge, outbox, greeter))
    window.events.loaded += greeter.greet
