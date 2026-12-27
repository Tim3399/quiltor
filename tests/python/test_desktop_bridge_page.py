"""The desktop page reaches the native bridge through the port only (T-644, F-278s2-1, T-277).

pywebview resolves a call from the page by exact name among the exposed functions, or else as a
dotted attribute path on ``js_api``, private names included. These tests drive pywebview's own
dispatcher, ``webview.util.js_bridge_call`` of the locked version, with a real
``webview.window.Window`` that is never shown. Stand-ins record every native effect; no window,
dialog, browser or command is started.

Without pywebview (the backend suite in CI installs no desktop extra) the dispatcher tests skip
and the sealed ``js_api`` is still checked on its own. The step "Desktop bridge dispatcher" of
Core on macOS and Windows runs this module after it has installed the locked desktop packages,
with QUILTOR_TEST_REQUIRE_PYWEBVIEW=1: there a missing pywebview fails instead of skipping
(workflow_contract.py holds the step).
"""

from __future__ import annotations

import base64
import importlib.util
import json
import os
import re
import time
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.hosts.desktop.bridge import (
    BRIDGE_VERSION,
    BROWSER_OPEN,
    FILE_SAVE,
    NativeBridge,
)
from quiltor.hosts.desktop.bridge.messages import take_message
from quiltor.hosts.desktop.bridge.page import (
    SealedApi,
    create_bridged_window,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
SCHEMA = json.loads(
    (REPO_ROOT / "contracts" / "native-bridge" / "v1.schema.json").read_text(encoding="utf-8")
)
HAS_PYWEBVIEW = importlib.util.find_spec("webview") is not None
# Set by the CI step that runs this module with the locked desktop packages: no skip there.
REQUIRE_PYWEBVIEW = os.environ.get("QUILTOR_TEST_REQUIRE_PYWEBVIEW") == "1"
NO_PYWEBVIEW = (
    "pywebview is not installed (desktop extra): install a desktop lock from "
    "distribution/desktop/*/direct/requirements.lock, as the CI step does"
)
ORIGIN = "http://127.0.0.1:8000"

# Names a page could call; none of them is there. The first group is
# the reviewer's probe (F-278s2-1): attribute paths through the bridge to the GUI module.
REFUSED_NAMES = (
    "_window.gui.os.system",
    "_window.gui.os.getcwd",
    "_window.gui.webbrowser.open",
    "_window.evaluate_js",
    "_window.load_url",
    "_window.destroy",
    "_window.create_file_dialog",
    "_window",
    "_open_code",
    "_save_file",
    "_open_browser",
    "_directory",
    "_capabilities",
    "attach",
    "choose_path",
    "invoke.__globals__.clear",
    "invoke.__call__",
    "__class__",
    "__class__.__name__",
    "__class__.__init__",
    "__dict__",
    "__init__",
    "__getattribute__",
    "__reduce_ex__",
    "__dir__",
    "invoke",
    "Invoke",
    "invoke ",
    ".invoke",
    "invoke.",
    "",
)


# One successful request per contract operation, and what it must answer. The loop over the
# schema fails for an operation without an entry. `session.reopen` (T-460) needs a bridge that has
# an open code.
SUCCESS_CASES: dict[str, dict[str, Any]] = {
    "file.save": {
        "bridge": {},
        "payload": {
            "name": "Kapitel.md",
            "content": base64.b64encode(b"# Kapitel\n").decode("ascii"),
            "encoding": "base64",
        },
        "result": {"status": "saved"},
    },
    "session.reopen": {
        "bridge": {"open_code": lambda: "open-code-1"},
        "payload": {},
        "result": {"code": "open-code-1"},
    },
    "browser.open": {
        "bridge": {},
        "payload": {"url": "https://login.example.test/authorize"},
        "result": {"status": "opened"},
    },
}


def _schema_operations() -> set[str]:
    operation = SCHEMA["$defs"]["request"]["properties"]["operation"]
    return {operation["const"]} if "const" in operation else set(operation["enum"])


class _Inline:
    """pywebview's Thread, run in place so every effect has happened when the call returns."""

    def __init__(self, target, args=(), kwargs=None, **_ignored):
        self._target = target
        self._args = args
        self._kwargs = kwargs or {}

    def start(self) -> None:
        self._target(*self._args, **self._kwargs)


class SealedApiTests(unittest.TestCase):
    """What pywebview's attribute walk finds on the window's js_api: nothing."""

    def test_no_name_resolves_on_the_sealed_api(self):
        sealed = SealedApi()
        for name in REFUSED_NAMES:
            first = name.split(".")[0]
            with self.subTest(name=name):
                self.assertIsNone(getattr(sealed, first, None))

    def test_the_sealed_api_lists_nothing(self):
        self.assertEqual(dir(SealedApi()), [])


class RequiredPywebviewTests(unittest.TestCase):
    def test_the_ci_step_has_pywebview(self):
        if REQUIRE_PYWEBVIEW:
            self.assertTrue(HAS_PYWEBVIEW, NO_PYWEBVIEW)


@unittest.skipUnless(HAS_PYWEBVIEW or REQUIRE_PYWEBVIEW, NO_PYWEBVIEW)
class ChoiceOfTheWebViewTests(unittest.TestCase):
    """F-277s11-1: the real pywebview makes its choice when the app asks, with a backend that only
    says its name."""

    def test_only_the_old_engine_counts_as_a_missing_web_view(self):
        import webview  # pyright: ignore[reportMissingImports] -- desktop extra

        from quiltor.hosts.desktop import web_view

        for renderer, missing in (("edgechromium", False), ("mshtml", True)):
            backend = SimpleNamespace(renderer=renderer, get_screens=lambda: [])
            with (
                self.subTest(renderer=renderer),
                patch.object(web_view.system, "WEB_VIEW_CAN_BE_MISSING", True),
                patch.object(web_view.system, "ask_author", return_value=False) as ask,
                patch.object(webview, "guilib", None),
                patch.object(webview, "renderer", None),
                patch.object(webview, "initialize", return_value=backend) as initialize,
            ):
                self.assertIs(web_view.offer_missing_web_view(webview), missing)
                self.assertEqual(webview.renderer, renderer)
                initialize.assert_called_once_with()
                self.assertEqual(ask.called, missing)


@unittest.skipUnless(HAS_PYWEBVIEW or REQUIRE_PYWEBVIEW, NO_PYWEBVIEW)
class PywebviewDispatcherTests(unittest.TestCase):
    """pywebview's js_bridge_call against the window that create_bridged_window builds."""

    def setUp(self):
        from webview import util  # pyright: ignore[reportMissingImports] -- desktop extra

        self.util = util
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name)
        self.effects: list[tuple[str, tuple[Any, ...]]] = []
        self.answers: list[str] = []
        self.events: list[str] = []
        thread = patch.object(util, "Thread", _Inline)
        thread.start()
        self.addCleanup(thread.stop)
        # What webview.start() sets; into any other web view the port sends nothing.
        renderer = patch("webview.renderer", "edgechromium")
        renderer.start()
        self.addCleanup(renderer.stop)
        self.bridge, self.window = self._bridged()

    def _bridged(self, **bridge_arguments: Any) -> tuple[NativeBridge, Any]:
        """A bridge and the window create_bridged_window builds for it, effects recorded."""
        from webview.window import Window  # pyright: ignore[reportMissingImports] -- desktop extra

        capabilities = MagicMock()
        capabilities.is_available.return_value = True
        bridge = NativeBridge(capabilities, directory=self.home, origin=ORIGIN, **bridge_arguments)

        def window_factory(*args: Any, **kwargs: Any) -> Any:
            return Window("master", *args, **kwargs)

        window = create_bridged_window(window_factory, bridge, "Quiltor", f"{ORIGIN}/")
        # What Window._initialize sets at webview.start(): the platform module, which imports
        # os and webbrowser at module level. Stand-ins record instead of acting.
        window.gui = SimpleNamespace(
            os=SimpleNamespace(system=self._record("os.system"), getcwd=self._record("os.getcwd")),
            webbrowser=SimpleNamespace(open=self._record("webbrowser.open")),
        )
        window.evaluate_js = lambda script, *a, **k: self.answers.append(script)
        window.run_js = lambda script: self.events.append(script) or "delivered"
        window.load_url = self._record("window.load_url")
        window.destroy = self._record("window.destroy")
        window.create_file_dialog = self._record("window.create_file_dialog")
        bridge.choose_path = self._record("bridge.choose_path")
        return bridge, window

    def _record(self, label: str):
        def stand_in(*args: Any, **_kwargs: Any) -> None:
            self.effects.append((label, args))

        return stand_in

    def _page_calls(self, name: str, params: Any, window: Any = None) -> None:
        self.util.js_bridge_call(window or self.window, name, params, "probe")

    def _asks(self, operation: str, payload: Any, window: Any = None) -> dict[str, Any]:
        """The answer to one request, sent as the client does: with the key of the last load."""
        window = window or self.window
        self.events.clear()
        window.events.loaded.set()
        key = self._heard(1)[0]["greeting"]["key"]
        request = {
            "version": BRIDGE_VERSION,
            "id": "op",
            "operation": operation,
            "payload": payload,
        }
        self._writes("quiltorRequest", {"key": key, "request": request}, window)
        accepted, answer = self._heard(3)[1:]
        self.assertEqual(accepted, {"kind": "accepted", "id": "op"})
        self.assertEqual((answer["kind"], answer["id"]), ("answer", "op"))
        self.assertEqual(self.answers, [], "the port must not need evaluate_js")
        return answer["answer"]

    def test_no_name_a_page_calls_runs_anything(self):
        for name in REFUSED_NAMES:
            self.effects.clear()
            self.answers.clear()
            with self.subTest(name=name):
                with self.assertLogs("pywebview", "ERROR") as logged:
                    self._page_calls(name, ["id -un"])
                self.assertEqual(
                    logged.output, [f"ERROR:pywebview:Function {name}() does not exist"]
                )
                self.assertEqual(self.effects, [], "a native stand-in ran")
                self.assertEqual(self.answers, [], "the page got an answer")

    def test_the_page_is_offered_no_function(self):
        scripts: list[str] = []
        self.window.run_js = scripts.append
        self.window.js_api_endpoint = None  # set by Window._initialize at webview.start()
        self.util.inject_pywebview("gtk", self.window)
        self.assertTrue(self.window.events.loaded.wait(10), "pywebview never finished its object")

        listed = [
            json.loads(match)
            for script in scripts
            for match in re.findall(r'\{"func": "[^"]*", "params": \[[^\]]*\]\}', script)
        ]
        self.assertTrue(scripts)
        self.assertEqual(listed, [])
        self.assertEqual(self.window._functions, {})
        self.assertIsInstance(self.window._js_api, SealedApi)
        self.assertIs(self.bridge._window, self.window)

    def test_every_contract_operation_succeeds_through_the_dispatcher(self):
        # No browser is started for browser.open.
        launcher = patch("quiltor.hosts.desktop.bridge.api.webbrowser.open", return_value=True)
        launcher.start()
        self.addCleanup(launcher.stop)
        for operation in sorted(_schema_operations()):
            with self.subTest(operation=operation):
                self.assertIn(operation, SUCCESS_CASES, "no successful request for this operation")
                case = SUCCESS_CASES[operation]
                bridge, window = self._bridged(**case["bridge"])
                bridge.choose_path = lambda name: str(self.home / name)
                self.assertEqual(
                    self._asks(operation, case["payload"], window),
                    {"version": BRIDGE_VERSION, "id": "op", "ok": True, "result": case["result"]},
                )

    def test_file_save_works_through_the_dispatcher(self):
        target = self.home / "Kapitel.md"

        def choose(name: str) -> str:
            self.effects.append(("bridge.choose_path", (name,)))
            return str(target)

        self.bridge.choose_path = choose
        answer = self._asks(FILE_SAVE, SUCCESS_CASES[FILE_SAVE]["payload"])

        self.assertEqual(answer["result"], {"status": "saved"})
        self.assertEqual(self.effects, [("bridge.choose_path", ("Kapitel.md",))])
        self.assertEqual(target.read_bytes(), b"# Kapitel\n")

    def test_browser_open_works_through_the_dispatcher(self):
        address = "https://login.example.test/authorize?a=b"
        with patch(
            "quiltor.hosts.desktop.bridge.api.webbrowser.open",
            side_effect=lambda url: not self.effects.append(("webbrowser", (url,))),
        ):
            answer = self._asks(BROWSER_OPEN, {"url": address})

        self.assertEqual(answer["result"], {"status": "opened"})
        self.assertEqual(self.effects, [("webbrowser", (address,))])

    def _heard(self, count: int) -> list[dict[str, Any]]:
        """What the port has sent to the page so far, once there are `count` messages."""
        deadline = time.monotonic() + 10
        while len(self.events) < count and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertGreaterEqual(len(self.events), count)
        details = [re.findall(r"detail: (\".*\") \}", script) for script in self.events]
        return [json.loads(json.loads(detail)) for (detail,) in details]

    def _writes(self, name: Any, value: Any, window: Any = None) -> None:
        self._page_calls("pywebviewStateUpdate", {"key": name, "value": value}, window)

    def test_the_port_carries_a_request_through_the_dispatcher(self):
        request = {"version": BRIDGE_VERSION, "id": "p", "operation": FILE_SAVE, "payload": {}}
        self._writes("quiltorRequest", {"key": "", "request": request})
        (refused,) = self._heard(1)
        self.assertEqual(refused["kind"], "refused")
        self._writes("quiltorRequest", {"key": refused["greeting"]["key"], "request": request})
        accepted, answer = self._heard(3)[1:]
        self.assertEqual(accepted, {"kind": "accepted", "id": "p"})
        self.assertEqual(answer["answer"]["error"]["code"], "file.invalid_payload")
        self.assertEqual(self.answers, [], "the port must not need evaluate_js")

    def test_a_message_that_cannot_be_read_raises_nothing_and_the_next_one_arrives(self):
        """T-277-F4: on macOS an error here ends the app, whatever document sent the message."""

        def message(name: str, params: Any = None) -> str:
            return json.dumps({"funcName": name, "params": params, "id": "1"})

        for text in (
            None,
            {"funcName": "invoke"},
            "",
            "no JSON",
            "[]",
            "{}",
            "[" * 100_000,
            '{"funcName": 5}',
            message("pywebviewStateUpdate", {}),
            message("pywebviewStateUpdate"),
            message("pywebviewStateDelete", 5),
            message("pywebviewEventHandler", {"event": {}}),
            message("pywebviewAsyncCallback", "no JSON"),
            message("pywebviewMoveWindow", "x"),
        ):
            with self.subTest(text=str(text)[:60]):
                with self.assertLogs("quiltor.hosts.desktop.bridge.messages", "WARNING") as logged:
                    take_message(self.window, text)
                self.assertNotIn("JSON", logged.output[0].replace("JSONDecodeError", ""))
        request = {"version": BRIDGE_VERSION, "id": "p", "operation": FILE_SAVE, "payload": {}}
        value = {"key": "", "request": request}
        take_message(
            self.window, message("pywebviewStateUpdate", {"key": "quiltorRequest", "value": value})
        )
        self.assertEqual(self._heard(1)[0]["kind"], "refused")

    def test_the_window_takes_its_messages_through_the_reader_that_never_raises(self):
        from quiltor.hosts.desktop.bridge import page

        with patch.object(page.system, "take_page_messages") as replaced:
            _, window = self._bridged()
        ((given, take), _) = replaced.call_args
        self.assertIs(given, window)
        with self.assertLogs("quiltor.hosts.desktop.bridge.messages", "WARNING"):
            take("{}")

    def test_a_document_changes_nothing_else_about_the_port(self):
        state = self.window.state
        kind, fields = type(state), dict(vars(state))
        hostile = (
            "_State__window",
            "_State__event_handlers",
            "_receive",
            "__class__",
            "__dict__",
            "__setattr__",
            "_window",
            "quiltorRequest ",
            "__pywebviewHaltUpdate__quiltorRequest",
            "",
            5,
            None,
        )
        for name in hostile:
            with self.subTest(name=name):
                self._writes(name, "';window.__marker=1;'")
                if isinstance(name, str):
                    self._page_calls("pywebviewStateDelete", name)
        self._page_calls("pywebviewStateDelete", "quiltorRequest")
        self.assertIs(self.window.state, state)
        self.assertIs(type(state), kind)
        self.assertEqual(vars(state), fields)
        self.assertEqual((dict(state), json.dumps(state)), ({}, "{}"))
        self.assertEqual((self.effects, self.answers, self.events), ([], [], []))
        # And the key still counts.
        request = {"version": BRIDGE_VERSION, "id": "p", "operation": FILE_SAVE, "payload": {}}
        self._writes("quiltorRequest", {"key": "guessed", "request": request})
        self.assertEqual(self._heard(1)[0]["kind"], "refused")
        self.assertEqual(self.effects, [])

    def test_what_a_document_stored_is_not_written_into_the_next_page(self):
        self._writes("note", "';window.__marker=1;'")
        self.window.js_api_endpoint = None  # set by Window._initialize at webview.start()
        script, _finish = self.util.load_js_files(self.window, "gtk")
        self.assertIn("var initialState = '{}'", script)
        self.assertNotIn("__marker", script)

    def test_every_load_greets_the_page(self):
        for _load in range(2):
            self.window.events.loaded.set()
        greetings = [message["greeting"] for message in self._heard(2)]
        self.assertEqual(len({greeting["key"] for greeting in greetings}), 2)

    def test_an_unknown_operation_is_answered_with_a_structured_refusal(self):
        answer = self._asks("shell.run", {})
        self.assertEqual(answer["error"]["code"], "native_bridge.unsupported_operation")
        self.assertEqual(self.effects, [])


if __name__ == "__main__":
    unittest.main()
