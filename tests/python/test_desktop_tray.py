"""T-618: the desktop app starts without a tray icon where the desktop has no tray library."""

from __future__ import annotations

import os
import sys
import tempfile
import unittest
from importlib.abc import Loader
from importlib.machinery import ModuleSpec
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import MagicMock, call, patch

import _isolation  # noqa: F401

from quiltor.hosts.desktop import app as desktop_app


class PystrayWithoutAppIndicator(Loader):
    """What `import pystray` does on Linux without an AppIndicator typelib."""

    def __init__(self) -> None:
        self.asked = 0

    def find_spec(self, name: str, _path: object, _target: object = None) -> ModuleSpec | None:
        return ModuleSpec(name, self) if name == "pystray" else None

    def create_module(self, spec: ModuleSpec) -> None:
        return None

    def exec_module(self, module: ModuleType) -> None:
        self.asked += 1
        raise ValueError("Namespace AyatanaAppIndicator3 not available")


class DesktopStartTests(unittest.TestCase):
    def test_the_app_starts_its_window_without_a_tray_icon(self):
        application, webview, pystray = self.start_the_app()
        self.assertEqual(pystray.asked, 1, "the tray never asked for pystray")
        webview.start.assert_called_once()
        application.close.assert_called_once_with()

    def test_a_pdf_sandbox_that_is_off_is_warned_about_at_the_start(self):
        """T-285: with QUILTOR_PDF_RENDERER=system_browser the switch works here too."""
        for value, expected in (("off", [call("warning", "pdf.sandbox_disabled")]), ("", [])):
            with (
                self.subTest(value=value),
                patch.dict(
                    os.environ,
                    {"QUILTOR_PDF_RENDERER": "system_browser", "QUILTOR_PDF_SANDBOX": value},
                ),
            ):
                application, _webview, _pystray = self.start_the_app()
                self.assertEqual(application.observability.logger.event.mock_calls, expected)

    def start_the_app(self) -> tuple[MagicMock, MagicMock, PystrayWithoutAppIndicator]:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        directories = SimpleNamespace(data=root / "home" / "data", logs=root / "logs" / "logs")
        directories.ensure = lambda: directories
        application = MagicMock()
        webview = MagicMock()
        pystray = PystrayWithoutAppIndicator()
        with (
            patch.dict(os.environ),
            # The bridge's port is a `State` of pywebview (T-277).
            patch.dict(
                sys.modules, {"webview": webview, "webview.state": SimpleNamespace(State=dict)}
            ),
            patch.object(sys, "meta_path", [pystray, *sys.meta_path]),
            patch.object(desktop_app, "_redirect_null_streams", return_value=False),
            patch.object(desktop_app.directories, "current", return_value=directories),
            patch.object(
                desktop_app, "_start_server", return_value=(application, desktop_app.DEFAULT_PORT)
            ),
            patch.object(desktop_app, "owner_url", return_value="http://127.0.0.1:8843/"),
        ):
            sys.modules.pop("pystray", None)
            desktop_app.main()
        return application, webview, pystray


if __name__ == "__main__":
    unittest.main()
