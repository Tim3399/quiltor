"""Ctrl+C and SIGTERM for the web server, from the first moment of its process (T-615).

Standard library only: an entry point holds the signals before it imports the application.
Until then SIGTERM has its default action, which ends the process hard, and which PID 1 in a
container never receives. A handler here only takes note: nothing of the start is cut short,
and the server stops as soon as its loop begins.
"""

from __future__ import annotations

import signal
import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from typing import Any

_asked = False


def _ask(*_signal: object) -> None:
    global _asked
    _asked = True


def asked() -> bool:
    """Whether a stop signal came while no server could take it."""
    return _asked


def catch(handler: Callable[..., None]) -> dict[signal.Signals, Any]:
    """Give both stop signals to `handler` and say what had them before.

    Only the main thread may handle signals; the desktop runs its server in another one.
    """
    if threading.current_thread() is not threading.main_thread():
        return {}
    numbers = [signal.SIGINT, signal.SIGTERM]
    # A shell starts a background job with SIGINT ignored; that stays so.
    if signal.getsignal(signal.SIGINT) == signal.SIG_IGN:
        numbers.remove(signal.SIGINT)
    return {number: signal.signal(number, handler) for number in numbers}


def restore(previous: dict[signal.Signals, Any]) -> None:
    for number, handler in previous.items():
        # None stands for a handler installed outside Python, which cannot be put back.
        signal.signal(number, signal.SIG_DFL if handler is None else handler)


def hold() -> None:
    """Take note of a stop signal from here on, for the server that starts in this process."""
    catch(_ask)


@contextmanager
def held() -> Iterator[None]:
    """`hold` for one run: what had the signals before gets them back, the note is dropped."""
    global _asked
    previous = catch(_ask)
    try:
        yield
    finally:
        restore(previous)
        _asked = False
