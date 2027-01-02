"""The desktop window's configuration and versioned native bridge."""

import ast
import base64
import errno
import io
import json
import os
import re
import socket
import stat
import threading
import unittest
import unittest.mock
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from typing import Any, ClassVar, cast
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.hosts.desktop import app, web_view
from quiltor.hosts.desktop.bridge import (
    BRIDGE_VERSION,
    BROWSER_OPEN,
    FILE_SAVE,
    SESSION_REOPEN,
    NativeBridge,
    api,
)
from quiltor.infrastructure.platform import system
from quiltor.modules.identity.service import LocalIdentity


def _local_identity() -> LocalIdentity:
    """The identity the desktop window runs with, minus the database."""
    return LocalIdentity(
        cast(Any, SimpleNamespace(local_owner_id="owner")), MagicMock(), MagicMock(), "T0KEN"
    )


REPO_ROOT = Path(__file__).resolve().parents[2]
APP_SOURCE = REPO_ROOT / "src" / "quiltor" / "hosts" / "desktop" / "app.py"
CONTRACTS_ROOT = REPO_ROOT / "contracts"
CONTRACT_MANIFEST = json.loads((CONTRACTS_ROOT / "manifest.json").read_text(encoding="utf-8"))
NATIVE_BRIDGE_CONTRACT = next(
    contract
    for contract in CONTRACT_MANIFEST["contracts"]
    if contract["name"] == "host.native-bridge"
)
BRIDGE_FIXTURES = {
    Path(fixture["path"]).name: CONTRACTS_ROOT / fixture["path"]
    for fixture in NATIVE_BRIDGE_CONTRACT["fixtures"]
}


def _fixture(name: str) -> dict[str, Any]:
    return json.loads(BRIDGE_FIXTURES[name].read_text(encoding="utf-8"))


def _main_function() -> ast.FunctionDef:
    tree = ast.parse(APP_SOURCE.read_text(encoding="utf-8"), filename=str(APP_SOURCE))
    return next(
        node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == "main"
    )


class PywebviewDownloadTests(unittest.TestCase):
    def test_pywebview_downloads_stay_off(self):
        webview = SimpleNamespace(settings={"ALLOW_DOWNLOADS": True})
        app.keep_pywebview_downloads_off(webview)
        self.assertIs(webview.settings["ALLOW_DOWNLOADS"], False)

    def test_other_settings_are_left_alone(self):
        webview = SimpleNamespace(
            settings={
                "ALLOW_DOWNLOADS": True,
                "ALLOW_FILE_URLS": True,
                "OPEN_EXTERNAL_LINKS_IN_BROWSER": True,
            }
        )
        app.keep_pywebview_downloads_off(webview)
        self.assertTrue(webview.settings["ALLOW_FILE_URLS"])
        self.assertTrue(webview.settings["OPEN_EXTERNAL_LINKS_IN_BROWSER"])
        self.assertEqual(len(webview.settings), 3)

    def test_a_local_file_in_the_window_reads_no_other(self):
        """F-277s10-2: pywebview's default would let it."""
        webview = SimpleNamespace(settings={"ALLOW_FILE_URLS": True})
        app.keep_local_files_closed(webview)
        self.assertEqual(webview.settings, {"ALLOW_FILE_URLS": False})

    def test_main_sets_both_before_the_window_is_made(self):
        calls = [
            ast.unparse(node.func)
            for node in sorted(
                (node for node in ast.walk(_main_function()) if isinstance(node, ast.Call)),
                key=lambda node: node.lineno,
            )
        ]
        made = calls.index("create_bridged_window")
        self.assertLess(calls.index("keep_pywebview_downloads_off"), made)
        self.assertLess(calls.index("keep_local_files_closed"), made)
        # Nothing has started yet when the author learns that there is no window.
        self.assertLess(calls.index("offer_missing_web_view"), calls.index("_start_server"))


class _Webview:
    """pywebview as far as the choice of its web view goes: `screens` is a lazy proxy, so reading
    the name does nothing and its use makes the choice. None: the choice fails."""

    def __init__(self, choice: str | None) -> None:
        self.renderer: str | None = None
        self._choice = choice
        self.screens = _Screens(self)


class _Screens:
    def __init__(self, webview: _Webview) -> None:
        self._webview = webview

    def __len__(self) -> int:
        if self._webview._choice is None:
            raise RuntimeError("no web view could be loaded")
        self._webview.renderer = self._webview._choice
        return 1


class MissingWebViewTests(unittest.TestCase):
    """F-277s10-1: a clear message instead of an empty window, with the way to WebView2."""

    def offered(self, renderer: str | None, *, ok: bool = True, windows: bool = True):
        with (
            patch.object(system, "WEB_VIEW_CAN_BE_MISSING", windows),
            patch.object(system, "ask_author", return_value=ok) as ask,
            patch.object(web_view.webbrowser, "open") as browser,
        ):
            return web_view.offer_missing_web_view(_Webview(renderer)), ask, browser

    def test_windows_without_webview2_offers_the_download(self):
        missing, ask, browser = self.offered("mshtml")
        self.assertTrue(missing)
        ask.assert_called_once_with("Quiltor", web_view.MISSING_WEB_VIEW)
        browser.assert_called_once_with(web_view.DOWNLOAD_PAGE)

    def test_cancel_opens_no_page_and_still_no_window(self):
        missing, _, browser = self.offered("mshtml", ok=False)
        self.assertTrue(missing)
        browser.assert_not_called()

    def test_with_webview2_or_on_another_system_nothing_is_said(self):
        # A choice that failed or that nobody knows never keeps the app from starting (F-277s11-1).
        for renderer, windows in (
            ("edgechromium", True),
            (None, True),
            ("cef", True),
            ("gtkwebkit2", False),
        ):
            with self.subTest(renderer=renderer):
                missing, ask, _ = self.offered(renderer, windows=windows)
                self.assertFalse(missing)
                ask.assert_not_called()

    def test_both_languages_name_what_is_missing(self):
        self.assertEqual(set(web_view.MISSING_WEB_VIEW), {"de", "en"})
        for text in web_view.MISSING_WEB_VIEW.values():
            self.assertIn("Microsoft Edge WebView2", text)

    def test_the_bridge_is_handed_to_the_window(self):
        # create_bridged_window attaches the bridge and opens its port (T-644, T-277);
        # test_desktop_bridge_page drives what it builds through pywebview.
        bridged = next(
            (
                node
                for node in ast.walk(_main_function())
                if isinstance(node, ast.Call)
                and isinstance(node.func, ast.Name)
                and node.func.id == "create_bridged_window"
            ),
            None,
        )
        self.assertIsNotNone(bridged, "main() never calls create_bridged_window()")
        assert bridged is not None
        self.assertEqual(ast.unparse(bridged.args[0]), "webview.create_window")
        self.assertEqual(ast.unparse(bridged.args[1]), "native_bridge")

    def test_main_hands_pywebview_no_js_api_of_its_own(self):
        keywords = [
            keyword.arg
            for node in ast.walk(_main_function())
            if isinstance(node, ast.Call)
            for keyword in node.keywords
        ]
        self.assertNotIn("js_api", keywords)


class NativeBridgeTests(unittest.TestCase):
    def setUp(self):
        self.directory = TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.home = Path(self.directory.name)
        self.capabilities = MagicMock()
        self.capabilities.is_available.return_value = True
        self.bridge = NativeBridge(self.capabilities, directory=self.home)
        self.bridge.attach(SimpleNamespace())
        self.asked: list[str] = []

    def _answer(self, target: Path | None):
        def choose(name: str):
            self.asked.append(name)
            return None if target is None else str(target)

        self.bridge.choose_path = choose

    def _save(self, name: str, data: bytes, request_id: str = "file-save-test"):
        return self.bridge.invoke(
            {
                "version": BRIDGE_VERSION,
                "id": request_id,
                "operation": FILE_SAVE,
                "payload": {
                    "name": name,
                    "content": base64.b64encode(data).decode("ascii"),
                    "encoding": "base64",
                },
            }
        )

    def test_runtime_constants_match_the_registered_schema(self):
        schema = json.loads(
            (CONTRACTS_ROOT / NATIVE_BRIDGE_CONTRACT["schema"]).read_text(encoding="utf-8")
        )
        request = schema["$defs"]["request"]

        self.assertEqual(NATIVE_BRIDGE_CONTRACT["version"], BRIDGE_VERSION)
        self.assertEqual(request["properties"]["version"]["const"], BRIDGE_VERSION)
        self.assertEqual(
            request["properties"]["operation"]["enum"], [FILE_SAVE, SESSION_REOPEN, BROWSER_OPEN]
        )
        self.assertEqual(set(request["required"]), {"version", "id", "operation", "payload"})

    def test_registered_request_and_success_fixtures_are_executable(self):
        request = _fixture("request.v1.json")
        target = self.home / request["payload"]["name"]
        self._answer(target)

        response = self.bridge.invoke(request)

        self.assertEqual(response, _fixture("success.v1.json"))
        self.assertEqual(target.read_bytes(), base64.b64decode(request["payload"]["content"]))

    def test_request_id_is_echoed_and_bytes_are_written(self):
        target = self.home / "Kapitel.md"
        self._answer(target)

        response = self._save("Kapitel.md", "# Kapitel\n\nGrüße\n".encode(), "correlation-42")

        self.assertEqual(response["version"], BRIDGE_VERSION)
        self.assertEqual(response["id"], "correlation-42")
        self.assertTrue(response["ok"])
        self.assertEqual(response["result"], {"status": "saved"})
        self.assertEqual(target.read_text(encoding="utf-8"), "# Kapitel\n\nGrüße\n")
        self.assertEqual(self.asked, ["Kapitel.md"])

    def test_binary_arrives_intact(self):
        target = self.home / "Buch.pdf"
        self._answer(target)
        payload = b"%PDF-1.7\n\x00\x01\xfe\xff binary \n%%EOF"

        response = self._save("Buch.pdf", payload)

        self.assertTrue(response["ok"])
        self.assertEqual(target.read_bytes(), payload)

    def test_cancelling_is_a_successful_native_outcome(self):
        self._answer(None)

        response = self._save("Kapitel.md", b"Text")

        self.assertTrue(response["ok"])
        self.assertEqual(response["result"], {"status": "cancelled"})
        self.assertNotIn("error", response)
        self.assertEqual(list(self.home.iterdir()), [])

    def test_a_failing_dialog_returns_a_structured_error(self):
        def explode(name: str):
            raise RuntimeError("private traceback detail")

        self.bridge.choose_path = explode
        response = self._save("Kapitel.md", b"Text", "dialog-7")

        self.assertEqual(response["id"], "dialog-7")
        self.assertEqual(response["error"]["code"], "file.dialog_failed")
        self.assertNotIn("private traceback detail", json.dumps(response))

    def test_a_weird_dialog_value_never_reaches_path_or_javascript(self):
        # Deliberately the wrong shape: a dict where the dialog returns a path or None.
        cast(Any, self.bridge).choose_path = lambda _name: {"path": "C:/private/book.md"}

        response = self._save("Kapitel.md", b"Text", "weird-dialog")

        self.assertEqual(response["id"], "weird-dialog")
        self.assertEqual(response["error"]["code"], "file.dialog_failed")
        self.assertNotIn("path", json.dumps(response))

    def test_unwritable_location_matches_registered_error_fixture(self):
        self._answer(self.home / "missing-folder" / "Kapitel.md")
        fixture = _fixture("error.v1.json")

        response = self._save("Kapitel.md", b"Text", fixture["id"])

        self.assertEqual(response, fixture)

    def test_a_write_failing_midway_leaves_the_previous_export_intact(self):
        target = self.home / "Buch.pdf"
        target.write_bytes(b"previous complete export")
        self._answer(target)
        real_open = io.open

        listings: list[list[str]] = []
        home = self.home

        class FullDisk(io.RawIOBase):
            # Takes half of the first write, then reports a full disk.
            def __init__(self, raw):
                self._raw = raw

            def writable(self):
                return True

            def write(self, data):
                # The temporary file lies beside the target: the replace is a rename in one
                # folder, also when the target is on another volume (F-294s3-1).
                listings.append(sorted(path.name for path in home.iterdir()))
                self._raw.write(bytes(data[: len(data) // 2]))
                self._raw.flush()
                raise OSError(errno.ENOSPC, "No space left on device")

            def fileno(self):
                return self._raw.fileno()

            def close(self):
                self._raw.close()
                super().close()

        def failing_open(file, mode="r", *args, **kwargs):
            stream = real_open(file, mode, *args, **kwargs)
            return FullDisk(stream) if "w" in mode else stream

        with patch("io.open", failing_open):
            response = self._save("Buch.pdf", b"new export " * 64, "disk-full")

        self.assertEqual(response["error"]["code"], "file.write_failed")
        self.assertEqual(target.read_bytes(), b"previous complete export")
        self.assertEqual(sorted(path.name for path in self.home.iterdir()), ["Buch.pdf"])
        [during] = listings
        self.assertEqual(len(during), 2, during)
        self.assertIn("Buch.pdf", during)
        self.assertRegex(during[0], r"^\.qt-[0-9a-f]{16}$")

    def _umask(self, mask: int) -> None:
        self.addCleanup(os.umask, os.umask(mask))

    @unittest.skipIf(system.os_name() == "windows", "Windows has no permission bits")
    def test_a_new_export_gets_the_permissions_of_an_ordinary_write(self):
        self._umask(0o022)
        target = self.home / "Buch.pdf"
        self._answer(target)

        self._save("Buch.pdf", b"export")

        self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o644)

    @unittest.skipIf(system.os_name() == "windows", "Windows has no permission bits")
    def test_a_replaced_export_keeps_its_permissions(self):
        self._umask(0o022)
        target = self.home / "Buch.pdf"
        target.write_bytes(b"previous")
        target.chmod(0o664)
        self._answer(target)

        self._save("Buch.pdf", b"export")

        self.assertEqual(target.read_bytes(), b"export")
        self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o664)

    @unittest.skipUnless(hasattr(os, "fchmod"), "this system sets no mode on a descriptor")
    def test_a_file_system_that_refuses_the_permissions_still_gets_the_export(self):
        self._umask(0o022)
        target = self.home / "Buch.pdf"
        target.write_bytes(b"previous")
        self._answer(target)

        with patch("os.fchmod", side_effect=PermissionError(errno.EPERM, "Not permitted")):
            response = self._save("Buch.pdf", b"export")

        self.assertEqual(response["result"], {"status": "saved"})
        self.assertEqual(target.read_bytes(), b"export")
        # The temporary file was made owner-only; a refused mode leaves it so, never wider.
        self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o600)

    def test_a_failed_replace_leaves_no_temporary_file(self):
        """The real os.replace and os.unlink of every system: only the folder is changed under
        the export, after the content is synced, so that the rename meets a folder."""
        target = self.home / "Buch.pdf"
        target.write_bytes(b"previous")
        self._answer(target)
        real_fsync = os.fsync

        def fsync_then_swap(handle):
            real_fsync(handle)
            if target.is_file():
                target.unlink()
                target.mkdir()
                (target / "inside.txt").write_bytes(b"kept")

        with patch("os.fsync", fsync_then_swap):
            response = self._save("Buch.pdf", b"export")

        self.assertEqual(response["error"]["code"], "file.write_failed")
        self.assertEqual(sorted(path.name for path in self.home.iterdir()), ["Buch.pdf"])
        self.assertEqual((target / "inside.txt").read_bytes(), b"kept")

    def test_a_link_loop_answers_as_a_failed_write(self):
        try:
            os.symlink("b.pdf", self.home / "a.pdf")
            os.symlink("a.pdf", self.home / "b.pdf")
        except (OSError, NotImplementedError) as error:
            self.skipTest(f"this system makes no link here: {error}")
        self._answer(self.home / "a.pdf")

        response = self._save("a.pdf", b"export")

        self.assertEqual(response["error"]["code"], "file.write_failed")
        self.assertEqual(sorted(path.name for path in self.home.iterdir()), ["a.pdf", "b.pdf"])

    @unittest.skipUnless(hasattr(os, "geteuid"), "links are followed only where owners are named")
    def test_an_export_through_an_own_link_keeps_the_link_and_the_chosen_folder(self):
        real = self.home / "real"
        real.mkdir()
        (real / "Buch.pdf").write_bytes(b"previous")
        chosen = self.home / "Buch.pdf"
        try:
            os.symlink("real/Buch.pdf", chosen)
        except (OSError, NotImplementedError) as error:
            self.skipTest(f"this system makes no link here: {error}")
        self._answer(chosen)

        response = self._save("Buch.pdf", b"export")

        self.assertEqual(response["result"], {"status": "saved"})
        self.assertEqual(os.readlink(chosen), "real/Buch.pdf")
        self.assertEqual((real / "Buch.pdf").read_bytes(), b"export")
        self.assertEqual(self.bridge._directory, self.home)

    def test_the_longest_file_name_can_be_exported(self):
        target = self.home / ("a" * 251 + ".pdf")
        try:
            target.write_bytes(b"previous")
        except OSError as error:
            self.skipTest(f"this file system refuses the name itself: {error}")
        self._answer(target)

        response = self._save(target.name, b"export")

        self.assertEqual(response["result"], {"status": "saved"})
        self.assertEqual(target.read_bytes(), b"export")

    def test_broken_base64_is_rejected(self):
        target = self.home / "Buch.pdf"
        self._answer(target)
        response = self.bridge.invoke(
            {
                "version": 1,
                "id": "decode-1",
                "operation": "file.save",
                "payload": {
                    "name": "Buch.pdf",
                    "content": "not base64 at all!!",
                    "encoding": "base64",
                },
            }
        )

        self.assertEqual(response["error"]["code"], "file.decode_failed")
        self.assertFalse(target.exists())

    def test_without_a_window_it_reports_a_retryable_not_ready_error(self):
        bridge = NativeBridge(self.capabilities, directory=self.home)
        response = bridge.invoke(_fixture("request.v1.json"))

        self.assertEqual(response["error"]["code"], "native_bridge.not_ready")
        self.assertTrue(response["error"]["retryable"])

    def test_file_save_is_denied_when_effective_capability_is_unavailable(self):
        self.capabilities.is_available.return_value = False
        target = self.home / "denied.md"
        self._answer(target)

        response = self._save("denied.md", b"secret")

        self.assertEqual(response["error"]["code"], "native_bridge.capability_unavailable")
        self.assertFalse(target.exists())
        self.assertEqual(self.asked, [])

    def test_unsupported_version_is_correlated(self):
        request = {**_fixture("request.v1.json"), "version": 2, "id": "future-client"}

        response = self.bridge.invoke(request)

        self.assertEqual(response["version"], BRIDGE_VERSION)
        self.assertEqual(response["id"], "future-client")
        self.assertEqual(response["error"]["code"], "native_bridge.unsupported_version")
        self.assertEqual(response["error"]["params"], {"supported": BRIDGE_VERSION})

    def test_unknown_operation_and_malformed_payload_are_structured(self):
        request = _fixture("request.v1.json")
        unsupported = self.bridge.invoke({**request, "operation": "window.destroy"})
        malformed = self.bridge.invoke({**request, "payload": {"name": "Kapitel.md"}})

        self.assertEqual(unsupported["error"]["code"], "native_bridge.unsupported_operation")
        self.assertEqual(malformed["error"]["code"], "file.invalid_payload")

    ORIGIN = "http://127.0.0.1:8843"

    def _reopen(self, bridge: NativeBridge, payload: Any = None, **request: Any):
        return bridge.invoke(
            {
                **_fixture("session-reopen-request.v1.json"),
                "payload": {} if payload is None else payload,
                **request,
            }
        )

    def _home_bridge(self, open_code=lambda: "code", **keywords: Any):
        """A bridge with its window."""
        bridge = NativeBridge(
            self.capabilities, open_code=open_code, origin=self.ORIGIN, **keywords
        )
        bridge.attach(SimpleNamespace())
        return bridge

    def test_a_window_without_a_session_gets_a_fresh_open_code(self):
        # T-460: the sign-in button of a window whose cookie is gone asks for this.
        issued = iter(["first-code", "second-code"])
        bridge = self._home_bridge(open_code=lambda: next(issued))

        first = self._reopen(bridge)
        second = self._reopen(bridge)

        self.assertEqual(
            first, _fixture("session-reopen-success.v1.json") | {"result": {"code": "first-code"}}
        )
        self.assertEqual(second["result"], {"code": "second-code"})

    def test_session_reopen_refuses_a_payload_that_is_not_an_empty_object(self):
        bridge = self._home_bridge()

        for payload in ({"code": "x"}, [], "", 0, False):
            with self.subTest(payload=payload):
                response = bridge.invoke(
                    {**_fixture("session-reopen-request.v1.json"), "payload": payload}
                )
                self.assertEqual(response["error"]["code"], "session.invalid_payload")
        missing = _fixture("session-reopen-request.v1.json")
        del missing["payload"]
        self.assertEqual(bridge.invoke(missing)["error"]["code"], "native_bridge.invalid_request")
        self.assertEqual(
            bridge.invoke({**missing, "payload": None})["error"]["code"], "session.invalid_payload"
        )

    def test_session_reopen_has_its_own_version_check(self):
        response = self._reopen(self._home_bridge(), version=2)

        self.assertEqual(response["error"]["code"], "native_bridge.unsupported_version")
        self.assertEqual(response["id"], _fixture("session-reopen-request.v1.json")["id"])

    def test_session_reopen_without_a_source_of_codes_is_unavailable(self):
        for bridge in (
            NativeBridge(self.capabilities, origin=self.ORIGIN),
            NativeBridge(self.capabilities, open_code=lambda: "", origin=self.ORIGIN),
            NativeBridge(self.capabilities, open_code=lambda: "code"),
        ):
            bridge.attach(SimpleNamespace())
            self.assertEqual(
                self._reopen(bridge)["error"]["code"], "native_bridge.capability_unavailable"
            )

    def test_session_reopen_waits_for_the_window(self):
        bridge = NativeBridge(self.capabilities, open_code=lambda: "code", origin=self.ORIGIN)

        response = self._reopen(bridge)

        self.assertEqual(response["error"]["code"], "native_bridge.not_ready")
        self.assertTrue(response["error"]["retryable"])

    def test_the_bridge_of_the_window_is_built_from_the_running_identity(self):
        # F-460-1: what main() passes, pinned by what it calls; the code itself is proven below
        # with the real identity, and the whole way in the window smoke (tests/desktop).
        create = next(
            node
            for node in ast.walk(_main_function())
            if isinstance(node, ast.Call)
            and isinstance(node.func, ast.Name)
            and node.func.id == "NativeBridge"
        )
        given = {keyword.arg: ast.unparse(keyword.value) for keyword in create.keywords}
        self.assertEqual(given["open_code"], "bridge_open_code(web_application.identity)")
        self.assertEqual(given["origin"], "bridge_origin(port)")

    def test_the_open_code_of_the_bridge_is_one_the_identity_will_redeem_once(self):
        identity = _local_identity()
        source = app.bridge_open_code(identity)

        assert source is not None
        code = source()

        self.assertNotEqual(code, identity.token, "the process token must not leave the process")
        self.assertTrue(code)
        self.assertTrue(identity._redeem_open_code(code))
        self.assertFalse(identity._redeem_open_code(code))
        self.assertNotEqual(source(), code)

    def test_an_identity_without_codes_gives_the_bridge_none(self):
        self.assertIsNone(app.bridge_open_code(SimpleNamespace()))

    def test_the_origin_is_the_loopback_page_of_the_chosen_port(self):
        self.assertEqual(app.bridge_origin(8843), self.ORIGIN)
        self.assertTrue(app.owner_url(8843, SimpleNamespace()).startswith(f"{self.ORIGIN}/"))

    def test_the_next_export_starts_where_the_last_one_landed(self):
        folder = self.home / "Manuskripte"
        folder.mkdir()
        self._answer(folder / "Kapitel.md")
        self._save("Kapitel.md", b"Text")
        self.assertEqual(self.bridge._directory, folder)

    def test_the_bridge_marks_everything_but_invoke_as_host_plumbing(self):
        # A second line only: pywebview never sees the bridge (T-644). What the page reaches is
        # proven in test_desktop_bridge_page.
        exposed = [
            name
            for name in dir(self.bridge)
            if not name.startswith("_")
            and getattr(getattr(self.bridge, name), "_serializable", True)
        ]
        self.assertEqual(exposed, ["invoke"])


HOME = "http://127.0.0.1:8000"
# Probe addresses, not an envelope: the file is no registered fixture of the contract.
ADDRESSES = json.loads(
    (CONTRACTS_ROOT / "fixtures" / "native-bridge" / "browser-open-addresses.v1.json").read_text(
        encoding="utf-8"
    )
)


class BrowserOpenTests(unittest.TestCase):
    def setUp(self):
        self.bridge = self._bridge()
        patcher = unittest.mock.patch("quiltor.hosts.desktop.bridge.api.webbrowser.open")
        self.opened = patcher.start()
        self.opened.return_value = True
        self.addCleanup(patcher.stop)

    def _bridge(self, window: bool = True) -> NativeBridge:
        bridge = NativeBridge(MagicMock(), origin=HOME)
        if window:
            bridge.attach(SimpleNamespace())
        return bridge

    def _open(self, url: Any, request_id: str = "browser-open-test", bridge=None):
        return (bridge or self.bridge).invoke(
            {
                "version": BRIDGE_VERSION,
                "id": request_id,
                "operation": BROWSER_OPEN,
                "payload": {"url": url},
            }
        )

    def test_registered_fixtures_are_executable(self):
        request = _fixture("browser-open-request.v1.json")

        response = self.bridge.invoke(request)

        self.assertEqual(response, _fixture("browser-open-success.v1.json"))
        self.opened.assert_called_once_with(request["payload"]["url"])

    def test_the_schema_and_the_host_accept_and_refuse_the_same_addresses(self):
        schema = json.loads(
            (CONTRACTS_ROOT / NATIVE_BRIDGE_CONTRACT["schema"]).read_text(encoding="utf-8")
        )
        rule = schema["$defs"]["browserOpenPayload"]["properties"]["url"]
        self.assertEqual(api._ADDRESS.pattern, rule["pattern"])
        self.assertEqual(api._MAX_URL_LENGTH, rule["maxLength"])
        longest = "https://example.org/".ljust(rule["maxLength"], "a")
        probes = [(url, True) for url in (*ADDRESSES["accepted"], longest)]
        probes += [(url, False) for url in (*ADDRESSES["refused"], longest + "a")]
        for url, expected in probes:
            with self.subTest(url=ascii(url[:80])):
                # fullmatch: ECMAScript's "$" does not match before a final line break.
                by_schema = (
                    rule["minLength"] <= len(url) <= rule["maxLength"]
                    and re.fullmatch(rule["pattern"], url) is not None
                )
                self.opened.reset_mock()
                response = self._open(url, bridge=self._bridge())
                self.assertEqual(by_schema, expected, "the schema's verdict")
                if expected:
                    self.assertEqual(response.get("result"), {"status": "opened"})
                    self.opened.assert_called_once_with(url)
                else:
                    self.assertEqual(
                        response.get("error"),
                        {"code": "native_bridge.invalid_request", "retryable": False},
                    )
                    self.assertEqual(response["id"], "browser-open-test")
                    self.opened.assert_not_called()

    def test_something_that_is_no_text_is_refused(self):
        for url in (42, None, ["https://example.org/"]):
            response = self._open(url)
            self.assertEqual(response["error"]["code"], "native_bridge.invalid_request")
        self.opened.assert_not_called()

    def test_nothing_is_opened_while_there_is_no_window(self):
        response = self._open("https://quiltor.app/", bridge=self._bridge(window=False))

        self.assertEqual(
            response.get("error"), {"code": "native_bridge.not_ready", "retryable": True}
        )
        self.opened.assert_not_called()

    def _clock(self) -> list[float]:
        clock = [100.0]
        patcher = unittest.mock.patch.object(api.time, "monotonic", lambda: clock[0])
        patcher.start()
        self.addCleanup(patcher.stop)
        return clock

    def test_a_double_click_passes_and_a_loop_is_stopped(self):
        self._clock()

        first, second = (self._open("https://quiltor.app/") for _ in range(2))
        flood = [self._open("https://quiltor.app/") for _ in range(50)]

        for response in (first, second):
            self.assertEqual(response.get("result"), {"status": "opened"})
        for response in flood:
            self.assertEqual(
                response.get("error"), {"code": "native_bridge.rate_limited", "retryable": True}
            )
        self.assertEqual(self.opened.call_count, 2)

    def test_each_start_leaves_the_limit_five_seconds_after_itself(self):
        clock = self._clock()
        answers = []
        for at in (0.0, 4.0, 4.5, 4.9, 5.0, 5.1, 9.0):
            clock[0] = 100.0 + at
            response = self._open("https://quiltor.app/")
            answers.append((at, response["ok"]))

        # A refused start counts for nothing, and the window runs from each start, not the last.
        self.assertEqual(
            answers,
            [
                (0.0, True),
                (4.0, True),
                (4.5, False),
                (4.9, False),
                (5.0, True),
                (5.1, False),
                (9.0, True),
            ],
        )

    def test_a_call_before_there_is_a_window_uses_up_no_start(self):
        self._clock()
        bridge = NativeBridge(MagicMock(), origin=HOME)
        refused = [self._open("https://quiltor.app/", bridge=bridge) for _ in range(4)]
        bridge.attach(SimpleNamespace())

        opened = [self._open("https://quiltor.app/", bridge=bridge) for _ in range(2)]

        self.assertEqual([response["ok"] for response in refused], [False] * 4)
        for response in opened:
            self.assertEqual(response.get("result"), {"status": "opened"})

    def test_a_malformed_payload_is_rejected(self):
        request = _fixture("browser-open-request.v1.json")
        for payload in ({}, {"url": "https://a.b/", "extra": 1}, "https://a.b/", None):
            response = self.bridge.invoke({**request, "payload": payload})
            self.assertEqual(response["error"]["code"], "native_bridge.invalid_request")
        self.opened.assert_not_called()

    def test_a_launcher_that_reports_failure_is_an_error_not_opened(self):
        self.opened.return_value = False
        response = self._open("https://quiltor.app/")
        self.assertFalse(response["ok"])
        self.assertEqual(
            response["error"], {"code": "native_bridge.internal_error", "retryable": True}
        )

    def test_a_launcher_that_outlives_the_wait_counts_as_opened(self):
        entered, release = threading.Event(), threading.Event()

        def slow(url):
            entered.set()
            return release.wait(5)

        self.opened.side_effect = slow
        with unittest.mock.patch("quiltor.hosts.desktop.bridge.api._OPEN_TIMEOUT_SECONDS", 0.05):
            response = self._open("https://quiltor.app/")
        # The stand-in stays until the launcher thread is through it: a thread that started
        # late must never find the real webbrowser.open back in place.
        inside = entered.wait(30)
        release.set()
        for worker in threading.enumerate():
            if worker.name == "quiltor-browser-open":
                worker.join(30)
                self.assertFalse(worker.is_alive())

        self.assertTrue(inside)
        self.assertEqual(response["result"], {"status": "opened"})

    def test_a_launcher_that_raises_is_an_error(self):
        self.opened.side_effect = OSError("no browser")
        self.assertEqual(
            self._open("https://quiltor.app/")["error"]["code"], "native_bridge.internal_error"
        )

    def test_the_address_is_neither_logged_nor_echoed(self):
        address = "https://quiltor.app/login?state=secret-state"
        answers = []
        with self.assertNoLogs(level="DEBUG"):
            answers.append(self._open(address))
            self.opened.return_value = False
            answers.append(self._open(address))
            # The third on this bridge: over the limit.
            answers.append(self._open(address))
            answers.append(self._open(address, bridge=self._bridge(window=False)))
            self.opened.side_effect = OSError("no browser")
            answers.append(self._open(address, bridge=self._bridge()))
            answers.append(self._open("javascript:secret-state"))

        self.assertEqual(self.opened.call_count, 3)
        codes = [answer.get("error", {}).get("code", "opened") for answer in answers]
        self.assertEqual(
            codes,
            [
                "opened",
                "native_bridge.internal_error",
                "native_bridge.rate_limited",
                "native_bridge.not_ready",
                "native_bridge.internal_error",
                "native_bridge.invalid_request",
            ],
        )
        self.assertNotIn("secret-state", json.dumps(answers))


if __name__ == "__main__":
    unittest.main()


class _RecordingSocket:
    """A socket that binds wherever it is asked and remembers its options."""

    made: ClassVar[list["_RecordingSocket"]] = []

    def __init__(self, *_args) -> None:
        self.options: list[tuple[int, int, int]] = []
        self.port = 0
        _RecordingSocket.made.append(self)

    def __enter__(self):
        return self

    def __exit__(self, *_exc) -> None:
        return None

    def setsockopt(self, level, option, value) -> None:
        self.options.append((level, option, value))

    def bind(self, address) -> None:
        self.port = address[1]

    def getsockname(self):
        return ("127.0.0.1", self.port)


class UsualPortTests(unittest.TestCase):
    """T-458: the usual port is asked for the way the server binds it, or it looks taken."""

    def ask(self, os_name: str) -> list[tuple[int, int, int]]:
        _RecordingSocket.made = []
        with (
            patch.object(app.os, "name", os_name),
            patch.object(app.socket, "socket", _RecordingSocket),
        ):
            self.assertEqual(app._free_port(), app.DEFAULT_PORT)
        return _RecordingSocket.made[0].options

    def test_posix_asks_beside_the_last_windows_connections(self):
        reuse = (socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.assertEqual(self.ask("posix"), [reuse])

    def test_windows_does_not_share_the_port(self):
        self.assertEqual(self.ask("nt"), [])

    def test_it_matches_how_the_server_binds(self):
        from quiltor.hosts.web.server import Server

        self.assertEqual(Server.allow_reuse_address, os.name != "nt")

    @unittest.skipIf(os.name == "nt", "TIME_WAIT beside a bind is a POSIX matter")
    def test_a_port_with_connections_in_time_wait_is_still_the_usual_one(self):
        """The server ends the connection first, as Quiltor's does, and so keeps TIME_WAIT."""
        server = socket.socket()
        server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        server.bind(("127.0.0.1", 0))
        server.listen()
        port = server.getsockname()[1]
        client = socket.create_connection(("127.0.0.1", port))
        accepted, _ = server.accept()
        accepted.close()
        client.recv(1)
        client.close()
        server.close()
        self.assertEqual(app._free_port(port), port)


class _SystemPorts:
    """Stands in for the system: names the given ports in turn when asked for port 0."""

    def __init__(self, *named: int, taken: tuple[int, ...] = ()) -> None:
        self.named = list(named)
        self.taken = taken
        self.held: set[int] = set()
        self.held_at_request: list[set[int]] = []
        self.sockets = 0
        self.closed = 0

    def socket(self, *_args) -> "_SystemPortSocket":
        self.sockets += 1
        return _SystemPortSocket(self)


class _SystemPortSocket:
    def __init__(self, system: _SystemPorts) -> None:
        self.system = system
        self.port = 0

    def __enter__(self):
        return self

    def __exit__(self, *_exc) -> None:
        self.system.closed += 1
        self.system.held.discard(self.port)

    def setsockopt(self, *_args) -> None:
        return None

    def bind(self, address) -> None:
        port = address[1]
        if port in self.system.taken:
            raise OSError("in use")
        if port == 0:
            self.system.held_at_request.append(set(self.system.held))
            port = self.system.named.pop(0)
        self.port = port
        self.system.held.add(port)

    def getsockname(self):
        return ("127.0.0.1", self.port)


class BlockedPortTests(unittest.TestCase):
    """T-509: a port the Fetch standard blocks never reaches the window."""

    def ask(self, system: _SystemPorts, *preferred: int) -> int:
        with patch.object(app.socket, "socket", system.socket):
            return app._free_port(*preferred)

    def test_a_blocked_port_is_passed_over_when_the_usual_one_is_taken(self):
        system = _SystemPorts(10080, 50123, taken=(app.DEFAULT_PORT,))
        self.assertEqual(self.ask(system), 50123)
        self.assertEqual(system.closed, system.sockets)

    def test_a_blocked_port_is_passed_over_on_a_retry(self):
        system = _SystemPorts(10080, 50123)
        self.assertEqual(self.ask(system, 0), 50123)
        self.assertEqual(system.closed, system.sockets)

    def test_rejected_ports_stay_bound_until_another_is_found(self):
        system = _SystemPorts(6668, 6669, 50123)
        self.assertEqual(self.ask(system, 0), 50123)
        self.assertEqual(system.held_at_request, [set(), {6668}, {6668, 6669}])
        self.assertEqual(system.held, set())

    def test_the_search_ends_with_an_error_and_every_probe_closed(self):
        blocked = sorted(app.BLOCKED_PORTS)
        system = _SystemPorts(*blocked, taken=(app.DEFAULT_PORT,))
        with self.assertRaisesRegex(RuntimeError, "Could not find a free local port"):
            self.ask(system)
        self.assertEqual(len(system.held_at_request), app.FREE_PORT_PROBES)
        self.assertEqual(system.closed, system.sockets)
        self.assertEqual(system.held, set())

    def test_the_usual_port_is_not_blocked(self):
        self.assertNotIn(app.DEFAULT_PORT, app.BLOCKED_PORTS)
