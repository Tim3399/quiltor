#!/usr/bin/env python3
"""Desktop launcher: runs the Quiltor server in the background and shows it in a
native OS window instead of a browser tab.

Optional `desktop` extra (`pip install -e ".[desktop]"`, or the PyInstaller-frozen
build built by distribution/) -- server.py and the plain `quiltor` CLI keep the
small core dependency set without this file.

Platform differences (data directories, process lifecycle and file-manager
integration) live behind ``quiltor.infrastructure.platform`` ports; this host stays OS-agnostic.

    python -m quiltor.hosts.desktop.app     (or `quiltor-desktop`, or the frozen build)
"""

from __future__ import annotations

import contextlib
import os
import socket
import sys
import threading
import urllib.parse
from collections.abc import Callable
from pathlib import Path

# Run as a script -- `python src/quiltor/hosts/desktop/app.py` -- Python puts
# the module directory on sys.path, not the src root, so ``quiltor`` would not be
# importable. `python -m quiltor.hosts.desktop.app`, the console script and the frozen
# build all resolve them fine; this is for the plain path invocation, which is
# the obvious thing to try. Same guard src/quiltor/hosts/mcp/quiltor_server.py has.
if not getattr(sys, "frozen", False):
    _SOURCE_ROOT = str(Path(__file__).resolve().parents[3])
    if _SOURCE_ROOT not in sys.path:
        sys.path.insert(0, _SOURCE_ROOT)

from quiltor import resources
from quiltor.infrastructure.platform import directories
from quiltor.infrastructure.platform.constants import APP_NAME
from quiltor.infrastructure.platform.startup_limits import DESKTOP_READY_SECONDS

DEFAULT_PORT = 8843
PORT_ATTEMPTS = 3
# How often the system is asked for any free port. More than the longest run of neighbours
# in BLOCKED_PORTS (6665-6669), since a system may hand ports out one after another.
FREE_PORT_PROBES = 10

# The ports the Fetch standard blocks (https://fetch.spec.whatwg.org/#port-blocking). A
# browser engine does not load them, so the server would run and the window stay empty.
# fmt: off
BLOCKED_PORTS = frozenset({
    1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101,
    102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389,
    427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636,
    989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
    6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
})
# fmt: on


def _redirect_null_streams() -> bool:
    """A windowed (console-less) frozen build may leave sys.stdin/stdout/stderr as
    None -- server.py prints status lines and installer.py checks sys.stdin.isatty()
    unconditionally, both of which would crash on None. Give them real, harmless
    file objects before anything downstream touches them. Returns whether stderr had
    to be replaced, i.e. whether nobody can read what is written to it."""
    had_no_stderr = getattr(sys, "stderr", None) is None
    for name in ("stdin", "stdout", "stderr"):
        if getattr(sys, name, None) is None:
            stream = open(os.devnull, "r" if name == "stdin" else "w")  # noqa: SIM115 - lives as long as the process
            setattr(sys, name, stream)
    return had_no_stderr


def keep_pywebview_downloads_off(webview) -> None:
    """Make sure the window never routes a download through pywebview itself.

    Every export in Quiltor -- the book PDF, the whole manuscript, a single
    chapter, the figures JSON, the character profiles -- goes through the
    NativeBridge instead (src/quiltor/hosts/desktop/bridge/api.py, and `download()`
    in the focused packages/client/src/platform/http adapters on the page side).
    ALLOW_DOWNLOADS already defaults to False, so this asserts the default rather
    than changing it; it exists because
    turning it on looks like the obvious fix and is in fact the worse bug.

    On macOS pywebview's DownloadDelegate puts up an application-modal
    NSSavePanel and then fails to call WebKit's completion handler -- pyobjc
    cannot invoke the block, having no signature for it -- so the export
    produces nothing and the uncaught NSInternalInconsistencyException that
    follows terminates the app. The full trace is in the bridge's module
    docstring.

    Takes the module as an argument rather than importing it, so this stays
    testable without the desktop extra installed.
    """
    webview.settings["ALLOW_DOWNLOADS"] = False


def keep_local_files_closed(webview) -> None:
    """A local file shown in the window must not read other local files (F-277s10-2).

    pywebview allows it by default. The app opens every page over `http://127.0.0.1`.
    """
    webview.settings["ALLOW_FILE_URLS"] = False


def _bundle_base() -> Path:
    """Frozen extraction directory or repository root in a source checkout."""
    if getattr(sys, "frozen", False):
        return Path(getattr(sys, "_MEIPASS", None) or Path(sys.executable).resolve().parent)
    return resources.source_root()


def owner_url(port: int, identity) -> str:
    """The address the window opens: loopback, carrying a one-time open code (F-269-11).

    Not the process token: that stays in the process. The code is spent on the
    window's first request and dead after a short TTL either way.
    """
    issue = getattr(identity, "issue_open_code", None)
    code = str(issue()) if callable(issue) else ""
    query = f"?code={urllib.parse.quote(code, safe='')}" if code else ""
    return f"{bridge_origin(port)}/{query}"


def bridge_open_code(identity) -> Callable[[], str] | None:
    """What the bridge calls for a fresh open code, or None for an identity that has none.

    The window's sign-in button spends it on its own origin (T-460). Never the process token.
    """
    issue = getattr(identity, "issue_open_code", None)
    return (lambda: str(issue())) if callable(issue) else None


def bridge_origin(port: int) -> str:
    """The origin of the window's own pages: the only address the bridge hands a code to."""
    return f"http://127.0.0.1:{port}"


def _free_port(preferred: int = DEFAULT_PORT) -> int:
    # A rejected port stays bound until the search ends, or the system could name it again.
    with contextlib.ExitStack() as probes:
        for port in (preferred, *[0] * FREE_PORT_PROBES):
            probe = probes.enter_context(socket.socket(socket.AF_INET, socket.SOCK_STREAM))
            if os.name != "nt":
                # Asked the way the server binds (allow_reuse_address on POSIX). Without it the
                # connections of a window closed a moment ago, in TIME_WAIT for up to a minute,
                # made the usual port look taken: the next start went elsewhere and saw none of
                # what its window keeps (T-458, measured on macOS). A listening socket still
                # refuses the bind. On Windows the option would let two servers share the port.
                probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                probe.bind(("127.0.0.1", port))
            except OSError:
                continue
            found = probe.getsockname()[1]
            if found not in BLOCKED_PORTS:
                return found
    raise RuntimeError("Could not find a free local port to bind the Quiltor server to.")


class ServerThread:
    """The server in the background, and how its start went (T-437)."""

    def __init__(self, server, application, port: int) -> None:
        self.error: BaseException | None = None
        self._changed = threading.Event()
        self._listening = False
        self._server = server
        self._application = application
        self._port = port
        self._thread = threading.Thread(target=self._run, daemon=True)

    def start(self) -> None:
        self._thread.start()

    def _run(self) -> None:
        try:
            self._server.run(
                port=self._port,
                no_open=True,
                application=self._application,
                on_listening=self._on_listening,
            )
        except BaseException as error:  # noqa: BLE001 - handed to whoever waits
            self.error = error
        finally:
            self._changed.set()

    def _on_listening(self) -> None:
        self._listening = True
        self._changed.set()

    def wait_until_ready(self, timeout: float = DESKTOP_READY_SECONDS) -> None:
        """Until this server listens. A connection alone could be another program's port."""
        if not self._changed.wait(timeout):
            raise RuntimeError(f"Quiltor server did not start within {timeout:.0f}s.")
        if not self._listening:
            raise RuntimeError("Quiltor server ended before it was ready.") from self.error


def _start_server(server, build):
    """A running server: the application it serves and its port.

    A port can be taken between the probe and the bind. The failed server has closed its
    application, so the next try builds a new one.
    """
    for attempt in range(PORT_ATTEMPTS):
        application = build()
        port = _free_port() if attempt == 0 else _free_port(0)
        thread = ServerThread(server, application, port)
        thread.start()
        try:
            thread.wait_until_ready()
        except RuntimeError:
            if isinstance(thread.error, server.PortUnavailable) and attempt < PORT_ATTEMPTS - 1:
                continue
            raise
        return application, port
    raise AssertionError("unreachable")


def main() -> None:
    windowed = _redirect_null_streams()

    bundle = _bundle_base()
    if str(bundle) not in sys.path:
        sys.path.insert(0, str(bundle))

    app_dirs = directories.current().ensure()
    # Existing releases used one QUILTOR_HOME root. Keep those durable paths
    # while exposing the remaining directory classes explicitly to new hosts.
    home = app_dirs.data.parent
    # Must be set before `import server` -- the SQLite path configuration reads QUILTOR_HOME at
    # module import time to resolve where the SQLite data directory lives.
    os.environ.setdefault("QUILTOR_RUNTIME_HOST", "desktop")
    os.environ.setdefault("QUILTOR_HOME", str(home))
    os.environ.setdefault("QUILTOR_DATA_DIR", str(app_dirs.data))
    if windowed:
        # No console: stderr goes nowhere, so the server log needs a file to be readable.
        os.environ.setdefault("QUILTOR_LOG_FILE", str(app_dirs.logs / "quiltor-server.log"))

    import webview  # pyright: ignore[reportMissingImports] -- desktop extra

    from quiltor.hosts.desktop.web_view import offer_missing_web_view

    if offer_missing_web_view(webview):
        raise SystemExit(1)

    from quiltor.hosts.web import server
    from quiltor.infrastructure.pdf import desktop_renderer, warn_if_sandbox_disabled

    # An installed Chrome/Edge where the edition permits launching one, and
    # WKWebView's own print operation in a sandboxed Mac App Store build.
    web_application, port = _start_server(
        server,
        lambda: server.build_web_application(
            render_pdf=desktop_renderer(), app_directories=app_dirs
        ),
    )
    warn_if_sandbox_disabled(web_application.observability.logger)

    from quiltor.hosts.desktop.bridge import NativeBridge
    from quiltor.hosts.desktop.bridge.page import create_bridged_window
    from quiltor.hosts.desktop.window_storage import window_storage

    keep_pywebview_downloads_off(webview)
    keep_local_files_closed(webview)

    # Before the page can ask: a window on another port, or one whose folder is thrown away,
    # must not tell the author that a draft stays on this device (T-458).
    storage = window_storage(app_dirs, lasting=port == DEFAULT_PORT)
    web_application.window_store_kept = storage.kept

    # The page hands its exports to this instead of downloading them itself.
    # `session.reopen` hands the page a fresh open code once its cookie is gone (T-460).
    native_bridge = NativeBridge(
        web_application.capabilities,
        open_code=bridge_open_code(web_application.identity),
        origin=bridge_origin(port),
    )
    # A one-time open code in the first URL (S269-4, F-269-11): the server answers with
    # its cookie and a redirect to the same path without the code. Nothing else on this
    # machine knows it, so the loopback port alone no longer opens the worlds.
    # The page reaches the bridge through the port only, with the key it was told (T-277).
    window = create_bridged_window(
        webview.create_window,
        native_bridge,
        APP_NAME,
        owner_url(port, web_application.identity),
        width=1280,
        height=860,
        min_size=(960, 640),
    )

    from quiltor.hosts.desktop.tray import start_tray_icon

    frozen_icon = bundle / "distribution" / "assets" / "icons" / "tray.png"
    tray_icon_path = frozen_icon if frozen_icon.is_file() else resources.icons() / "tray.png"
    tray = (
        start_tray_icon(
            tray_icon_path,
            home / "data",
            show_window=window.restore,
            quit_app=window.destroy,
        )
        if tray_icon_path.exists()
        else None
    )

    webview.start(**storage.start_arguments())  # blocks until the window closes

    if tray is not None:
        tray.stop()
    web_application.close()
    storage.release()


if __name__ == "__main__":
    main()
