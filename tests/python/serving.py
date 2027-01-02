"""A web server of a test, served on a thread of its own until the test stops it."""

from __future__ import annotations

import threading
from collections.abc import Callable
from socketserver import BaseServer


def serve(httpd: BaseServer) -> Callable[[], None]:
    """Serve `httpd` at once; the returned function stops it and waits for its thread."""
    # The short interval is how soon the server notices that it is to stop.
    thread = threading.Thread(
        target=httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
    )
    thread.start()

    def stop() -> None:
        httpd.shutdown()
        httpd.server_close()
        thread.join(timeout=5)

    return stop
