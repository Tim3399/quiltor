"""The page's messages on their way to pywebview's dispatcher (T-277).

Any document in the window can send any text there. pywebview's dispatcher raises for what it
cannot read, and on macOS an error inside WebKit's call ends the app, unsaved words with it.
"""

from __future__ import annotations

import json
import logging
from typing import Any

_LOG = logging.getLogger(__name__)


def take_message(window: Any, text: Any) -> None:
    """Hand one message on, as pywebview's own handlers do. Never raises."""
    from webview.util import (  # pyright: ignore[reportMissingImports] -- desktop extra
        js_bridge_call,
    )

    try:
        body = json.loads(text)
        js_bridge_call(window, body["funcName"], body.get("params"), body.get("id"))
    except Exception as error:  # noqa: BLE001 - whatever a document sent
        # Its kind only: the message can hold the author's text.
        _LOG.warning("A message of the page could not be read (%s).", type(error).__name__)
