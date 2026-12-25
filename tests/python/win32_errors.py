"""Win32 failures built on every platform the way Windows builds them."""

from __future__ import annotations

import errno
import os
from typing import Any, cast

# The errno CPython derives on Windows from each Win32 code the tests use (PC/errmap.h).
WIN32_ERRNO = {
    **dict.fromkeys((3, 53, 67), errno.ENOENT),
    **dict.fromkeys((5, 21, 32, 10013), errno.EACCES),
    **dict.fromkeys((55, 59, 64, 121, 1117, 1167), errno.EINVAL),
    10024: errno.EMFILE,
    10053: errno.ECONNABORTED,
    10054: errno.ECONNRESET,
}


def win32_error(winerror: int, message: str, path: str | None) -> OSError:
    """A Win32 failure as a failed call builds it, on every platform.

    On Windows this is CPython's own constructor. Elsewhere it ignores `winerror`, so the
    error is built from the errno Windows would derive (which also picks the subclass) and
    `winerror` is set by hand; the product reads both.
    """

    if os.name == "nt":
        return OSError(None, message, path, winerror)
    error = OSError(WIN32_ERRNO[winerror], message, path)
    cast(Any, error).winerror = winerror
    return error
