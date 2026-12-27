"""Making a folder without following a link on the way (T-642).

A check of the path and a later `mkdir` by path leave a window: another process can put a link in
place of a parent in between, and `mkdir` then makes the folder behind it. On POSIX each component
is therefore opened relative to the one before it with `O_NOFOLLOW`, and the next one is made in
that descriptor: what was looked at is what the folder is made in.

The walk starts at the root, not at a folder the caller trusts: every part is opened for search
only (`O_PATH` on Linux, `O_SEARCH` on macOS), which needs no more right than mkdir by path
needed, so no ancestor has to be readable and none has to be trusted.

Not on Windows. T-642 closes the window on Linux and macOS only. Windows has no `dir_fd` in
Python, so there the folder is made by path: a junction or link put in place of a part between the
caller's checks still gets the folder in its target, and the caller's second check refuses only
afterwards (F-642s2-2, not fixed).
"""

from __future__ import annotations

import contextlib
import os
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class DescriptorFolders:
    """Makes `path` and its missing parents, never through a link.

    `search` names the `os` flag that opens a folder one may only pass through, without the right
    to read it: `O_PATH` on Linux, `O_SEARCH` (`O_EXEC | O_DIRECTORY`, macOS SDK `sys/fcntl.h`) on
    macOS. `O_RDONLY` needs the right to read every folder from the root down, which mkdir by path
    never needed (F-642s1-1), so it only stands in where this Python was built without the flag
    (F-642s4-1). A link is refused either way.

    A link (or anything that is not a folder) at any component, from the root down, raises
    OSError with errno ELOOP or ENOTDIR, and nothing is made behind it.
    """

    search: str

    def __call__(self, path: Path) -> None:
        flags = (
            getattr(os, self.search, os.O_RDONLY)
            | getattr(os, "O_DIRECTORY", 0)
            | getattr(os, "O_NOFOLLOW", 0)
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
        finally:
            os.close(folder)


def make_directories_by_path(path: Path) -> None:
    """Make `path` and its missing parents by path: a link swapped in meanwhile is followed."""

    path.mkdir(parents=True, exist_ok=True)


__all__ = ["DescriptorFolders", "make_directories_by_path"]
