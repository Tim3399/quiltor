"""Native capabilities the page cannot reach on its own. The desktop window's page asks for them
through the port of `port.py`.

Everything here is OS-agnostic: the one platform difference that matters (which
native panel gets shown) is pywebview's job, not ours.
"""

from __future__ import annotations

from .api import (
    BRIDGE_VERSION,
    BROWSER_OPEN,
    FILE_SAVE,
    SESSION_REOPEN,
    NativeBridge,
)

__all__ = [
    "BRIDGE_VERSION",
    "BROWSER_OPEN",
    "FILE_SAVE",
    "SESSION_REOPEN",
    "NativeBridge",
]
