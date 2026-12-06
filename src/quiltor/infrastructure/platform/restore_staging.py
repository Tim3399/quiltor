"""Restore staging folders in the system temp, and their removal after a hard end (T-473).

A restore copies a whole world database into a `quiltor-restore-*` or `quiltor-local-restore-*`
folder in the system temp. `TemporaryDirectory` removes it on the way out, but a killed process
never gets there. The folder is shared with every other program, so the sweep is narrow: a
folder goes only if it carries our marker, is older than a day, and the process named in the
marker is gone. A folder without a marker (Quiltor 3.26.2 and 3.26.3 made those) goes only after
a week: nobody else uses these prefixes, no restore runs that long, and leaving it would leave
a whole world database readable in the shared temp for everyone the old versions hit.
"""

from __future__ import annotations

import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path

PREFIXES = ("quiltor-restore-", "quiltor-local-restore-")
MARKER = "quiltor-owner.json"
#: A restore takes minutes; a day leaves room for a machine that slept.
MIN_AGE_SECONDS = 24 * 60 * 60
#: Folders from before the marker: a week rules out a restore that is still running.
UNMARKED_MIN_AGE_SECONDS = 7 * 24 * 60 * 60
#: `process_start` of a process that runs but whose start this one may not read.
UNREADABLE = "unreadable"


def _windows_start(pid: int) -> str | None:
    if sys.platform != "win32":
        return None
    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    query_limited_information = 0x1000
    handle = kernel32.OpenProcess(query_limited_information, False, pid)
    if not handle:
        # Only "no such process" means gone; a process we may not open still runs (F-473-3).
        error_invalid_parameter = 87
        return None if ctypes.get_last_error() == error_invalid_parameter else UNREADABLE
    try:
        times = [wintypes.FILETIME() for _ in range(4)]
        if not kernel32.GetProcessTimes(handle, *(ctypes.byref(item) for item in times)):
            return None
        created = times[0]
        exit_code = wintypes.DWORD()
        still_active = 259
        if kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)) and (
            exit_code.value != still_active
        ):
            return None
        return str((created.dwHighDateTime << 32) | created.dwLowDateTime)
    finally:
        kernel32.CloseHandle(handle)


def process_start(pid: int) -> str | None:
    """When process `pid` started, as an opaque token; None if no such process is running.

    `UNREADABLE` when it runs but its start cannot be read here.
    """
    try:
        if sys.platform == "win32":
            return _windows_start(pid)
        proc = Path(f"/proc/{pid}/stat")
        if Path("/proc/self/stat").exists():
            fields = proc.read_text(encoding="utf-8", errors="replace").rsplit(")", 1)[-1].split()
            # Field 22 of stat (start time in clock ticks) is the 20th after `comm`.
            return fields[19]
        started = subprocess.run(
            ["ps", "-o", "lstart=", "-p", str(pid)], capture_output=True, text=True, check=False
        ).stdout.strip()
        return started or None
    except (OSError, IndexError, ValueError):
        return None


def _owner(marker: Path) -> dict[str, object] | None:
    """The marker's owner, or None when it names no pid and start to check (F-473-4)."""
    try:
        owner = json.loads(marker.read_text(encoding="utf-8"))
    except ValueError:
        return None
    if not isinstance(owner, dict):
        return None
    pid, started = owner.get("pid"), owner.get("started")
    if not isinstance(pid, int) or isinstance(pid, bool) or not isinstance(started, str):
        return None
    return owner


def _owner_alive(owner: dict[str, object]) -> bool:
    pid = owner["pid"]
    if not isinstance(pid, int):
        return True  # `_owner` lets only an int through; keep it if that ever changes
    return process_start(pid) in (UNREADABLE, owner["started"])


@contextmanager
def restore_staging(prefix: str) -> Iterator[str]:
    """A `TemporaryDirectory` with the owner's marker in it, so a later start can sweep it."""
    with tempfile.TemporaryDirectory(prefix=prefix) as directory:
        started = process_start(os.getpid())
        owner = {"pid": os.getpid(), "started": None if started == UNREADABLE else started}
        (Path(directory) / MARKER).write_text(json.dumps(owner), encoding="utf-8")
        yield directory


@dataclass
class Swept:
    removed: list[str] = field(default_factory=list)
    unmarked: list[str] = field(default_factory=list)
    removed_unmarked: list[str] = field(default_factory=list)
    failed: int = 0


def sweep_restore_staging(
    temp: Path | None = None,
    *,
    now: Callable[[], float] = time.time,
    alive: Callable[[dict[str, object]], bool] = _owner_alive,
) -> Swept:
    """Remove marked restore folders older than a day whose process is gone, unmarked ones after a week."""
    root = Path(temp if temp is not None else tempfile.gettempdir())
    result = Swept()
    with os.scandir(root) as entries:
        names = sorted(entry.name for entry in entries if entry.name.startswith(PREFIXES))
    for name in names:
        folder = root / name
        try:
            info = os.lstat(folder)
            reparse = getattr(info, "st_file_attributes", 0) & getattr(
                stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0
            )
            if stat.S_ISLNK(info.st_mode) or reparse or not stat.S_ISDIR(info.st_mode):
                continue
            if now() - info.st_mtime < MIN_AGE_SECONDS:
                continue
            marker = folder / MARKER
            # A marker without a pid and start to check counts as none: the week rule.
            owner = _owner(marker) if marker.is_file() else None
            if owner is None:
                if now() - info.st_mtime < UNMARKED_MIN_AGE_SECONDS:
                    result.unmarked.append(name)
                    continue
                shutil.rmtree(folder)
                result.removed_unmarked.append(name)
                continue
            if alive(owner):
                continue
            shutil.rmtree(folder)
            result.removed.append(name)
        except FileNotFoundError:
            continue
        except (OSError, ValueError):
            result.failed += 1
    return result


def start_restore_sweep(log: Callable[[str, str, dict[str, object]], None]) -> threading.Thread:
    """Sweep beside the start; it never delays or fails one."""

    def sweep() -> None:
        try:
            swept = sweep_restore_staging()
            if swept.removed or swept.failed:
                log(
                    "info",
                    "storage.restore_staging_swept",
                    {"removed": len(swept.removed), "failed": swept.failed},
                )
            for name in swept.removed_unmarked:
                log("info", "storage.restore_staging_unmarked_removed", {"folder": name})
            if swept.unmarked:
                log("info", "storage.restore_staging_unmarked", {"kept": len(swept.unmarked)})
        except Exception as exc:  # noqa: BLE001 -- housekeeping never ends a server
            log("warning", "storage.restore_staging_swept", {"error_type": type(exc).__name__})

    thread = threading.Thread(target=sweep, name="restore-staging-sweep", daemon=True)
    thread.start()
    return thread


__all__ = [
    "MARKER",
    "MIN_AGE_SECONDS",
    "PREFIXES",
    "UNMARKED_MIN_AGE_SECONDS",
    "UNREADABLE",
    "Swept",
    "process_start",
    "restore_staging",
    "start_restore_sweep",
    "sweep_restore_staging",
]
