"""The desktop window's configuration and versioned native bridge."""

import ast
import base64
import errno
import io
import json
import os
import socket
import stat
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from typing import Any, ClassVar, cast
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.hosts.desktop import app
from quiltor.hosts.desktop.bridge import (
    BRIDGE_VERSION,
    FILE_SAVE,
    INVOKE,
    SESSION_REOPEN,
    NativeBridge,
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

    def test_the_bridge_is_handed_to_the_window(self):
        create_window = next(
            node
            for node in ast.walk(_main_function())
            if isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr == "create_window"
        )
        self.assertIn("js_api", [keyword.arg for keyword in create_window.keywords])

    def test_the_bridge_learns_its_window(self):
        attached = next(
            (
                node
                for node in ast.walk(_main_function())
                if isinstance(node, ast.Call)
                and isinstance(node.func, ast.Attribute)
                and node.func.attr == "attach"
            ),
            None,
        )
        self.assertIsNotNone(attached, "main() never calls NativeBridge.attach()")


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
        self.assertEqual(request["properties"]["operation"]["enum"], [FILE_SAVE, SESSION_REOPEN])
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

    def _home_bridge(self, open_code=lambda: "code", address: Any = ..., **keywords: Any):
        """A bridge whose window shows `address` (the app's own page unless said otherwise)."""
        bridge = NativeBridge(
            self.capabilities, open_code=open_code, origin=self.ORIGIN, **keywords
        )
        shown = f"{self.ORIGIN}/" if address is ... else address
        bridge.attach(SimpleNamespace(get_current_url=lambda: shown))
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
        window = SimpleNamespace(get_current_url=lambda: f"{self.ORIGIN}/")
        for bridge in (
            NativeBridge(self.capabilities, origin=self.ORIGIN),
            NativeBridge(self.capabilities, open_code=lambda: "", origin=self.ORIGIN),
            NativeBridge(self.capabilities, open_code=lambda: "code"),
        ):
            bridge.attach(window)
            self.assertEqual(
                self._reopen(bridge)["error"]["code"], "native_bridge.capability_unavailable"
            )

    def test_session_reopen_waits_for_the_window(self):
        bridge = NativeBridge(self.capabilities, open_code=lambda: "code", origin=self.ORIGIN)

        response = self._reopen(bridge)

        self.assertEqual(response["error"]["code"], "native_bridge.not_ready")
        self.assertTrue(response["error"]["retryable"])

    def test_session_reopen_gives_no_code_to_a_foreign_document(self):
        # F-460s1-3: pywebview injects the bridge into whatever the window loads.
        issued: list[str] = []

        def issue() -> str:
            issued.append("code")
            return "code"

        for address in (
            "https://example.org/",
            "http://127.0.0.1:9999/",
            "http://127.0.0.1:8843.example.org/",
            "http://127.0.0.1:8843@example.org/",
            "https://127.0.0.1:8843/",
            "file:///tmp/dropped.html",
            "about:blank",
            "",
            None,
        ):
            with self.subTest(address=address):
                response = self._reopen(self._home_bridge(open_code=issue, address=address))
                self.assertEqual(response["error"]["code"], "native_bridge.capability_unavailable")
        self.assertEqual(issued, [], "a code was issued before the address was checked")

    def test_session_reopen_gives_no_code_when_the_window_cannot_say_where_it_is(self):
        def broken() -> str:
            raise RuntimeError("no web view yet")

        bridge = NativeBridge(self.capabilities, open_code=lambda: "code", origin=self.ORIGIN)
        bridge.attach(SimpleNamespace(get_current_url=broken))

        self.assertEqual(
            self._reopen(bridge)["error"]["code"], "native_bridge.capability_unavailable"
        )
        bridge.attach(SimpleNamespace())
        self.assertEqual(
            self._reopen(bridge)["error"]["code"], "native_bridge.capability_unavailable"
        )

    def test_session_reopen_answers_from_any_page_of_the_app(self):
        for address in (f"{self.ORIGIN}/", f"{self.ORIGIN}/#/figures", f"{self.ORIGIN}/?x=1"):
            with self.subTest(address=address):
                response = self._reopen(self._home_bridge(address=address))
                self.assertEqual(response["result"], {"code": "code"})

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

    def test_only_the_versioned_invoke_method_reaches_the_page(self):
        exposed = [
            name
            for name in dir(self.bridge)
            if not name.startswith("_")
            and getattr(getattr(self.bridge, name), "_serializable", True)
        ]
        self.assertEqual(exposed, [INVOKE])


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
