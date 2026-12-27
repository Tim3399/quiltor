"""The window and the one way its page reaches the bridge: the port (T-644, F-278s2-1, T-277).

pywebview resolves a call from the page in two places: its table of exposed functions, looked up
by the exact name, and the ``js_api`` object, walked as a dotted attribute path, private names
included (``webview/util.py``, ``js_bridge_call``). A ``NativeBridge`` handed over as ``js_api``
therefore answered ``_window.gui.os.system`` as readily as ``invoke``.

So the window gets a ``js_api`` that answers no name at all, and no function is exposed: pywebview
answers a call with ``eval``, and it publishes its functions to every document the window shows.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from quiltor.infrastructure.platform import system

from .api import NativeBridge
from .messages import take_message
from .port import open_port


class SealedApi:
    """pywebview's ``js_api``: every attribute lookup fails, so no dotted name resolves."""

    __slots__ = ()

    def __getattribute__(self, name: str) -> Any:
        raise AttributeError(name)

    def __dir__(self) -> list[str]:
        return []


def create_bridged_window(
    create_window: Callable[..., Any],
    bridge: NativeBridge,
    *args: Any,
    **kwargs: Any,
) -> Any:
    """Create the window with a sealed ``js_api`` and the port of ``port.py``.

    A bridge that does not know the app's origin gets no port, so no page reaches it.
    """
    window = create_window(*args, js_api=SealedApi(), **kwargs)
    system.take_page_messages(window, lambda text: take_message(window, text))
    bridge.attach(window)
    origin = bridge.origin()
    if origin is not None:
        open_port(window, bridge, origin)
    return window
