"""Low-level operating-system primitives used by concrete host adapters."""

from __future__ import annotations

from collections.abc import Callable, Mapping
from contextlib import AbstractContextManager
from pathlib import Path
from typing import Any, BinaryIO, Literal, Protocol, runtime_checkable

from quiltor.infrastructure.platform.ports.directories import AppDirectories
from quiltor.infrastructure.platform.ports.process_locks import ProcessLocks

# Who stands behind a refused open: another program holding the file, the rights to it (or it is
# not there), or nobody any more.
Refusal = Literal["holder", "rights", "nobody"]


class HeldDirectory(Protocol):
    """A folder that stays the one that was looked at while files are written in it."""

    def open(self, name: str, mode: Literal["r+b", "a+b"]) -> BinaryIO:
        """The file `name` in it, to read and write; an empty one is made where there is none."""
        ...

    def put(self, name: str, payload: bytes, *, prefix: str) -> None:
        """Make `payload` the content of `name` in one step, on disk before it gets the name.

        `prefix` names the file it is written to first, which is gone again if this fails.
        """
        ...

    def names(self) -> list[str]:
        """The names in it."""
        ...

    def modified(self, name: str) -> float:
        """When the content of `name` last changed; a link is not followed."""
        ...

    def remove(self, name: str) -> None:
        """Take the file `name` out of it."""
        ...

    def sync(self) -> None:
        """Put the folder's list of names on disk, where the system can do that."""
        ...


@runtime_checkable
class SystemAdapter(Protocol):
    TRAY_SUPPORTS_BACKGROUND_THREAD: bool
    WEB_VIEW_CAN_BE_MISSING: bool
    RENAME_REFUSES_EXISTING_TARGET: bool
    MAKES_DIRECTORIES_WITHOUT_FOLLOWING_LINKS: bool

    def app_directories(self) -> AppDirectories: ...

    def reveal_in_file_manager(self, path: Path) -> None: ...

    def who_refuses(self, path: str) -> Refusal: ...

    def spawn_flags(self) -> int: ...

    def bind_child_lifetime(self, process: object) -> None: ...

    def executable_name(self, stem: str) -> str: ...

    def ask_author(self, title: str, texts: Mapping[str, str]) -> bool: ...

    def take_page_messages(self, window: Any, take: Callable[[Any], None]) -> None:
        """Let `take` have the page's messages where an error in pywebview's handler is fatal."""
        ...

    def strip_quarantine(self, path: Path) -> None: ...

    def is_apple_silicon(self) -> bool: ...

    def in_os_app_package(self) -> bool: ...

    def os_name(self) -> str: ...

    def process_locks(self) -> ProcessLocks:
        """The one lock table of this process for locks across processes (T-536)."""
        ...

    def machine_arch(self) -> str: ...

    def hold_directory_no_follow(self, path: Path) -> AbstractContextManager[HeldDirectory]:
        """Make `path` and its missing parents, and hold it to write in.

        Where `MAKES_DIRECTORIES_WITHOUT_FOLLOWING_LINKS`, nothing is ever made or written behind
        a link. One met on the way, even one put there while this runs, raises OSError (ELOOP or
        ENOTDIR). One put in place of a component while the folder is held raises nothing: the
        writes go on in the folder that was opened, wherever it is by then, so a caller who needs
        them at `path` looks at it again afterwards.
        """
        ...

    def process_start(self, pid: int) -> str | None:
        """When `pid` started, as an opaque token; None if no such process runs.

        `PROCESS_START_UNREADABLE` when it runs but its start cannot be read here.
        """
        ...

    def process_start_unpinned(self, pid: int) -> str | None:
        """The token in the form 3.26.3 wrote it where that differs, else None."""
        ...


__all__ = ["HeldDirectory", "Refusal", "SystemAdapter"]
