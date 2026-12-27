"""The web view that draws the window, and what the author hears where it is missing (T-277).

Windows without the WebView2 runtime leaves pywebview with Internet Explorer's old engine. The
page does not run there, and a script for it goes through the page's own `eval`, the bridge's key
included. So the app does not open such a window, and the port (`bridge/port.py`) sends nothing
into one.
"""

from __future__ import annotations

import webbrowser
from contextlib import suppress
from typing import Any

from quiltor.infrastructure.platform import system
from quiltor.infrastructure.platform.constants import APP_NAME

#: The three we support. Each runs a script itself, without a function the page could replace.
NATIVE_RENDERERS = frozenset({"edgechromium", "gtkwebkit2", "wkwebview"})

#: What pywebview falls back to on Windows without WebView2: Internet Explorer's engine.
OLD_ENGINE = "mshtml"

DOWNLOAD_PAGE = "https://developer.microsoft.com/microsoft-edge/webview2/consumer/"
MISSING_WEB_VIEW = {
    "de": (
        "Quiltor braucht Microsoft Edge WebView2, um sein Fenster zu zeigen. "
        "Auf diesem Computer fehlt eine aktuelle Fassung davon.\n\n"
        "Microsoft bietet es kostenlos an. Mit „OK“ öffnet sich die Seite zum Herunterladen. "
        "Installiere WebView2 und starte Quiltor danach neu.\n\n"
        "An deinen Texten hat sich nichts geändert."
    ),
    "en": (
        "Quiltor needs Microsoft Edge WebView2 to show its window. "
        "This computer has no current version of it.\n\n"
        "Microsoft offers it free of charge. “OK” opens the download page. "
        "Install WebView2 and then start Quiltor again.\n\n"
        "Nothing about your texts has changed."
    ),
}


def draws_natively(webview: Any) -> bool:
    """Whether pywebview has chosen one of the three; it has chosen none before it starts."""
    return webview.renderer in NATIVE_RENDERERS


def offer_missing_web_view(webview: Any) -> bool:
    """Say so where the web view is missing, and offer the way to it. True: there is no window."""
    if not system.WEB_VIEW_CAN_BE_MISSING:
        return False
    # `screens` is a lazy proxy: only its use makes pywebview choose, before there is a window. A
    # choice that fails is no missing WebView2: the start goes on and shows its own error.
    with suppress(Exception):
        len(webview.screens)
    if webview.renderer != OLD_ENGINE:
        return False
    if system.ask_author(APP_NAME, MISSING_WEB_VIEW):
        webbrowser.open(DOWNLOAD_PAGE)
    return True
