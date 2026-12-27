"""T-618: the desktop app starts without a tray icon where the desktop has no tray library."""

from __future__ import annotations

import os
import sys
import tempfile
import unittest
from importlib.machinery import ModuleSpec
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.hosts.desktop import app as desktop_app


class PystrayWithoutAppIndicator:
    """What `import pystray` does on Linux without an AppIndicator typelib."""

    def __init__(self) -> None:
        self.asked = 0

    def find_spec(self, name: str, _path: object, _target: object = None) -> ModuleSpec | None:
        return ModuleSpec(name, self) if name == "pystray" else None  # pyright: ignore[reportArgumentType]

    def create_module(self, _spec: ModuleSpec) -> None:
        return None

    def exec_module(self, _module: ModuleType) -> None:
        self.asked += 1
        raise ValueError("Namespace AyatanaAppIndicator3 not available")


class DesktopWithoutTrayTests(unittest.TestCase):
    def test_the_app_starts_its_window_without_a_tray_icon(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        directories = SimpleNamespace(data=root / "home" / "data", logs=root / "logs" / "logs")
        directories.ensure = lambda: directories  # type: ignore[attr-defined]
        application = MagicMock()
        webview = MagicMock()
        pystray = PystrayWithoutAppIndicator()
        with (
            patch.dict(os.environ),
            patch.dict(sys.modules, {"webview": webview}),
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
        self.assertEqual(pystray.asked, 1, "the tray never asked for pystray")
        webview.start.assert_called_once()
        application.close.assert_called_once_with()


if __name__ == "__main__":
    unittest.main()
