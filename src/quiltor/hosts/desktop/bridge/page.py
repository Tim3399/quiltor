"""What the desktop page can call by name, and nothing else (T-644, F-278s2-1).

pywebview resolves a call from the page in two places: its table of exposed functions, looked up
by the exact name, and the ``js_api`` object, walked as a dotted attribute path, private names
included (``webview/util.py``, ``js_bridge_call``). A ``NativeBridge`` handed over as ``js_api``
therefore answered ``_window.gui.os.system`` as readily as ``invoke``.

So the window gets a ``js_api`` that answers no name at all, and the contract's functions are
exposed under their own names, as closures that hold the bridge. No attribute path starts
anywhere the page can name: the bridge, its window and its helpers are out of reach.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from .api import INVOKE, NativeBridge

PAGE_FUNCTIONS = (INVOKE,)


class SealedApi:
    """pywebview's ``js_api``: every attribute lookup fails, so no dotted name resolves."""

    __slots__ = ()

    def __getattribute__(self, name: str) -> Any:
        raise AttributeError(name)

    def __dir__(self) -> list[str]:
        return []


def page_functions(bridge: NativeBridge) -> tuple[Callable[[Any], dict[str, Any]], ...]:
    """The functions the page may call, named as in ``PAGE_FUNCTIONS``."""

    def invoke(request: Any) -> dict[str, Any]:
        return bridge.invoke(request)

    return (invoke,)


def create_bridged_window(
    create_window: Callable[..., Any],
    bridge: NativeBridge,
    *args: Any,
    **kwargs: Any,
) -> Any:
    """Create the window with a sealed ``js_api`` and expose only the contract's functions."""
    window = create_window(*args, js_api=SealedApi(), **kwargs)
    bridge.attach(window)
    window.expose(*page_functions(bridge))
    return window
