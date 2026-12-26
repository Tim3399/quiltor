"""Making a folder without following a link on the way (T-642).

A check of the path and a later `mkdir` by path leave a window: another process can put a link in
place of a parent in between, and `mkdir` then makes the folder behind it. On POSIX each component
is therefore opened relative to the one before it with `O_NOFOLLOW`, and the next one is made in
that descriptor: what was looked at is what the folder is made in.

Windows has no `dir_fd` in Python; there the folder is made by path, and the caller's checks
before and after are all there is.
"""

from __future__ import annotations

import contextlib
import os
from pathlib import Path

# O_PATH (Linux) opens a folder one may only pass through; elsewhere it needs read access.
_OPEN_FOLDER = (
    getattr(os, "O_PATH", os.O_RDONLY)
    | getattr(os, "O_DIRECTORY", 0)
    | getattr(os, "O_NOFOLLOW", 0)
    | getattr(os, "O_CLOEXEC", 0)
)


def make_directories_by_descriptor(path: Path) -> None:
    """Make `path` and its missing parents, never through a link.

    A link (or anything that is not a folder) at any component, from the root down, raises
    OSError with errno ELOOP or ENOTDIR, and nothing is made behind it.
    """

    anchor, *names = Path(os.path.abspath(path)).parts
    folder = os.open(anchor, _OPEN_FOLDER)
    try:
        for name in names:
            try:
                child = os.open(name, _OPEN_FOLDER, dir_fd=folder)
            except FileNotFoundError:
                # Made in between: the open below looks at what is there now.
                with contextlib.suppress(FileExistsError):
                    os.mkdir(name, 0o777, dir_fd=folder)
                child = os.open(name, _OPEN_FOLDER, dir_fd=folder)
            os.close(folder)
            folder = child
    finally:
        os.close(folder)


def make_directories_by_path(path: Path) -> None:
    """Make `path` and its missing parents by path: a link swapped in meanwhile is followed."""

    path.mkdir(parents=True, exist_ok=True)


__all__ = ["make_directories_by_descriptor", "make_directories_by_path"]
