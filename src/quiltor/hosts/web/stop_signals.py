"""Ctrl+C and SIGTERM for the web server, from the moment its entry script runs (T-615).

Standard library only: an entry point holds the signals before it imports the application.
Until then SIGTERM has its default action, which ends the process hard, and which PID 1 in a
container never receives.

A signal during the start is noted. The start cuts its waits short and ends at the next step
boundary (`quiltor.start_stop`); a step that is running, a migration above all, runs to its
end. A second signal ends the process at once, so that a start that hangs can be stopped.
"""

from __future__ import annotations

import os
import signal
import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager, suppress
from typing import Any

from quiltor import start_stop


def _ask(number: int, _frame: object = None) -> None:
    if start_stop.asked():
        signal.signal(number, signal.SIG_DFL)
        signal.raise_signal(number)
        # The kernel does not apply a default action to PID 1 of a container.
        os._exit(128 + number)
    start_stop.note()
    # Not print: the signal may land inside one.
    with suppress(OSError):
        os.write(2, b"\n  Stopping the start. A second signal ends it at once.\n")


def report_stopped() -> None:
    print("\n  Stopped. Your work is stored in data/\n")


def let_the_stop_run() -> None:
    """The start has ended: drop the note, and let no further signal cut the cleanup short."""
    catch(lambda *_signal: None)
    start_stop.clear()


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
    """`hold` for one run: what had the signals before gets them back, the note is dropped.

    A start that was stopped outside `run`, while the application was built, ends here.
    """
    previous = catch(_ask)
    try:
        yield
    except start_stop.StartStopped:
        report_stopped()
    finally:
        restore(previous)
        start_stop.clear()
