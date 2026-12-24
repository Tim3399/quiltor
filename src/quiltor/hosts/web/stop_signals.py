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
Without that thread, when it cannot be started, the handler does the same between two bytecodes.
`end_watch` is the moment from which a further signal ends nothing any more: the start is over,
or it was stopped and cleans up.
"""

from __future__ import annotations

import os
import signal
import sys
import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager, suppress
from typing import TYPE_CHECKING, Any

from quiltor import start_stop

if TYPE_CHECKING:
    # Imported when the thread is started: the signals are caught first.
    import socket

_STOP_SIGNALS = (signal.SIGINT, signal.SIGTERM)
_HEARD = "Stopping the start. A second signal ends it at once."

# The thread, and the end of its socket pair that the signals are written to.
_watch: tuple[threading.Thread, socket.socket] | None = None
# The thread could not be started for this start.
_unwatched = False
# What had the signals before `hold`.
_before_hold: dict[signal.Signals, Any] = {}


def _say(line: str) -> None:
    # Not print: a signal may land inside one. Without a standard error stream another file
    # may have taken descriptor 2.
    if sys.__stderr__ is not None:
        with suppress(OSError, ValueError):
            os.write(sys.__stderr__.fileno(), f"\n  {line}\n".encode())


def _ask(number: int, _frame: object = None) -> None:
    # Noted before it is answered: a second signal may land inside the answer.
    again = start_stop.asked()
    start_stop.note()
    if _unwatched:
        if again:
            _end_process(number)
        _say(_HEARD)


def _end_process(number: int) -> None:
    """End with the default result of the signal, from a thread that is not the main one."""
    try:
        import ctypes

        # signal.signal refuses to work outside the main thread. 0 is SIG_DFL.
        set_action = ctypes.pythonapi.PyOS_setsig
        set_action.argtypes = [ctypes.c_int, ctypes.c_void_p]
        set_action.restype = ctypes.c_void_p
        set_action(number, 0)
        signal.raise_signal(number)
    finally:
        # The kernel does not apply a default action to PID 1 of a container.
        os._exit(128 + number)


def _read_signals(reader: socket.socket, asked: bool) -> None:
    """`asked`: a signal came before there was a thread to hear it."""
    if asked:
        _say(_HEARD)
    with reader:
        while numbers := reader.recv(64):
            for number in numbers:
                if number not in _STOP_SIGNALS:
                    continue
                if asked:
                    _end_process(number)
                asked = True
                _say(_HEARD)


def _start_watch() -> tuple[threading.Thread, socket.socket]:
    # Here, so that nothing stands between the start of the process and the handlers. ctypes
    # ends the process from the thread, and is loaded before there is one.
    import ctypes  # noqa: F401
    import socket

    # A socket pair, as asyncio uses it on every platform, Windows included.
    reader, writer = socket.socketpair()
    try:
        writer.setblocking(False)
        # Read before the signals are written to the pair, so that none counts twice.
        asked = start_stop.asked()
        signal.set_wakeup_fd(writer.fileno(), warn_on_full_buffer=False)
        thread = threading.Thread(
            target=_read_signals, args=(reader, asked), name="quiltor-stop-signals", daemon=True
        )
        thread.start()
    except BaseException:
        reader.close()
        writer.close()
        signal.set_wakeup_fd(-1)
        raise
    return thread, writer


def _begin_watch() -> None:
    global _watch, _unwatched
    if (
        _watch is not None
        or _unwatched
        or threading.current_thread() is not threading.main_thread()
    ):
        return
    try:
        _watch = _start_watch()
    except Exception as exc:  # noqa: BLE001 - whatever fails here, the server starts
        _unwatched = True
        _say(f"! A stop signal may take effect late in this start ({type(exc).__name__}).")


def end_watch() -> None:
    """From here on a further signal does not end the process. Earlier ones still count."""
    global _watch, _unwatched
    _unwatched = False
    if _watch is None:
        return
    thread, writer = _watch
    signal.set_wakeup_fd(-1)
    # The thread reads what was written before, and ends.
    writer.close()
    thread.join()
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
    _before_hold.update(catch(_ask))
    _begin_watch()


@contextmanager
def held() -> Iterator[None]:
    """`hold` for one run: what had the signals before gets them back, the note is dropped.

    A start that was stopped outside `run`, while the application was built, ends here.
    """
    previous = catch(_ask) | _before_hold
    _before_hold.clear()
    try:
        _begin_watch()
        yield
    except start_stop.StartStopped:
        report_stopped()
    finally:
        end_watch()
        restore(previous)
        start_stop.clear()
