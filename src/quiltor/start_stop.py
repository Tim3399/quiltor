"""The note of a stop signal that came while the web server was starting (T-615).

Standard library only, and above every layer: the web host's signal handler writes it, the
waits and the steps of the start read it. Elsewhere nobody writes it.
"""

from __future__ import annotations

_asked = False


class StartStopped(BaseException):
    """The start ends here: a stop signal came. No `except Exception` holds it back."""


def note() -> None:
    global _asked
    _asked = True


def asked() -> bool:
    return _asked


def clear() -> None:
    global _asked
    _asked = False


def checkpoint() -> None:
    """A step boundary of the start, or one round of a wait: go on only if nobody asked to stop."""
    if _asked:
        raise StartStopped
