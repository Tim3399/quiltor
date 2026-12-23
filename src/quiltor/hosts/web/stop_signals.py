"""Ctrl+C and SIGTERM for the web server, from the moment its entry script runs (T-615).

Standard library only: an entry point holds the signals before it imports the application.
Until then SIGTERM has its default action, which ends the process hard, and which PID 1 in a
container never receives.

A signal during the start is noted. The start cuts its waits short and ends at the next step
boundary (`quiltor.start_stop`); a step that is running, a migration above all, runs to its
end. A second signal ends the process at once, so that a start that hangs can be stopped.

Python runs a handler only between two bytecodes, not while the main thread waits inside
SQLite. So a thread reads the signals from a wakeup descriptor, counts them, says that the
first one was heard and ends the process on the second. It touches nothing of the application.
`end_watch` is the moment from which a further signal ends nothing any more: the start is over,
or it was stopped and cleans up.
"""

from __future__ import annotations

import ctypes
import os
import signal
import sys
import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager, suppress
from typing import Any

from quiltor import start_stop

_STOP_SIGNALS = (signal.SIGINT, signal.SIGTERM)
# Written behind the last signal that counts. No signal has this number.
_END_OF_WATCH = 0
_HEARD = b"\n  Stopping the start. A second signal ends it at once.\n"

# The thread, and the write end of its pipe.
_watch: tuple[threading.Thread, int] | None = None
# What had the signals before `hold`.
_before_hold: dict[signal.Signals, Any] = {}


def _ask(_number: int, _frame: object = None) -> None:
    start_stop.note()


def _end_process(number: int) -> None:
    """End with the default result of the signal, from a thread that is not the main one."""
    try:
        # signal.signal refuses to work outside the main thread. 0 is SIG_DFL.
        set_action = ctypes.pythonapi.PyOS_setsig
        set_action.argtypes = [ctypes.c_int, ctypes.c_void_p]
        set_action.restype = ctypes.c_void_p
        set_action(number, 0)
        signal.raise_signal(number)
    finally:
        # The kernel does not apply a default action to PID 1 of a container.
        os._exit(128 + number)


def _read_signals(read_end: int, stderr: int | None) -> None:
    asked = False
    with os.fdopen(read_end, "rb", buffering=0) as signals:
        while True:
            for number in signals.read(64):
                if number == _END_OF_WATCH:
                    return
                if number not in _STOP_SIGNALS:
                    continue
                if asked:
                    _end_process(number)
                asked = True
                if stderr is not None:
                    with suppress(OSError):
                        os.write(stderr, _HEARD)


def _begin_watch() -> None:
    global _watch
    if _watch is not None or threading.current_thread() is not threading.main_thread():
        return
    # Without a standard error stream another file may have taken descriptor 2.
    stderr = sys.__stderr__.fileno() if sys.__stderr__ is not None else None
    read_end, write_end = os.pipe()
    os.set_blocking(write_end, False)
    thread = threading.Thread(
        target=_read_signals, args=(read_end, stderr), name="quiltor-stop-signals", daemon=True
    )
    thread.start()
    signal.set_wakeup_fd(write_end, warn_on_full_buffer=False)
    _watch = (thread, write_end)


def end_watch() -> None:
    """From here on a further signal does not end the process. Earlier ones still count."""
    global _watch
    if _watch is None:
        return
    thread, write_end = _watch
    signal.set_wakeup_fd(-1)
    os.write(write_end, bytes([_END_OF_WATCH]))
    thread.join()
    os.close(write_end)
    _watch = None


def report_stopped() -> None:
    print("\n  Stopped. Your work is stored in data/\n")


def let_the_stop_run() -> None:
    """The start has ended: drop the note, and let no further signal cut the cleanup short."""
    end_watch()
    catch(lambda *_signal: None)
    start_stop.clear()


def catch(handler: Callable[..., None]) -> dict[signal.Signals, Any]:
    """Give both stop signals to `handler` and say what had them before.

    Only the main thread may handle signals; the desktop runs its server in another one.
    """
    if threading.current_thread() is not threading.main_thread():
        return {}
    numbers = list(_STOP_SIGNALS)
    # A shell starts a background job with SIGINT ignored; that stays so.
    if signal.getsignal(signal.SIGINT) == signal.SIG_IGN:
        numbers.remove(signal.SIGINT)
    return {number: signal.signal(number, handler) for number in numbers}


def restore(previous: dict[signal.Signals, Any]) -> None:
    for number, handler in previous.items():
        # None stands for a handler installed outside Python, which cannot be put back.
        signal.signal(number, signal.SIG_DFL if handler is None else handler)


def hold() -> None:
    """Take note of a stop signal from here on, until the end of the `held` that follows."""
    _begin_watch()
    _before_hold.update(catch(_ask))


@contextmanager
def held() -> Iterator[None]:
    """`hold` for one run: what had the signals before gets them back, the note is dropped.

    A start that was stopped outside `run`, while the application was built, ends here.
    """
    _begin_watch()
    previous = catch(_ask) | _before_hold
    _before_hold.clear()
    try:
        yield
    except start_stop.StartStopped:
        report_stopped()
    finally:
        end_watch()
        restore(previous)
        start_stop.clear()
