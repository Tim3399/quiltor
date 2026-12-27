"""Versioned native operations exposed to the desktop WebView.

The page sees one function, ``invoke``, which ``page.py`` exposes by name and which calls
:meth:`NativeBridge.invoke`; pywebview never sees this object (T-644). Every call uses the
``host.native-bridge`` v1 request/response envelope registered under
``contracts/native-bridge``. Keeping the envelope at this boundary lets future
desktop capabilities evolve without publishing arbitrary Python objects or
method signatures to JavaScript.
"""

from __future__ import annotations

import base64
import binascii
import re
import threading
import time
import webbrowser
from collections import deque
from collections.abc import Callable
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from quiltor.application.capabilities import Feature, FeatureAvailability
from quiltor.infrastructure.platform.adapters.documents import write_atomically

BRIDGE_VERSION = 1
INVOKE = "invoke"
FILE_SAVE = "file.save"
SESSION_REOPEN = "session.reopen"
BROWSER_OPEN = "browser.open"
BASE64 = "base64"

_MAX_REQUEST_ID_LENGTH = 128
_MAX_FILE_NAME_LENGTH = 255
_MAX_CONTENT_LENGTH = 140_000_000
_INVALID_REQUEST_ID = "invalid-request"
_REQUEST_FIELDS = {"version", "id", "operation", "payload"}
_FILE_SAVE_FIELDS = {"name", "content", "encoding"}
_BROWSER_OPEN_FIELDS = {"url"}
_MAX_URL_LENGTH = 4096
_OPEN_TIMEOUT_SECONDS = 5.0
# At most this many launcher starts within the window: a double click passes, a loop does not.
_OPEN_BURST = 2
_OPEN_WINDOW_SECONDS = 5.0
# The address rule of the contract, character for character the pattern of browserOpenPayload
# (a test compares them): lower-case http(s), a host without credentials, a port from 1 to
# 65535, and then printable ASCII without space, '"' and backslash. Those two are refused, not
# encoded, so the opener gets exactly the address that was checked: the macOS opener writes it
# into an AppleScript string and the Windows one into a command line.
_ADDRESS = re.compile(
    r"^https?://(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._~!$&'()*+,;=%-]+)"
    r"(?::(?:6553[0-5]|655[0-2][0-9]|65[0-4][0-9]{2}|6[0-4][0-9]{3}|[1-5][0-9]{4}|[1-9][0-9]{0,3}))?"
    r"(?:[/?#][!#-\[\]-~]*)?$"
)


def is_openable_url(url: Any) -> bool:
    """Accept exactly the addresses the contract's schema accepts."""
    return isinstance(url, str) and len(url) <= _MAX_URL_LENGTH and bool(_ADDRESS.fullmatch(url))


def _open_in_system_browser(url: str) -> bool:
    """Run webbrowser.open off the calling thread so a slow launcher cannot block the bridge."""
    outcome: list[bool] = []

    def run() -> None:
        try:
            outcome.append(bool(webbrowser.open(url)))
        except Exception:  # noqa: BLE001 -- a launcher failure is reported as "not opened"
            outcome.append(False)

    worker = threading.Thread(target=run, name="quiltor-browser-open", daemon=True)
    worker.start()
    worker.join(_OPEN_TIMEOUT_SECONDS)
    # No verdict after the wait: the launcher is still starting the browser, which may yet
    # open. The contract has no "pending" answer, and any error would make the client open
    # the address a second time, so a start that outlives the wait counts as opened.
    return outcome[0] if outcome else True


def _internal[Method: Callable[..., Any]](method: Method) -> Method:
    """Mark host plumbing that must never be offered to the page.

    pywebview no longer sees the bridge (``page.py`` exposes ``invoke`` alone), so this marker
    is a second line only: it would keep these methods off ``window.pywebview.api`` if the
    bridge were ever handed to pywebview as ``js_api`` again.
    """
    # setattr because functions declare no such attribute.
    setattr(method, "_serializable", False)  # noqa: B010
    return method


def usable_request_id(request: Any) -> str | None:
    """The ID a page can wait for, or None."""
    if type(request) is dict:
        candidate = request.get("id")
        if isinstance(candidate, str) and 0 < len(candidate) <= _MAX_REQUEST_ID_LENGTH:
            return candidate
    return None


def _request_id(request: Any) -> str:
    return usable_request_id(request) or _INVALID_REQUEST_ID


def _success(request_id: str, result: dict[str, Any]) -> dict[str, Any]:
    return {"version": BRIDGE_VERSION, "id": request_id, "ok": True, "result": result}


def _failure(
    request_id: str,
    code: str,
    *,
    params: dict[str, Any] | None = None,
    retryable: bool = False,
) -> dict[str, Any]:
    error: dict[str, Any] = {"code": code, "retryable": retryable}
    if params:
        error["params"] = params
    return {"version": BRIDGE_VERSION, "id": request_id, "ok": False, "error": error}


def not_ready(request_id: str) -> dict[str, Any]:
    """The answer for a request that was not carried out and can be sent again."""
    return _failure(request_id, "native_bridge.not_ready", retryable=True)


def default_directory() -> Path:
    """Start the save dialog in Downloads, falling back to the home directory."""
    downloads = Path.home() / "Downloads"
    return downloads if downloads.is_dir() else Path.home()


class NativeBridge:
    """Strict v1 dispatcher behind the page's ``invoke`` (wired in ``page.py``)."""

    def __init__(
        self,
        capabilities: FeatureAvailability,
        directory: Path | None = None,
        open_code: Callable[[], str] | None = None,
        origin: str | None = None,
    ) -> None:
        self._window: Any = None
        self._opens: deque[float] = deque()
        self._opens_lock = threading.Lock()
        self._open_code = open_code
        self._origin = origin
        self._capabilities = capabilities
        self._directory = Path(directory) if directory is not None else default_directory()

    @_internal
    def origin(self) -> str | None:
        """The origin of the app's own pages, if the host named one."""
        return self._origin

    @_internal
    def attach(self, window: Any) -> None:
        """Attach the window whose page calls this bridge."""
        self._window = window

    @_internal
    def choose_path(self, name: str) -> str | None:
        """Show the native save panel and return the selected path."""
        import webview  # pyright: ignore[reportMissingImports] -- desktop extra

        dialogs = getattr(webview, "FileDialog", None)
        chosen = self._window.create_file_dialog(
            dialogs.SAVE if dialogs is not None else 30,
            directory=str(self._directory),
            save_filename=name,
        )
        if not chosen:
            return None
        return chosen if isinstance(chosen, str) else chosen[0]

    def invoke(self, request: Any) -> dict[str, Any]:
        """Dispatch one contract envelope and always return a structured response."""
        request_id = _request_id(request)
        try:
            if type(request) is not dict or set(request) != _REQUEST_FIELDS:
                return _failure(request_id, "native_bridge.invalid_request")

            version = request.get("version")
            if not isinstance(version, int) or isinstance(version, bool):
                return _failure(request_id, "native_bridge.invalid_request")
            if version != BRIDGE_VERSION:
                return _failure(
                    request_id,
                    "native_bridge.unsupported_version",
                    params={"supported": BRIDGE_VERSION},
                )
            if request_id == _INVALID_REQUEST_ID:
                return _failure(request_id, "native_bridge.invalid_request")

            operation = request.get("operation")
            if operation == SESSION_REOPEN:
                return self._reopen_session(request_id, request.get("payload"))
            if operation == BROWSER_OPEN:
                return self._open_browser(request_id, request.get("payload"))
            if operation != FILE_SAVE:
                return _failure(
                    request_id,
                    "native_bridge.unsupported_operation",
                    params={"operation": operation}
                    if isinstance(operation, str) and 0 < len(operation) <= 128
                    else None,
                )
            return self._save_file(request_id, request.get("payload"))
        except Exception:  # noqa: BLE001 -- no Python exception may cross into JavaScript
            return _failure(request_id, "native_bridge.internal_error", retryable=True)

    def _reopen_session(self, request_id: str, payload: Any) -> dict[str, Any]:
        """A fresh one-time open code for the page's own window (T-460).

        The page spends it itself, with a request that sets the owner's cookie again, so the
        text typed since the session ended stays where it is. The system browser cannot do
        this: the server refuses it, and rightly (S269-4).
        """
        if type(payload) is not dict or payload:
            return _failure(request_id, "session.invalid_payload")
        if self._open_code is None or self._origin is None:
            return _failure(request_id, "native_bridge.capability_unavailable")
        if self._window is None:
            return _failure(request_id, "native_bridge.not_ready", retryable=True)
        if not self._window_is_home():
            return _failure(request_id, "native_bridge.capability_unavailable")
        code = self._open_code()
        if not code:
            return _failure(request_id, "native_bridge.capability_unavailable")
        return _success(request_id, {"code": code})

    def _window_is_home(self) -> bool:
        """Whether the window shows a page of the app itself, not a document that got in.

        pywebview hands the bridge to every document the window loads and checks no origin, so
        this is the check: the code goes to the app's own origin only (F-460s1-3). Anything
        unreadable counts as foreign.
        """
        try:
            address = self._window.get_current_url()
            parts = urlsplit(address) if isinstance(address, str) else None
        except Exception:  # noqa: BLE001 -- a window that cannot say where it is gets nothing
            return False
        return parts is not None and f"{parts.scheme}://{parts.netloc}" == self._origin

    def _open_browser(self, request_id: str, payload: Any) -> dict[str, Any]:
        # The address may carry a sign-in state, so it is never logged or echoed.
        if type(payload) is not dict or set(payload) != _BROWSER_OPEN_FIELDS:
            return _failure(request_id, "native_bridge.invalid_request")
        url = payload.get("url")
        if not is_openable_url(url):
            return _failure(request_id, "native_bridge.invalid_request")
        # As for session.reopen: pywebview hands the bridge to every document the window loads.
        if self._window is None:
            return _failure(request_id, "native_bridge.not_ready", retryable=True)
        if not self._window_is_home():
            return _failure(request_id, "native_bridge.capability_unavailable")
        if not self._may_open():
            return _failure(request_id, "native_bridge.rate_limited", retryable=True)
        if not _open_in_system_browser(str(url)):
            return _failure(request_id, "native_bridge.internal_error", retryable=True)
        return _success(request_id, {"status": "opened"})

    def _may_open(self) -> bool:
        """Count one launcher start, unless the window already holds the most it may."""
        now = time.monotonic()
        with self._opens_lock:
            while self._opens and now - self._opens[0] >= _OPEN_WINDOW_SECONDS:
                self._opens.popleft()
            if len(self._opens) >= _OPEN_BURST:
                return False
            self._opens.append(now)
            return True

    def _save_file(self, request_id: str, payload: Any) -> dict[str, Any]:
        if not self._capabilities.is_available(Feature.ARBITRARY_FILE_ACCESS):
            return _failure(request_id, "native_bridge.capability_unavailable")
        if type(payload) is not dict or set(payload) != _FILE_SAVE_FIELDS:
            return _failure(request_id, "file.invalid_payload")

        name = payload.get("name")
        content = payload.get("content")
        encoding = payload.get("encoding")
        if (
            not isinstance(name, str)
            or not 0 < len(name) <= _MAX_FILE_NAME_LENGTH
            or any(character in name for character in ("/", "\\", "\0"))
            or not isinstance(content, str)
            or len(content) > _MAX_CONTENT_LENGTH
            or encoding != BASE64
        ):
            return _failure(request_id, "file.invalid_payload")
        if self._window is None:
            return _failure(request_id, "native_bridge.not_ready", retryable=True)

        try:
            data = base64.b64decode(content, validate=True)
        except (binascii.Error, ValueError):
            return _failure(request_id, "file.decode_failed")

        try:
            target = self.choose_path(name)
        except Exception:  # noqa: BLE001 -- native dialog failures stay inside the host
            return _failure(request_id, "file.dialog_failed", retryable=True)
        if not target:
            return _success(request_id, {"status": "cancelled"})

        if not isinstance(target, str):
            return _failure(request_id, "file.dialog_failed", retryable=True)

        try:
            path = Path(target)
            write_atomically(path, data)
        except (OSError, TypeError, ValueError):
            return _failure(request_id, "file.write_failed", retryable=True)

        self._directory = path.parent
        return _success(request_id, {"status": "saved"})
