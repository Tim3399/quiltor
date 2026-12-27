"""Atomic file writing for hosts that write to a path the user chose."""

from __future__ import annotations

import errno
import os
import secrets
import stat
from contextlib import suppress
from pathlib import Path

from quiltor.infrastructure.platform.adapters.no_follow import search_flag

# As many links in a row as Linux follows before it reports a loop.
_MAX_LINKS = 40
# A descriptor of a link itself, to read owner and target from one object. Linux only.
_O_PATH = getattr(os, "O_PATH", None)
# Never wait for a reader of a FIFO, never take a terminal; absent where the system has none.
_PROBE_FLAGS = (
    getattr(os, "O_NOFOLLOW", 0)
    | getattr(os, "O_NONBLOCK", 0)
    | getattr(os, "O_NOCTTY", 0)
    | getattr(os, "O_BINARY", 0)
)


def write_atomically(target: Path, payload: bytes) -> None:
    """Replace ``target`` with ``payload`` in one step, or leave it as it was.

    The parent directory must exist. What the plain write of before refused is refused here
    too, before anything is created: a file this process may not open for writing (read-only,
    another account's), anything that is not a regular file, and a link that points nowhere or
    to a folder. A link at ``target`` is followed only when this account owns every link on
    the way; its file is replaced and the link stays. Another account's link is refused.

    The payload goes to ``.qt-<16 hex>`` beside the file, is synced and renamed over it; then
    the folder is synced where the system allows. A failure the process survives removes the
    temporary file. A hard kill can leave it behind with the whole payload: accepted, a sweep
    of a folder the user chose would be the larger risk.

    "Every link" means those at the file itself; links among its folders are followed. Another
    account that may rename in the link's folder can still put another of this account's links
    there. Where Python cannot read a link's target from a descriptor (macOS), a link is
    followed only in a folder that is this account's or root's and is writable by nobody else
    or sticky; a right granted by an ACL is not seen. Windows has no O_NOFOLLOW: a link put at
    the file after the walk above is followed there.

    A replaced file is a new file. It keeps its permission bits (without setuid, setgid and
    sticky) and its group where the system lets this account set it; where not, the group
    bits are dropped and others get no more than that group had. A file with a POSIX ACL
    keeps the owner's bits only, as its group bits are the ACL's mask (Linux; an ACL of macOS
    changes no mode bit). So no one reads it who could not before. It does not keep its owner,
    ACLs, extended attributes or other hard links: another name of the same file keeps the
    previous content. A new file gets the permissions of an ordinary write.

    A folder that allows no new file, or that refuses replacing a file this account may write
    (sticky bit, a file open elsewhere on Windows), gets the in-place write of before: not
    atomic, as it was.
    """
    final = _chosen_file(target)
    existing = _writable_existing(final)
    temporary = final.parent / f".qt-{secrets.token_hex(8)}"
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0)
    try:
        handle = os.open(temporary, flags, 0o666 if existing is None else 0o600)
    except PermissionError:
        _write_in_place(final, payload)
        return
    try:
        _fill(handle, payload, existing)
    except BaseException:
        _remove(temporary)
        raise
    try:
        os.replace(temporary, final)
    except PermissionError:
        _remove(temporary)
        _write_in_place(final, payload)
        return
    except BaseException:
        _remove(temporary)
        raise
    _sync_folder(final.parent)


def _chosen_file(target: Path) -> Path:
    """The file a write to ``target`` lands in, following only this account's links."""
    path = os.fspath(target)
    followed = False
    # One round more than links: the file behind the last one has to be looked at.
    for _ in range(_MAX_LINKS + 1):
        try:
            status = os.lstat(path)
        except FileNotFoundError:
            if followed:
                raise FileNotFoundError(errno.ENOENT, "The link points nowhere", path) from None
            break
        if not stat.S_ISLNK(status.st_mode):
            if not stat.S_ISREG(status.st_mode):
                raise IsADirectoryError(errno.EISDIR, "Not a regular file", path)
            break
        path = os.path.join(os.path.dirname(path), _own_link_target(path))
        followed = True
    else:
        raise OSError(errno.ELOOP, "Too many levels of links", path)
    # Only the folders are resolved: resolving the last part again would follow a link put
    # there after the check above.
    folder, name = os.path.split(path)
    return Path(os.path.realpath(folder or os.curdir)) / name


def _own_link_target(path: str) -> str:
    """Where the link at ``path`` points, if it is this account's.

    Owner and target come from the same link: from one descriptor of it, or through one
    descriptor of a folder in which no other account can swap the names.
    """
    if _O_PATH is not None:
        held = os.open(path, _O_PATH | getattr(os, "O_NOFOLLOW", 0))
        try:
            _require_own_link(os.fstat(held), path)
            return os.readlink("", dir_fd=held)
        finally:
            os.close(held)
    # Before anything by descriptor: Windows stops here, as it names no owner.
    _require_own_link(os.lstat(path), path)
    folder, name = os.path.split(path)
    # O_SEARCH (macOS) asks for no more than passing through; the folder above may be swapped,
    # so the folder is held and everything is asked of it.
    search = search_flag("O_SEARCH") | getattr(os, "O_DIRECTORY", 0)
    held = os.open(folder or os.curdir, search)
    try:
        status = os.fstat(held)
        shared = status.st_mode & 0o022 and not status.st_mode & stat.S_ISVTX
        if shared or status.st_uid not in (_this_account(), 0):
            raise PermissionError("Another account may replace the link")
        # Again, now that only this account and root can have put it there.
        _require_own_link(os.stat(name, dir_fd=held, follow_symlinks=False), path)
        return os.readlink(name, dir_fd=held)
    finally:
        os.close(held)


def _require_own_link(status: os.stat_result, path: str) -> None:
    if not stat.S_ISLNK(status.st_mode) or status.st_uid != _this_account():
        raise PermissionError("The link belongs to another account")


def _this_account() -> int | None:
    """This process's user id; ``None`` where the system names none (Windows), so that no
    link counts as this account's there."""
    geteuid = getattr(os, "geteuid", None)
    return None if geteuid is None else geteuid()


def _writable_existing(final: Path) -> tuple[int, int] | None:
    """Group and mode to keep of the file at ``final`` if this process may write it; ``None``
    if it is absent.

    The question the plain write asked, without truncating: a trial open.
    """
    try:
        handle = os.open(final, os.O_WRONLY | _PROBE_FLAGS)
    except FileNotFoundError:
        return None
    try:
        status = os.fstat(handle)
        mode = stat.S_IMODE(status.st_mode) & (0o700 if _has_acl(handle) else 0o777)
    finally:
        os.close(handle)
    if not stat.S_ISREG(status.st_mode):
        raise IsADirectoryError(errno.EISDIR, "Not a regular file", os.fspath(final))
    return status.st_gid, mode


def _has_acl(handle: int) -> bool:
    """Whether the file has a POSIX access ACL, where Python can tell (Linux)."""
    getxattr = getattr(os, "getxattr", None)
    if getxattr is None:
        return False
    try:
        getxattr(handle, "system.posix_acl_access")
    except OSError:
        return False
    return True


def _fill(handle: int, payload: bytes, existing: tuple[int, int] | None) -> None:
    try:
        stream = os.fdopen(handle, "wb")
    except BaseException:
        os.close(handle)
        raise
    with stream:
        if existing is not None:
            _take_over_access(handle, *existing)
        stream.write(payload)
        stream.flush()
        os.fsync(handle)


def _take_over_access(handle: int, group: int, mode: int) -> None:
    """Give the temporary file the replaced file's access, never wider. By descriptor only."""
    # Looked up when called: Windows has neither.
    fchown = getattr(os, "fchown", None)
    fchmod = getattr(os, "fchmod", None)
    if fchown is not None and os.fstat(handle).st_gid != group:
        with suppress(OSError):
            fchown(handle, -1, group)
        if os.fstat(handle).st_gid != group:
            # Its members now count as others: those get no more than the group had.
            mode = (mode & 0o700) | (mode & (mode >> 3) & 0o007)
    # Windows has no fchmod before Python 3.13 and keeps only a read-only flag, which the
    # trial open has refused already. A file system may refuse; the file then stays 0600.
    if fchmod is not None:
        with suppress(OSError):
            fchmod(handle, mode)


def _write_in_place(final: Path, payload: bytes) -> None:
    """The plain write of before, without following a link put at ``final`` meanwhile where
    the system has O_NOFOLLOW."""
    flags = os.O_WRONLY | os.O_CREAT | _PROBE_FLAGS
    handle = os.open(final, flags, 0o666)
    try:
        if not stat.S_ISREG(os.fstat(handle).st_mode):
            raise IsADirectoryError(errno.EISDIR, "Not a regular file", os.fspath(final))
        os.ftruncate(handle, 0)
        stream = os.fdopen(handle, "wb")
    except BaseException:
        os.close(handle)
        raise
    with stream:
        stream.write(payload)
        stream.flush()
        os.fsync(handle)


def _remove(temporary: Path) -> None:
    with suppress(OSError):
        temporary.unlink(missing_ok=True)


def _sync_folder(folder: Path) -> None:
    """Make the rename durable where the system allows syncing a folder."""
    try:
        handle = os.open(folder, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
    except OSError:
        # Windows opens no folder for os.fsync.
        return
    try:
        with suppress(OSError):
            os.fsync(handle)
    finally:
        os.close(handle)


__all__ = ["write_atomically"]
