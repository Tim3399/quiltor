"""Selected operating-system adapter.

This module is intentionally the only production module that branches on
``sys.platform``.  Distribution policy is *not* inferred here; it comes from a
build profile in :mod:`quiltor.infrastructure.platform.runtime_target`.
"""

from __future__ import annotations

import io
import sys
from typing import cast

from quiltor.infrastructure.platform.adapters import linux, macos, windows
from quiltor.infrastructure.platform.constants import APP_NAME


def _select():
    if sys.platform == "darwin":
        return macos
    if sys.platform == "win32":
        return windows
    return linux


_impl = _select()

TRAY_SUPPORTS_BACKGROUND_THREAD = _impl.TRAY_SUPPORTS_BACKGROUND_THREAD
WEB_VIEW_CAN_BE_MISSING = _impl.WEB_VIEW_CAN_BE_MISSING
RENAME_REFUSES_EXISTING_TARGET = _impl.RENAME_REFUSES_EXISTING_TARGET
MAKES_DIRECTORIES_WITHOUT_FOLLOWING_LINKS = _impl.MAKES_DIRECTORIES_WITHOUT_FOLLOWING_LINKS
hold_directory_no_follow = _impl.hold_directory_no_follow
ask_author = _impl.ask_author
take_page_messages = _impl.take_page_messages
app_directories = _impl.app_directories
reveal_in_file_manager = _impl.reveal_in_file_manager
spawn_flags = _impl.spawn_flags
bind_child_lifetime = _impl.bind_child_lifetime
executable_name = _impl.executable_name
strip_quarantine = _impl.strip_quarantine
is_apple_silicon = _impl.is_apple_silicon
in_os_app_package = _impl.in_os_app_package
os_name = _impl.os_name
machine_arch = _impl.machine_arch
process_start = _impl.process_start
process_start_unpinned = _impl.process_start_unpinned
who_refuses = _impl.who_refuses
process_locks = _impl.process_locks


def force_utf8_streams() -> None:
    for stream in (sys.stdout, sys.stderr):
        if stream and stream.encoding and stream.encoding.lower() != "utf-8":
            # The interpreter's standard streams are TextIOWrapper; typeshed says TextIO.
            cast(io.TextIOWrapper, stream).reconfigure(encoding="utf-8")


__all__ = [
    "APP_NAME",
    "MAKES_DIRECTORIES_WITHOUT_FOLLOWING_LINKS",
    "RENAME_REFUSES_EXISTING_TARGET",
    "TRAY_SUPPORTS_BACKGROUND_THREAD",
    "WEB_VIEW_CAN_BE_MISSING",
    "app_directories",
    "ask_author",
    "bind_child_lifetime",
    "executable_name",
    "force_utf8_streams",
    "hold_directory_no_follow",
    "in_os_app_package",
    "is_apple_silicon",
    "machine_arch",
    "os_name",
    "process_locks",
    "process_start",
    "process_start_unpinned",
    "reveal_in_file_manager",
    "spawn_flags",
    "strip_quarantine",
    "take_page_messages",
    "who_refuses",
]
