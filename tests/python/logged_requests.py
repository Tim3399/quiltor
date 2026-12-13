"""Wait for the log lines of requests a live server has already answered.

The `http.access` and `http.error` lines go out after the answer, so a client can read an
answer before its lines exist. A test that reads the log right then reads half of it:
what it looks for may be missing, and what must not be there may come a moment later.
"""

from __future__ import annotations

import threading
from collections import Counter
from collections.abc import Iterator
from contextlib import contextmanager
from unittest.mock import patch

from quiltor.hosts.web import server
from tests.python.request_timeout import REQUEST_TIMEOUT


@contextmanager
def logged_requests(*routes: str) -> Iterator[None]:
    """Leave the block only once the server has logged one request per route named.

    `routes` are the names the log uses: a path without its query, or `unmatched_api`. No
    earlier request of the test may have gone to one of them, its late line would count.
    """
    missing = Counter(routes)
    changed = threading.Condition()
    original = server.Handler._log_request

    def traced(handler, context, *args, **kwargs) -> None:
        try:
            original(handler, context, *args, **kwargs)
        finally:
            with changed:
                missing[context.route] -= 1
                changed.notify_all()

    def complete() -> bool:
        return all(count <= 0 for count in missing.values())

    with patch.object(server.Handler, "_log_request", traced):
        yield
        with changed:
            if not changed.wait_for(complete, timeout=REQUEST_TIMEOUT):
                raise AssertionError(f"the server never logged: {dict(+missing)}")


__all__ = ["logged_requests"]
