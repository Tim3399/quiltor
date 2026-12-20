"""Where the desktop window's web view keeps its local storage and cookies (T-458).

Left to itself pywebview opens the window in private mode: whatever the page stores is gone when
the window closes, and on Windows a second window -- the PDF export's -- deletes the first one's
cookies. So the window is never private, and on Windows and Linux it gets a folder of its own.

Cookies know no port. Two Quiltor windows on one folder would share them, and the second start
would sign the first one out. The lasting folder therefore belongs to whoever listens on the usual
port; any other window gets a disposable one, deleted when it closes. Storage is bound to the
origin, port included, so a window on another port could not see what is kept here anyway.

macOS has one store per application and pywebview takes no path there. Never private either: its
private mode empties that whole store, the usual port's drafts included. What a window on another
port stores stays on disk there, but under a port no later start gets again: it is not kept (T-476).

Nothing in here may keep the window from opening. What goes wrong costs the lasting folder, not
the start.
"""

from __future__ import annotations

import errno
import os
import re
import shutil
import stat
import tempfile
import time
import uuid
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from quiltor.infrastructure.platform import system
from quiltor.infrastructure.platform.adapters.file_locks import try_lock, unlock
from quiltor.infrastructure.platform.ports import AppDirectories
from quiltor.infrastructure.platform.process_presence import start_lock

#: `temporary` gives every window a disposable folder: the way out when the lasting one is damaged
#: and the window stays empty.
STORAGE_VARIABLE = "QUILTOR_WINDOW_STORAGE"
TEMPORARY = "temporary"

#: How long another start's work on the disposable folders is waited for.
LOCK_SECONDS = 2.0
#: The web view's own processes hold their files a moment longer than the window lives.
RELEASE_SECONDS = 3.0
_POLL_SECONDS = 0.1
_NAME = "quiltor-window-"
_LOCK_FILE = re.compile(rf"({_NAME}[0-9a-f]{{32}})\.lock")


@dataclass(slots=True)
class WindowStorage:
    """What `webview.start` is told, and what is to be cleared away afterwards."""

    #: None: the platform's own place.
    path: Path | None
    #: Gone when the window closes; what is written there is not kept.
    disposable: bool
    private_mode: bool = False
    #: macOS off the usual port: written to the application's store, under a port that changes.
    port_of_its_own: bool = False
    _lock: int | None = None

    @property
    def kept(self) -> bool:
        """A later start finds what the page stores now: what the page is told (T-476)."""
        return not self.disposable and not self.port_of_its_own

    def __post_init__(self) -> None:
        if self.private_mode and self.path is not None:
            raise ValueError("pywebview deletes a private window's folder when it closes.")

    def start_arguments(self) -> dict[str, Any]:
        arguments: dict[str, Any] = {"private_mode": self.private_mode}
        if self.path is not None:
            arguments["storage_path"] = str(self.path)
        return arguments

    def release(self, seconds: float = RELEASE_SECONDS) -> None:
        """After the window closed. What cannot go yet goes with a later start."""
        if not self.disposable or self.path is None:
            return
        deadline = time.monotonic() + seconds
        while not _removed(self.path) and time.monotonic() < deadline:
            time.sleep(_POLL_SECONDS)
        if self._lock is not None:
            unlock(self._lock)
            os.close(self._lock)
            self._lock = None
            if not os.path.lexists(self.path):
                with suppress(OSError):
                    _lock_path(self.path).unlink()


def window_storage(
    directories: AppDirectories, *, lasting: bool, os_name: str | None = None
) -> WindowStorage:
    """`lasting`: this process listens on the usual port, so the lasting folder is its own."""
    if (os_name or system.os_name()) == "macos":
        return WindowStorage(None, disposable=False, port_of_its_own=not lasting)
    # Beside the logs: on this machine only, and outside the data folder people copy as a backup.
    base = directories.logs.parent
    if lasting and os.environ.get(STORAGE_VARIABLE, "").strip() != TEMPORARY:
        folder = _lasting_folder(base / "webview")
        if folder is not None:
            return WindowStorage(folder, disposable=False)
    return _disposable(base / "webview-temp")


def _require_plain_folder(folder: Path) -> None:
    """A link or junction would lead the web view, or a deletion, somewhere else."""
    info = folder.lstat()
    reparse = getattr(info, "st_file_attributes", 0) & getattr(
        stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0
    )
    if not stat.S_ISDIR(info.st_mode) or reparse:
        raise OSError(errno.ENOTDIR, "The window's storage is not a plain folder.")


def _only_for_this_user(folder: Path) -> None:
    if os.name != "nt":  # Windows: inherited from the user's own folder
        folder.chmod(0o700)


def _lasting_folder(folder: Path) -> Path | None:
    try:
        folder.mkdir(parents=True, exist_ok=True)
        _require_plain_folder(folder)
        _only_for_this_user(folder)
        with tempfile.TemporaryFile(dir=folder):
            pass
    except OSError:
        return None
    return folder


def _disposable(parent: Path) -> WindowStorage:
    """A folder of this window's own, made, locked and judged under one lock.

    Without it another start could take the folder for a dead process's in the moment between
    making and locking it. Where the lock is not to be had, nothing is cleared away and the
    folder is made in the system's temporary folder; a later start that has the lock looks there
    too. Where no file can be locked at all, a window that is killed leaves its folder for good.
    """
    # A system may have no usable temporary folder at all (F-458-7); the window opens anyway.
    temporary: Path | None = None
    with suppress(OSError):
        temporary = Path(tempfile.gettempdir())
    with suppress(OSError):
        parent.mkdir(parents=True, exist_ok=True)
        _require_plain_folder(parent)
        with start_lock(parent, seconds=LOCK_SECONDS) as held:
            if held:
                storage = _locked_folder(parent)
                _sweep(parent)
                if temporary is not None:
                    _sweep(temporary)
                return storage
    if temporary is not None:
        # Outside the lock, and safe all the same: the file is locked before there is a folder,
        # only a folder with an unlocked file beside it is ever cleared away, and a lock on a file
        # a sweeper removed meanwhile is not taken for one (_locked_folder).
        with suppress(OSError):
            return _locked_folder(temporary)
        with suppress(OSError):
            return WindowStorage(Path(tempfile.mkdtemp(prefix=_NAME)), disposable=True)
    # Not even a temporary folder: what pywebview makes of it is the last resort.
    return WindowStorage(None, disposable=True, private_mode=True)


def _lock_path(folder: Path) -> Path:
    return folder.with_name(f"{folder.name}.lock")


def _locked_folder(parent: Path) -> WindowStorage:
    folder = parent / f"{_NAME}{uuid.uuid4().hex}"
    descriptor = os.open(_lock_path(folder), os.O_RDWR | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        if not try_lock(descriptor):
            raise OSError(errno.ENOLCK, "The lock of a fresh file was refused.")
        # F-458-8: between the open and the lock a sweeper may have judged the file unlocked and
        # removed it. On POSIX the lock then holds a file nobody can find, and the folder would
        # never be cleared away. Only a lock on the file that is still there counts.
        if not _still_there(descriptor, _lock_path(folder)):
            raise OSError(errno.ENOENT, "The lock file went before it was locked.")
        folder.mkdir()
        _only_for_this_user(folder)
    except OSError:
        os.close(descriptor)
        with suppress(OSError):
            _lock_path(folder).unlink()
        raise
    return WindowStorage(folder, disposable=True, _lock=descriptor)


def _still_there(descriptor: int, path: Path) -> bool:
    """Whether `path` is still the file `descriptor` has open."""
    try:
        found = os.stat(path)
    except FileNotFoundError:
        return False
    return os.path.samestat(os.fstat(descriptor), found)


def _sweep(parent: Path) -> None:
    """Delete what ended windows left. Call it under the lock of the disposable folders."""
    with suppress(OSError):
        for path in sorted(parent.glob(f"{_NAME}*.lock")):
            match = _LOCK_FILE.fullmatch(path.name)
            if match:
                with suppress(OSError):
                    _sweep_one(path, parent / match.group(1))


def _ours(path: Path) -> bool:
    """The system's temporary folder is everybody's; another user's files are not touched.

    Where there are no user ids (Windows), the temporary folder is the user's own.
    """
    user = getattr(os, "getuid", None)
    return user is None or path.lstat().st_uid == user()


def _sweep_one(lock: Path, folder: Path) -> None:
    if not stat.S_ISREG(lock.lstat().st_mode) or not _ours(lock):
        return
    if os.path.lexists(folder) and not _ours(folder):
        return
    descriptor = os.open(lock, os.O_RDWR)
    try:
        if not try_lock(descriptor):
            return
        gone = _removed(folder)
        unlock(descriptor)
    finally:
        os.close(descriptor)
    if gone:
        lock.unlink()


def _removed(folder: Path) -> bool:
    """Whether the folder is gone now; never through a link."""
    try:
        _require_plain_folder(folder)
        shutil.rmtree(folder)
    except FileNotFoundError:
        pass
    except OSError:
        return False
    return not os.path.lexists(folder)


__all__ = ["STORAGE_VARIABLE", "TEMPORARY", "WindowStorage", "window_storage"]
