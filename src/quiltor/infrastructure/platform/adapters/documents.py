"""Atomic file writing for hosts that write to a path the user chose."""

from __future__ import annotations

import os
import secrets
import stat
from contextlib import suppress
from pathlib import Path


def write_atomically(target: Path, payload: bytes) -> None:
    """Replace ``target`` with ``payload`` in one step, or leave it as it was.

    The parent directory must exist. A failure removes the temporary file. A replaced file
    keeps its permission bits; a new one gets those of an ordinary write.
    """
    try:
        mode = stat.S_IMODE(target.stat().st_mode)
    except FileNotFoundError:
        mode = None
    # The name holds nothing of the target's, so the longest allowed name still works. Not
    # mkstemp: it creates 0600, while os.open applies the umask without anyone reading it
    # (os.umask changes it for every thread of the process).
    temporary = target.parent / f".qt-{secrets.token_hex(8)}"
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0)
    handle = os.open(temporary, flags, 0o666 if mode is None else 0o600)
    try:
        with os.fdopen(handle, "wb") as stream:
            if mode is not None:
                # Before the content arrives. A file system may refuse; the export still counts.
                with suppress(OSError):
                    os.chmod(temporary, mode)
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, target)
    except BaseException:
        # Windows does not remove a read-only file.
        with suppress(OSError):
            os.chmod(temporary, 0o600)
        temporary.unlink(missing_ok=True)
        raise


__all__ = ["write_atomically"]
