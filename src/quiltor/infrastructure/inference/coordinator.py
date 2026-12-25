"""Instance-owned background installation state."""

from __future__ import annotations

import contextlib
import threading
from collections.abc import Callable

Progress = Callable[[str, int], None]
InstallOperation = Callable[[Progress], None]


def _report(line: str) -> None:
    """Best effort: a console that cannot take the line must not end the job's thread.

    The line can quote a server, so whatever is not printable is escaped.
    """

    safe = "".join(char if char.isprintable() else ascii(char)[1:-1] for char in line)
    # The job state already holds the failure.
    with contextlib.suppress(Exception):
        print(safe, flush=True)


class InstallationCoordinator:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._execution_lock = threading.Lock()
        self._state: dict[str, object] = {
            "running": False,
            "phase": "",
            "percent": 0,
            "error": "",
            # A stable name for failures the interface explains in its own words;
            # empty for everything else, which is shown as the raw message.
            "errorCode": "",
        }

    def start(self, operation: InstallOperation) -> bool:
        with self._lock:
            if self._state["running"]:
                return False
            self._state.update(running=True, phase="", percent=0, error="", errorCode="")

        def progress(phase: str, percent: int) -> None:
            with self._lock:
                self._state.update(phase=phase, percent=percent)

        def run() -> None:
            try:
                with self._execution_lock:
                    operation(progress)
                with self._lock:
                    self._state.update(running=False, phase="", percent=100, error="", errorCode="")
            except (SystemExit, Exception) as error:  # noqa: BLE001 - any install failure is reported in the job state
                # State first: a console that blocks or raises must not leave the
                # job "running".
                with self._lock:
                    self._state.update(
                        running=False,
                        error=str(error),
                        errorCode=str(getattr(error, "error_code", "") or ""),
                    )
                # The console keeps the full message -- for a changed download
                # host the interface names no host, so this is where it stays.
                _report(f"Assistant setup failed: {error}")

        threading.Thread(target=run, daemon=True).start()
        return True

    def read(self) -> dict[str, object]:
        with self._lock:
            return dict(self._state)


__all__ = ["InstallationCoordinator"]
