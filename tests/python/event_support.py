"""What a running test server logs."""

from __future__ import annotations

import contextlib
from collections.abc import Iterator
from typing import Any
from unittest.mock import patch


@contextlib.contextmanager
def logged_events(server: Any) -> Iterator[list[tuple[str, dict[str, Any]]]]:
    """The name and fields of every event `server` logs meanwhile; they still reach its log."""

    logger = server.application.observability.logger
    seen: list[tuple[str, dict[str, Any]]] = []
    original = logger.event

    def event(level: str, name: str, **fields: Any) -> None:
        seen.append((name, fields))
        original(level, name, **fields)

    with patch.object(type(logger), "event", staticmethod(event)):
        yield seen
