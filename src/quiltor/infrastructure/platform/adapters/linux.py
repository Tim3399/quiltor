"""Linux host primitives and POSIX fallback."""

from __future__ import annotations

import functools
import os
import platform
import subprocess
import tempfile
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any

from quiltor.infrastructure.platform.adapters.no_follow import DescriptorFolders
from quiltor.infrastructure.platform.adapters.process_locks import ByteRangeLocks, PosixRanges
from quiltor.infrastructure.platform.constants import APP_NAME, PROCESS_START_UNREADABLE
from quiltor.infrastructure.platform.ports import AppDirectories, Refusal

TRAY_SUPPORTS_BACKGROUND_THREAD = True
WEB_VIEW_CAN_BE_MISSING = False
# os.rename onto an existing file replaces it.
RENAME_REFUSES_EXISTING_TARGET = False
# A folder is made and written in through descriptors opened with O_PATH and O_NOFOLLOW (T-642, T-651).
MAKES_DIRECTORIES_WITHOUT_FOLLOWING_LINKS = True
hold_directory_no_follow = DescriptorFolders("O_PATH")


def app_directories() -> AppDirectories:
    home = Path.home()
    legacy = home / ".quiltor"
    return AppDirectories(
        data=legacy / "data",
        config=Path(os.environ.get("XDG_CONFIG_HOME", home / ".config")) / "quiltor",
        cache=Path(os.environ.get("XDG_CACHE_HOME", home / ".cache")) / "quiltor",
        models=legacy / "models",
        logs=Path(os.environ.get("XDG_STATE_HOME", home / ".local" / "state")) / "quiltor" / "logs",
        temp=Path(tempfile.gettempdir()) / APP_NAME,
    )


def reveal_in_file_manager(path: Path) -> None:
    subprocess.run(["xdg-open", str(path)], check=False)


def who_refuses(path: str) -> Refusal:
    return "rights"  # an open file is never refused here


def spawn_flags() -> int:
    return 0


def bind_child_lifetime(process: object) -> None:
    return None


def executable_name(stem: str) -> str:
    return stem


def ask_author(title: str, texts: Mapping[str, str]) -> bool:
    """Only Windows asks before there is a window."""
    return False


def take_page_messages(window: Any, take: Callable[[Any], None]) -> None:
    """Nothing to replace: GTK logs an error of the handler and goes on."""
    return None


def strip_quarantine(path: Path) -> None:
    return None


def is_apple_silicon() -> bool:
    return False


def in_os_app_package() -> bool:
    return False


def process_start(pid: int) -> str | None:
    """Field 22 of /proc/<pid>/stat; `ps` where there is no /proc."""
    if Path("/proc/self/stat").exists():
        stat = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8", errors="replace")
        # Field 22 of stat (start time in clock ticks) is the 20th after `comm`.
        return stat.rsplit(")", 1)[-1].split()[19]
    return ps_start(pid)


def process_start_unpinned(pid: int) -> str | None:
    """The start as 3.26.3 read it from `ps`; None where /proc gives the token."""
    if Path("/proc/self/stat").exists():
        return None
    return run_ps(pid, "ps", None)


def ps_start(pid: int, program: str = "ps") -> str | None:
    """The start `ps` reports, on every POSIX system; None when the process is gone."""
    # `lstart` is local time in the locale's words: pin both, so every process reads the same.
    return run_ps(pid, program, {**os.environ, "LC_ALL": "C", "TZ": "UTC"})


def run_ps(pid: int, program: str, env: dict[str, str] | None) -> str | None:
    """`ps lstart` of `pid` with `env`, the caller's own when None."""
    try:
        started = subprocess.run(
            [program, "-o", "lstart=", "-p", str(pid)],
            capture_output=True,
            text=True,
            check=False,
            env=env,
        ).stdout.strip()
    except OSError:  # not startable: nothing is known about the process
        return PROCESS_START_UNREADABLE
    return started or None


def os_name() -> str:
    return "linux"


def machine_arch() -> str:
    return "arm64" if platform.machine().lower() in ("arm64", "aarch64") else "x64"


@functools.cache
def process_locks() -> ByteRangeLocks:
    return ByteRangeLocks(PosixRanges())
