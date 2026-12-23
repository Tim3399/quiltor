"""macOS host primitives. Importable on every operating system."""

from __future__ import annotations

import functools
import os
import platform
import subprocess
import tempfile
from pathlib import Path

from quiltor.infrastructure.platform.adapters.process_locks import ByteRangeLocks, PosixRanges
from quiltor.infrastructure.platform.constants import APP_NAME, PROCESS_START_UNREADABLE
from quiltor.infrastructure.platform.ports import AppDirectories, Refusal

TRAY_SUPPORTS_BACKGROUND_THREAD = False
# os.rename onto an existing file replaces it.
RENAME_REFUSES_EXISTING_TARGET = False


def app_directories() -> AppDirectories:
    home = Path.home()
    support = home / "Library" / "Application Support" / APP_NAME
    return AppDirectories(
        data=support / "data",
        config=home / "Library" / "Preferences" / APP_NAME,
        cache=home / "Library" / "Caches" / APP_NAME,
        models=support / "models",
        logs=home / "Library" / "Logs" / APP_NAME,
        temp=Path(tempfile.gettempdir()) / APP_NAME,
    )


def reveal_in_file_manager(path: Path) -> None:
    try:
        # macOS-only pyobjc; does not resolve where the type check runs.
        from AppKit import NSURL, NSWorkspace  # pyright: ignore[reportMissingImports]
    except ImportError:
        subprocess.run(["open", str(path)], check=False)
        return
    NSWorkspace.sharedWorkspace().activateFileViewerSelectingURLs_(
        [NSURL.fileURLWithPath_(str(path))]
    )


def who_refuses(path: str) -> Refusal:
    return "rights"  # an open file is never refused here


def spawn_flags() -> int:
    return 0


def bind_child_lifetime(process: object) -> None:
    return None


def executable_name(stem: str) -> str:
    return stem


def strip_quarantine(path: Path) -> None:
    subprocess.run(["xattr", "-dr", "com.apple.quarantine", str(path)], capture_output=True)


@functools.lru_cache(maxsize=1)
def is_apple_silicon() -> bool:
    if platform.machine().lower() in ("arm64", "aarch64"):
        return True
    try:
        result = subprocess.run(
            ["sysctl", "-n", "sysctl.proc_translated"],
            capture_output=True,
            text=True,
            timeout=5,
        )
        return result.returncode == 0 and result.stdout.strip() == "1"
    except Exception:  # noqa: BLE001 - any probe failure means "not available"
        return False


def in_os_app_package() -> bool:
    return bool(os.environ.get("APP_SANDBOX_CONTAINER_ID"))


#: By path: a PATH without /bin must not make every process look gone.
PS = "/bin/ps"


def process_start(pid: int) -> str | None:
    """macOS has no /proc: the start `ps` reports."""
    # `lstart` is local time in the locale's words: pin both, so every process reads the same.
    return _ps_start(pid, {**os.environ, "LC_ALL": "C", "TZ": "UTC"})


def process_start_unpinned(pid: int) -> str | None:
    """The start as 3.26.3 read it, in this process's own time zone and locale."""
    return _ps_start(pid, None)


def _ps_start(pid: int, env: dict[str, str] | None) -> str | None:
    try:
        started = subprocess.run(
            [PS, "-o", "lstart=", "-p", str(pid)],
            capture_output=True,
            text=True,
            check=False,
            env=env,
        ).stdout.strip()
    except OSError:  # not startable: nothing is known about the process
        return PROCESS_START_UNREADABLE
    return started or None


def os_name() -> str:
    return "macos"


def machine_arch() -> str:
    return "arm64" if is_apple_silicon() else "x64"


@functools.cache
def process_locks() -> ByteRangeLocks:
    return ByteRangeLocks(PosixRanges())
