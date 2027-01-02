"""Windows host primitives. Importable on every operating system."""

from __future__ import annotations

import functools
import os
import platform
import subprocess
import sys
import tempfile
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any, cast

from quiltor.infrastructure.platform.adapters.no_follow import hold_directory_by_path
from quiltor.infrastructure.platform.adapters.process_locks import ByteRangeLocks, WindowsRanges
from quiltor.infrastructure.platform.constants import APP_NAME, PROCESS_START_UNREADABLE
from quiltor.infrastructure.platform.ports import AppDirectories, Refusal

TRAY_SUPPORTS_BACKGROUND_THREAD = True
# WebView2 is a part of its own, and old or stripped systems lack it.
WEB_VIEW_CAN_BE_MISSING = True
# os.rename onto an existing file fails (WinError 183) instead of replacing it.
RENAME_REFUSES_EXISTING_TARGET = True
# Python has no dir_fd here: a folder is made and written in by path, and a junction swapped in
# between the caller's checks still gets it. T-642 and T-651 do not close this on Windows.
MAKES_DIRECTORIES_WITHOUT_FOLLOWING_LINKS = False
hold_directory_no_follow = hold_directory_by_path
# ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION
SHARING_VIOLATIONS = (32, 33)


def app_directories() -> AppDirectories:
    root = Path.home() / APP_NAME
    local = Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData" / "Local")) / APP_NAME
    return AppDirectories(
        data=root / "data",
        config=local / "config",
        cache=local / "cache",
        models=root / "models",
        logs=local / "logs",
        temp=Path(tempfile.gettempdir()) / APP_NAME,
    )


def reveal_in_file_manager(path: Path) -> None:
    if sys.platform != "win32":
        raise OSError("Opening a path with its default handler is implemented for Windows only.")
    os.startfile(str(path))  # noqa: S606 - opens a local path with its default handler


def ask_author(title: str, texts: Mapping[str, str]) -> bool:
    """A native message with OK and Cancel, in German or English like Windows itself."""
    import ctypes

    windll = getattr(ctypes, "windll", None)
    if windll is None:
        return False
    german = windll.kernel32.GetUserDefaultUILanguage() & 0x3FF == 0x07
    ok_cancel, error_icon, to_front = 0x1, 0x10, 0x10000
    answer = windll.user32.MessageBoxW(
        None, texts["de" if german else "en"], title, ok_cancel | error_icon | to_front
    )
    return answer == 1


def who_refuses(path: str) -> Refusal:
    """Why an open of `path` was refused a moment ago.

    open() reports a held file and a read-only one with the same errno and no WinError; the
    system itself tells them apart. Opens an existing file and changes nothing.
    """
    if sys.platform != "win32":
        return "rights"
    import _winapi

    share_everything = 0x1 | 0x2 | 0x4
    for access in (_winapi.GENERIC_READ, _winapi.GENERIC_READ | _winapi.GENERIC_WRITE):
        try:
            handle = _winapi.CreateFile(
                path, access, share_everything, 0, _winapi.OPEN_EXISTING, 0, 0
            )
        except OSError as error:
            return "holder" if error.winerror in SHARING_VIOLATIONS else "rights"
        _winapi.CloseHandle(handle)
    return "nobody"


def spawn_flags() -> int:
    return getattr(subprocess, "CREATE_NO_WINDOW", 0)


def bind_child_lifetime(process: object) -> None:
    """Bind a child to a Windows Job Object with KILL_ON_JOB_CLOSE."""
    if sys.platform != "win32":
        return
    import ctypes
    from ctypes import wintypes

    job_object_extended_limit_information = 9
    kill_on_job_close = 0x00002000
    process_terminate = 0x0001
    process_set_quota = 0x0100

    class BasicLimitInformation(ctypes.Structure):
        _fields_ = [
            ("PerProcessUserTimeLimit", ctypes.c_int64),
            ("PerJobUserTimeLimit", ctypes.c_int64),
            ("LimitFlags", wintypes.DWORD),
            ("MinimumWorkingSetSize", ctypes.c_size_t),
            ("MaximumWorkingSetSize", ctypes.c_size_t),
            ("ActiveProcessLimit", wintypes.DWORD),
            ("Affinity", ctypes.c_size_t),
            ("PriorityClass", wintypes.DWORD),
            ("SchedulingClass", wintypes.DWORD),
        ]

    class IoCounters(ctypes.Structure):
        _fields_ = [
            (name, ctypes.c_uint64)
            for name in (
                "ReadOperationCount",
                "WriteOperationCount",
                "OtherOperationCount",
                "ReadTransferCount",
                "WriteTransferCount",
                "OtherTransferCount",
            )
        ]

    class ExtendedLimitInformation(ctypes.Structure):
        _fields_ = [
            ("BasicLimitInformation", BasicLimitInformation),
            ("IoInfo", IoCounters),
            ("ProcessMemoryLimit", ctypes.c_size_t),
            ("JobMemoryLimit", ctypes.c_size_t),
            ("PeakProcessMemoryUsed", ctypes.c_size_t),
            ("PeakJobMemoryUsed", ctypes.c_size_t),
        ]

    kernel32 = ctypes.windll.kernel32
    job = kernel32.CreateJobObjectW(None, None)
    if not job:
        return
    info = ExtendedLimitInformation()
    info.BasicLimitInformation.LimitFlags = kill_on_job_close
    kernel32.SetInformationJobObject(
        job,
        job_object_extended_limit_information,
        ctypes.byref(info),
        ctypes.sizeof(info),
    )
    # The port takes `object` so other adapters accept anything; here it is a Popen.
    pid = cast("subprocess.Popen[bytes]", process).pid
    handle = kernel32.OpenProcess(process_terminate | process_set_quota, False, pid)
    if handle:
        kernel32.AssignProcessToJobObject(job, handle)
        kernel32.CloseHandle(handle)


def executable_name(stem: str) -> str:
    return f"{stem}.exe"


def take_page_messages(window: Any, take: Callable[[Any], None]) -> None:
    """Nothing to replace: pywebview catches and logs the errors of its handler here."""
    return None


def strip_quarantine(path: Path) -> None:
    return None


def is_apple_silicon() -> bool:
    return False


@functools.lru_cache(maxsize=1)
def in_os_app_package() -> bool:
    if sys.platform != "win32":
        return False
    appmodel_error_no_package = 15700
    try:
        import ctypes
        from ctypes import wintypes

        length = wintypes.UINT(0)
        result = ctypes.windll.kernel32.GetCurrentPackageFullName(ctypes.byref(length), None)
        return result != appmodel_error_no_package
    except Exception:  # noqa: BLE001 - any probe failure means "not packaged"
        return False


def process_start_unpinned(pid: int) -> str | None:
    """Only a token from `ps` ever depended on the reader's settings."""
    return None


def process_start(pid: int) -> str | None:
    """The creation time kernel32 reports; None once the process has exited."""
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
        if ctypes.get_last_error() == error_invalid_parameter:
            return None
        return PROCESS_START_UNREADABLE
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


def os_name() -> str:
    return "windows"


def machine_arch() -> str:
    return "arm64" if platform.machine().lower() in ("arm64", "aarch64") else "x64"


@functools.cache
def process_locks() -> ByteRangeLocks:
    return ByteRangeLocks(WindowsRanges())
