"""Making a folder and writing in it without following a link on the way (T-642, T-651).

A check of the path and a later write by path leave a window: another process can put a link in
place of a parent in between, and the write then lands behind it. On POSIX each component is
therefore opened relative to the one before it with `O_NOFOLLOW`, a missing one is made in that
descriptor, and the last one stays open while files are written relative to it: what was looked at
is what is written in, wherever the name leads by then.

The walk starts at the root, not at a folder the caller trusts: every part is opened for search
only (`O_PATH` on Linux, `O_SEARCH` on macOS), which needs no more right than a write by path
needed, so no ancestor has to be readable and none has to be trusted.

Not on Windows, which has no `dir_fd` in Python: there everything is done by path, and a junction
or link put in place of a part between the caller's checks still gets the folder or the file in
its target; the caller's next check refuses only afterwards (F-642s2-2, not fixed).
"""

from __future__ import annotations

import contextlib
import os
import secrets
import sys
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO, Literal, cast

_NO_FOLLOW = getattr(os, "O_NOFOLLOW", 0)
#: `O_EXEC` of the macOS SDK (`sys/fcntl.h`), which with `O_DIRECTORY` is `O_SEARCH`.
_MACOS_O_EXEC = 0x40000000
_NEW_FILE = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0)


def search_flag(name: str) -> int:
    """The `os` flag `name`, which opens a folder one may only pass through.

    CPython names `O_SEARCH` only where the SDK it was built with has it; the Python of the
    shipped macOS app has no such name, but the kernel knows the value, so it is used there all the
    same (F-642s4-1). Elsewhere `O_RDONLY` stands in, which needs the right to read the folder.
    """
    flag = getattr(os, name, None)
    if flag is not None:
        return flag
    if name == "O_SEARCH" and sys.platform == "darwin":
        return _MACOS_O_EXEC | os.O_DIRECTORY
    return os.O_RDONLY


class _Directory:
    """What both ways of holding a folder share; they differ in how a name in it is reached."""

    def _descriptor(self, name: str, flags: int, permissions: int) -> int:
        raise NotImplementedError

    def _rename(self, name: str, target: str) -> None:
        raise NotImplementedError

    def _remove(self, name: str) -> None:
        raise NotImplementedError

    def names(self) -> list[str]:
        raise NotImplementedError

    def modified(self, name: str) -> float:
        raise NotImplementedError

    def sync(self) -> None:
        raise NotImplementedError

    def remove(self, name: str) -> None:
        self._remove(name)

    def open(self, name: str, mode: Literal["r+b", "a+b"]) -> BinaryIO:
        return cast(
            BinaryIO,
            open(
                name,
                mode,
                opener=lambda _name, flags: self._descriptor(name, flags | os.O_CREAT, 0o666),
            ),
        )

    def put(self, name: str, payload: bytes, *, prefix: str) -> None:
        # Eight characters, as `tempfile` adds them: the sweep of a later start knows the form.
        staged = f"{prefix}{secrets.token_hex(4)}"
        descriptor = self._descriptor(staged, _NEW_FILE, 0o600)
        try:
            with os.fdopen(descriptor, "wb") as handle:
                handle.write(payload)
                handle.flush()
                os.fsync(handle.fileno())
            self._rename(staged, name)
        except BaseException:
            with contextlib.suppress(OSError):
                self._remove(staged)
            raise


@dataclass(frozen=True)
class DescriptorDirectory(_Directory):
    """A folder held by its descriptor: a link put in place of it, or of a parent, gets nothing."""

    folder: int

    def _descriptor(self, name: str, flags: int, permissions: int) -> int:
        return os.open(name, flags | _NO_FOLLOW, permissions, dir_fd=self.folder)

    def _rename(self, name: str, target: str) -> None:
        os.replace(name, target, src_dir_fd=self.folder, dst_dir_fd=self.folder)

    def _remove(self, name: str) -> None:
        os.unlink(name, dir_fd=self.folder)

    @contextmanager
    def _readable(self) -> Iterator[int]:
        # The held descriptor only searches: listing and syncing need one that reads.
        descriptor = os.open(".", os.O_RDONLY | getattr(os, "O_DIRECTORY", 0), dir_fd=self.folder)
        try:
            yield descriptor
        finally:
            os.close(descriptor)

    def names(self) -> list[str]:
        with self._readable() as descriptor:
            return os.listdir(descriptor)

    def modified(self, name: str) -> float:
        return os.stat(name, dir_fd=self.folder, follow_symlinks=False).st_mtime

    def sync(self) -> None:
        with self._readable() as descriptor:
            os.fsync(descriptor)


@dataclass(frozen=True)
class PathDirectory(_Directory):
    """A folder named by its path: a link swapped in meanwhile is followed."""

    folder: Path

    def _descriptor(self, name: str, flags: int, permissions: int) -> int:
        return os.open(self.folder / name, flags, permissions)

    def _rename(self, name: str, target: str) -> None:
        os.replace(self.folder / name, self.folder / target)

    def _remove(self, name: str) -> None:
        os.unlink(self.folder / name)

    def names(self) -> list[str]:
        return os.listdir(self.folder)

    def modified(self, name: str) -> float:
        return os.lstat(self.folder / name).st_mtime

    def sync(self) -> None:
        # Windows has neither this flag nor a folder handle to sync; its file system decides
        # when the names land.
        directory = getattr(os, "O_DIRECTORY", None)
        if directory is None:
            return
        descriptor = os.open(self.folder, os.O_RDONLY | directory)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)


@dataclass(frozen=True)
class DescriptorFolders:
    """Holds `path`, made with its missing parents where it is not there, never through a link.

    `search` names the `os` flag that opens a folder one may only pass through, without the right
    to read it: `O_PATH` on Linux, `O_SEARCH` on macOS, there also where this Python has no name for
    it (`search_flag`). `O_RDONLY` would need the right to read every folder from the root down,
    which mkdir by path never needed (F-642s1-1). A link is refused either way.

    A link (or anything that is not a folder) at any component, from the root down, raises
    OSError with errno ELOOP or ENOTDIR, and nothing is made behind it.
    """

    search: str

    @contextmanager
    def __call__(self, path: Path) -> Iterator[DescriptorDirectory]:
        flags = (
            search_flag(self.search)
            | getattr(os, "O_DIRECTORY", 0)
            | _NO_FOLLOW
            | getattr(os, "O_CLOEXEC", 0)
        )
        anchor, *names = Path(os.path.abspath(path)).parts
        folder = os.open(anchor, flags)
        try:
            for name in names:
                try:
                    child = os.open(name, flags, dir_fd=folder)
                except FileNotFoundError:
                    # Made in between: the open below looks at what is there now.
                    with contextlib.suppress(FileExistsError):
                        os.mkdir(name, 0o777, dir_fd=folder)
                    child = os.open(name, flags, dir_fd=folder)
                os.close(folder)
                folder = child
            yield DescriptorDirectory(folder)
        finally:
            os.close(folder)


@contextmanager
def hold_directory_by_path(path: Path) -> Iterator[PathDirectory]:
    """The same by path: a link swapped in meanwhile is followed."""

    path.mkdir(parents=True, exist_ok=True)
    yield PathDirectory(path)


__all__ = [
    "DescriptorDirectory",
    "DescriptorFolders",
    "PathDirectory",
    "hold_directory_by_path",
    "search_flag",
]
