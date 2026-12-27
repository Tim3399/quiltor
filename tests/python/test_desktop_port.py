"""The desktop bridge's transport on its own (T-277): keys, refusals and deliveries.

Nothing here needs pywebview: the outbox gets a stand-in for `run_js`. How pywebview's dispatcher
drives the port is judged in `test_desktop_bridge_page.py`.
"""

from __future__ import annotations

import ast
import json
import re
import shutil
import subprocess
import sys
import threading
import time
import types
import unittest
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.hosts.desktop.bridge import port

ORIGIN = "http://127.0.0.1:8843"
FIXTURE = json.loads(
    (
        Path(__file__).resolve().parents[2]
        / "contracts"
        / "fixtures"
        / "native-bridge"
        / "transport.v1.json"
    ).read_text(encoding="utf-8")
)
NODE = shutil.which("node")
RUNNER = """
const [script, origin, takes, ready] = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
const heard = [];
class CustomEvent {
  constructor(type, init) { Object.assign(this, { type }, init); }
}
const loads = [];
const document = { readyState: ready };
const context = { location: { origin }, CustomEvent, document };
context.window = {
  addEventListener: (type, listener) => type === "load" && loads.push(listener),
  dispatchEvent: (event) => {
    heard.push([event.type, event.detail]);
    return !(event.cancelable && takes);
  },
};
const value = require("node:vm").runInNewContext(script, context);
const early = heard.length;
loads.forEach((listener) => listener());
process.stdout.write(JSON.stringify({ value, heard, early }));
"""


def message_of(script: str) -> dict[str, Any]:
    found = re.search(r"detail: (\".*\") \}\)\)", script)
    assert found, script
    return json.loads(json.loads(found[1]))


class PortCase(unittest.TestCase):
    def setUp(self) -> None:
        self.scripts: list[str] = []
        self.come = threading.Condition()
        self.bridge = MagicMock()
        self.bridge.invoke.side_effect = lambda request: {"echo": request["id"]}
        self.outbox = port.Outbox(self.run_js, ORIGIN)
        self.greeter = port.Greeter(self.outbox)
        self.receive = port.Receiver(self.bridge, self.outbox, self.greeter)

    def run_js(self, script: str) -> Any:
        with self.come:
            self.scripts.append(script)
            self.come.notify_all()
        return "delivered"

    def messages(self, count: int) -> list[dict[str, Any]]:
        with self.come:
            self.assertTrue(
                self.come.wait_for(lambda: len(self.scripts) >= count, 10), self.scripts
            )
        return [message_of(script) for script in self.scripts]

    def key(self) -> str:
        self.greeter.greet()
        return self.messages(len(self.scripts) + 1)[-1]["greeting"]["key"]

    def ask(self, key: Any, request_id: str = "r-1", operation: str = "file.save") -> None:
        request = {"version": 1, "id": request_id, "operation": operation, "payload": {}}
        self.receive({"key": key, "request": request})


class KeyTests(PortCase):
    def test_a_request_with_the_current_key_is_accepted_and_then_answered(self):
        self.ask(self.key())
        self.assertEqual(
            self.messages(3)[1:],
            [
                {"kind": "accepted", "id": "r-1"},
                {"kind": "answer", "id": "r-1", "answer": {"echo": "r-1"}},
            ],
        )

    def test_every_load_ends_the_key_before_it(self):
        first = self.key()
        second = self.key()
        self.assertNotEqual(first, second)
        self.ask(first)
        refusal = self.messages(3)[-1]
        self.assertEqual(refusal["kind"], "refused")
        self.assertEqual(refusal["greeting"]["key"], second)
        self.bridge.invoke.assert_not_called()

    def test_anything_but_the_key_is_refused_and_reaches_no_operation(self):
        right = self.key()
        wrong = (None, "", 7, True, [right], {"key": right}, right[:-1], right + "x", "\ud800", "ü")
        for number, key in enumerate(wrong):
            with self.subTest(key=key):
                self.ask(key, f"r-{number}")
                refusal = self.messages(2 + number)[-1]
                self.assertEqual((refusal["kind"], refusal["id"]), ("refused", f"r-{number}"))
                self.assertEqual(
                    refusal["answer"]["error"],
                    {"code": "native_bridge.not_ready", "retryable": True},
                )
        self.bridge.invoke.assert_not_called()

    def test_a_refusal_carries_the_key_that_works(self):
        self.ask("")
        self.ask(self.messages(1)[0]["greeting"]["key"], "r-2")
        self.assertEqual(self.messages(2)[1], {"kind": "accepted", "id": "r-2"})

    def test_the_numbers_rise_in_the_order_of_the_outbox(self):
        """The first load is held while it makes its key; the second must wait for it."""
        held, go_on = threading.Event(), threading.Event()
        self.addCleanup(go_on.set)
        made: list[str] = []

        def token(_size: int) -> str:
            made.append(f"key-{len(made)}")
            if len(made) == 1:
                held.set()
                go_on.wait(10)
                return "first"
            return "second"

        with patch.object(port.secrets, "token_urlsafe", token):
            first = threading.Thread(target=self.greeter.greet)
            first.start()
            self.assertTrue(held.wait(10))
            second = threading.Thread(target=self.greeter.greet)
            second.start()
            second.join(0.3)  # without the lock it is through by now
            go_on.set()
            first.join(10)
            second.join(10)
        greetings = [message["greeting"] for message in self.messages(2)]
        self.assertEqual(greetings, [{"number": 2, "key": "first"}, {"number": 3, "key": "second"}])
        self.assertTrue(self.greeter.fits("second"))

    def test_what_no_page_can_wait_for_is_dropped(self):
        key = self.key()
        for request in (None, [], "x", {}, {"id": 5}, {"id": ""}, {"id": "x" * 129}):
            for given in (key, ""):
                with self.subTest(request=request, right=given == key):
                    self.receive({"key": given, "request": request})
        for message in (None, "x", 5, [], {}):
            self.receive(message)
        self.ask(key, "last")
        # With its answer the operation is over; `accepted` comes before it starts.
        self.assertEqual(self.messages(3)[1], {"kind": "accepted", "id": "last"})
        self.assertEqual(self.bridge.invoke.call_count, 1)


class DeliveryTests(PortCase):
    answer: object = None

    def test_a_flood_without_the_key_leaves_no_more_than_the_limit_waiting(self):
        free = threading.Event()
        self.addCleanup(free.set)
        outbox = port.Outbox(lambda script: free.wait(10) and self.run_js(script), ORIGIN)
        greeter = port.Greeter(outbox)
        receive = port.Receiver(self.bridge, outbox, greeter)
        before = threading.active_count()
        for number in range(500):
            request = {"version": 1, "id": f"r-{number}", "operation": "file.save", "payload": {}}
            receive({"key": "", "request": request})
        self.assertLessEqual(threading.active_count(), before + 1, "a refusal started a thread")
        greeter.greet()
        free.set()
        # The one being delivered, those that wait, and the greeting after them.
        last = self.messages(port.MAX_REFUSALS + 1)
        deadline = time.monotonic() + 10
        while last[-1]["kind"] != "greeting" and time.monotonic() < deadline:
            time.sleep(0.02)
            last = self.messages(1)
        self.assertEqual(last[-1]["kind"], "greeting")
        self.assertLessEqual(len(last), port.MAX_REFUSALS + 2)

    def test_a_delivery_that_raises_costs_only_itself(self):
        results: list[Any] = [RuntimeError("no page"), None, "delivered"]

        def run_js(_script: str) -> Any:
            result = results.pop(0)
            if isinstance(result, Exception):
                raise result
            return result

        outbox = port.Outbox(run_js, ORIGIN)
        sent = [outbox.put({"kind": "accepted", "id": str(number)}) for number in range(3)]
        self.assertEqual([one.arrived_within(10) for one in sent], [False, False, True])

    def test_a_delivery_that_never_returns_does_not_hold_the_next_one(self):
        never = threading.Event()
        self.addCleanup(never.set)
        calls: list[str] = []

        def run_js(script: str) -> Any:
            calls.append(script)
            return never.wait(20) if len(calls) == 1 else "delivered"

        with patch.object(port, "STUCK_SECONDS", 0.1):
            outbox = port.Outbox(run_js, ORIGIN)
            first = outbox.put({"kind": "accepted", "id": "1"})
            second = outbox.put({"kind": "accepted", "id": "2"})
            self.assertTrue(second.arrived_within(10))
        self.assertFalse(first.arrived_within(0))

    def serve(
        self, operation: str, delivered: bool, held: threading.Event | None = None
    ) -> list[tuple[str, str]]:
        """What happens, in order, for one request whose `accepted` arrives, does not, or is held
        up in the window until the end."""
        order: list[tuple[str, str]] = []
        daemons: list[bool] = []

        def run_js(script: str) -> Any:
            message = message_of(script)
            order.append(("page", message["kind"]))
            if message["kind"] == "answer":
                self.answer = message["answer"]
            if held and message["kind"] == "accepted":
                held.wait(20)
            return "delivered" if delivered or message["kind"] != "accepted" else None

        outbox = port.Outbox(run_js, ORIGIN)
        greeter = port.Greeter(outbox)

        def invoke(request: dict[str, Any]) -> dict[str, Any]:
            order.append(("host", request["operation"]))
            daemons.append(threading.current_thread().daemon)
            return {}

        self.bridge.invoke.side_effect = invoke
        port.Receiver(self.bridge, outbox, greeter)(
            {
                "key": greeter._key,
                "request": {"version": 1, "id": "r", "operation": operation, "payload": {}},
            }
        )
        deadline = time.monotonic() + 10
        while ("page", "answer") not in order and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertNotIn(True, daemons, "closing the window could cut a file off")
        return order

    def test_the_operation_starts_after_its_accepted(self):
        for operation in ("file.save", "browser.open"):
            with self.subTest(operation=operation):
                self.assertEqual(
                    self.serve(operation, delivered=True),
                    [("page", "accepted"), ("host", operation), ("page", "answer")],
                )

    def test_only_an_address_is_not_opened_when_the_page_was_not_told(self):
        self.assertIn(("host", "file.save"), self.serve("file.save", delivered=False))
        self.assertEqual(
            self.serve("browser.open", delivered=False), [("page", "accepted"), ("page", "answer")]
        )
        # The page reads this as "not opened" and does not tell the author otherwise.
        self.assertEqual(self.answer, port.not_ready("r"))

    def test_an_accepted_that_never_returns_holds_a_save_up_for_its_limit_only(self):
        held = threading.Event()
        self.addCleanup(held.set)
        with (
            patch.object(port, "ACCEPTED_SECONDS", 0.1),
            patch.object(port, "STUCK_SECONDS", 0.3),
        ):
            for operation, started in (("file.save", True), ("browser.open", False)):
                with self.subTest(operation=operation):
                    order = self.serve(operation, delivered=True, held=held)
                    self.assertEqual(("host", operation) in order, started)
                    self.assertEqual(order[-1], ("page", "answer"))


@unittest.skipUnless(NODE, "Node.js required to run the script")
class EventScriptTests(unittest.TestCase):
    def run_in(
        self,
        origin: str | None,
        message: dict[str, Any],
        takes: bool = True,
        ready: str = "complete",
    ) -> dict[str, Any]:
        assert NODE
        script = port.event_script(ORIGIN, message)
        self.assertTrue(script.isascii())
        done = subprocess.run(
            [NODE, "-e", RUNNER],
            input=json.dumps([script, origin, takes, ready]),
            capture_output=True,
            encoding="utf-8",
            check=True,
        )
        return json.loads(done.stdout)

    def test_the_apps_page_gets_every_message_as_it_is(self):
        odd = {"kind": "answer", "id": 'it\'s "q" \\ </script> \u2028\u2029 ü \U0001f600'}
        for message in (*FIXTURE["messages"].values(), odd):
            with self.subTest(kind=message["kind"]):
                result = self.run_in(ORIGIN, message)
                self.assertEqual(result["value"], "delivered")
                ((event, detail),) = result["heard"]
                self.assertEqual(event, FIXTURE["event"])
                self.assertEqual(json.loads(detail), message)

    def test_a_message_nobody_waits_for_does_not_count_as_delivered(self):
        result = self.run_in(ORIGIN, FIXTURE["messages"]["accepted"], takes=False)
        self.assertEqual(result["value"], "unheard")
        self.assertEqual(len(result["heard"]), 1)

    def test_a_greeting_waits_for_the_scripts_of_a_page_that_is_still_loading(self):
        messages = FIXTURE["messages"]
        for ready in ("loading", "interactive"):
            with self.subTest(ready=ready):
                result = self.run_in(ORIGIN, messages["greeting"], ready=ready)
                self.assertEqual((result["value"], result["early"]), ("later", 0))
                self.assertEqual(json.loads(result["heard"][0][1]), messages["greeting"])
                # An answer goes to a page that has asked, so its scripts have run.
                result = self.run_in(ORIGIN, messages["answer"], ready=ready)
                self.assertEqual((result["value"], result["early"]), ("delivered", 1))

    def test_a_page_of_another_origin_hears_nothing(self):
        # What `location.origin` says at each address: "null" for a file, about:blank and data:.
        for origin in (
            "https://example.org",
            "http://127.0.0.1",
            "http://127.0.0.1:9999",
            "http://127.0.0.1:8844",
            "http://127.0.0.1:8843.example.org",
            "http://127.0.0.1:8843@example.org",
            "https://127.0.0.1:8843",
            "http://localhost:8843",
            "file://",
            "null",
            "",
            None,
        ):
            for message in FIXTURE["messages"].values():
                with self.subTest(origin=origin, kind=message["kind"]):
                    self.assertEqual(
                        self.run_in(origin, message), {"value": None, "heard": [], "early": 0}
                    )


class WebViewTests(unittest.TestCase):
    """The key goes only into a web view that runs a script itself (F-277s10-1)."""

    def sent_into(self, renderer: str | None) -> int:
        window = MagicMock()
        ran = threading.Event()
        window.run_js.side_effect = lambda _script: ran.set()
        modules = {
            "webview": types.SimpleNamespace(renderer=renderer),
            "webview.state": types.SimpleNamespace(State=object),
        }
        loaded = window.events.loaded
        loaded.__iadd__.return_value = loaded
        ended = threading.Event()
        end = port.Delivery.end

        def noted(delivery: port.Delivery, arrived: bool) -> None:
            end(delivery, arrived)
            ended.set()

        with patch.dict(sys.modules, modules), patch.object(port.Delivery, "end", noted):
            port.open_port(window, MagicMock(), ORIGIN)
            loaded.__iadd__.call_args.args[0]()  # the page has loaded: a greeting goes out
            self.assertTrue(ended.wait(10))
        return window.run_js.call_count

    def test_each_web_view_we_support_gets_the_greeting(self):
        for renderer in ("edgechromium", "gtkwebkit2", "wkwebview"):
            with self.subTest(renderer=renderer):
                self.assertEqual(self.sent_into(renderer), 1)

    def test_any_other_web_view_gets_nothing(self):
        for renderer in ("mshtml", "cef", "qtwebengine", None):
            with self.subTest(renderer=renderer):
                self.assertEqual(self.sent_into(renderer), 0)


class OnlyWayTests(unittest.TestCase):
    """No code of ours lets pywebview evaluate text in the page or call a function of the host.

    On Windows nothing else would show it: WebView2 lets injected code past the content policy.
    """

    def test_the_source_uses_nothing_of_pywebview_that_needs_eval(self):
        source = Path(__file__).resolve().parents[2] / "src" / "quiltor"
        # A function of `expose` answers with `eval`; `dom` and `evaluate_js` run their script in it.
        refused = {"evaluate_js", "expose", "dom"}
        files = sorted(source.rglob("*.py"))
        self.assertGreater(len(files), 100)
        found = []
        for file in files:
            for node in ast.walk(ast.parse(file.read_text(encoding="utf-8"), str(file))):
                # An object handed over as `js_api` answers the page with `eval` too.
                if isinstance(node, ast.keyword) and node.arg == "js_api":
                    if ast.unparse(node.value) != "SealedApi()":
                        found.append(f"{file.relative_to(source).as_posix()} js_api")
                    continue
                name = getattr(node, "attr", getattr(node, "value", None))
                if isinstance(name, str) and name in refused:
                    line = getattr(node, "lineno", 0)
                    found.append(f"{file.relative_to(source).as_posix()}:{line} {name}")
        self.assertEqual(found, [])


class FixtureTests(PortCase):
    def test_the_host_reads_and_writes_the_messages_of_the_contract(self):
        def shape(value: Any) -> Any:
            if isinstance(value, dict):
                return {key: shape(item) for key, item in value.items()}
            return type(value).__name__

        self.assertEqual(FIXTURE["name"], port.REQUEST_NAME)
        request = FIXTURE["request"]["request"]
        saved = FIXTURE["messages"]["answer"]["answer"]
        self.bridge.invoke.side_effect = lambda _request: saved
        key = self.key()
        self.receive({**FIXTURE["request"], "key": key})
        self.receive({**FIXTURE["request"], "key": "stale"})
        sent = {message["kind"]: message for message in self.messages(4)}
        self.assertEqual(shape(sent), shape(FIXTURE["messages"]))
        self.assertEqual(sent["accepted"], FIXTURE["messages"]["accepted"])
        self.assertEqual(sent["refused"]["answer"], FIXTURE["messages"]["refused"]["answer"])
        self.assertEqual(sent["answer"], FIXTURE["messages"]["answer"])
        self.bridge.invoke.assert_called_once_with(request)


if __name__ == "__main__":
    unittest.main()
