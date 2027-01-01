"""macOS host primitives. Importable on every operating system."""

from __future__ import annotations

import functools
import logging
import os
import platform
import subprocess
import tempfile
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any

from quiltor.infrastructure.platform.adapters.linux import ps_start, run_ps
from quiltor.infrastructure.platform.adapters.no_follow import DescriptorFolders
from quiltor.infrastructure.platform.adapters.process_locks import ByteRangeLocks, PosixRanges
from quiltor.infrastructure.platform.constants import APP_NAME
from quiltor.infrastructure.platform.ports import AppDirectories, Refusal

_LOG = logging.getLogger(__name__)

TRAY_SUPPORTS_BACKGROUND_THREAD = False
WEB_VIEW_CAN_BE_MISSING = False
# os.rename onto an existing file replaces it.
RENAME_REFUSES_EXISTING_TARGET = False
# A folder is made and written in through descriptors opened with O_SEARCH and O_NOFOLLOW (T-642, T-651).
MAKES_DIRECTORIES_WITHOUT_FOLLOWING_LINKS = True
hold_directory_no_follow = DescriptorFolders("O_SEARCH")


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


def ask_author(title: str, texts: Mapping[str, str]) -> bool:
    """Only Windows asks before there is a window."""
    return False


def take_page_messages(window: Any, take: Callable[[Any], None]) -> None:
    """Hand every message of the page to `take`, which must not raise, instead of to pywebview.

    pywebview's own handler has no `try`, and an error in it, called by WebKit, ends the process.
    WebKit lets the handler of a name be replaced; pywebview sets its own while it builds the
    window, on the main thread, and then waits for `before_show` before it loads a page. Where
    that fails, the window opens all the same and the log says so: pywebview's own line goes to
    a stderr the installed app does not have.
    """

    def replace() -> None:
        from webview.platforms.cocoa import (  # pyright: ignore[reportMissingImports] -- desktop extra
            BrowserView,
        )

        handler = _page_messages().alloc().init()
        handler.take = take
        view = BrowserView.instances[window.uid].webview
        controller = view.configuration().userContentController()
        controller.removeScriptMessageHandlerForName_("jsBridge")
        controller.addScriptMessageHandler_name_(handler, "jsBridge")  # and keeps it

    def replace_or_say_so() -> None:
        try:
            replace()
        except Exception as error:  # noqa: BLE001 - whatever a changed pywebview or WebKit raises
            _LOG.error(
                "The handler of the page's messages could not be replaced (%s).",
                type(error).__name__,
            )

    window.events.before_show += replace_or_say_so


@functools.lru_cache(maxsize=1)
def _page_messages() -> Any:
    """Once: a second class of the same name in one process is an error."""
    from Foundation import NSObject  # pyright: ignore[reportMissingImports] -- pyobjc

    class QuiltorPageMessages(NSObject):  # pyright: ignore[reportUntypedBaseClass]
        def userContentController_didReceiveScriptMessage_(self, _controller, message) -> None:
            self.take(message.body())

    return QuiltorPageMessages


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
    return ps_start(pid, PS)


def process_start_unpinned(pid: int) -> str | None:
    """The start as 3.26.3 read it, in this process's own time zone and locale."""
    return run_ps(pid, PS, None)


def os_name() -> str:
    return "macos"


def machine_arch() -> str:
    return "arm64" if is_apple_silicon() else "x64"


@functools.cache
def process_locks() -> ByteRangeLocks:
    return ByteRangeLocks(PosixRanges())
