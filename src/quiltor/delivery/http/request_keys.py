"""The client's key for one request, as the routes accept it (T-431)."""

from __future__ import annotations

import re

_KEY = re.compile(r"[A-Za-z0-9-]{8,64}")


def parse_request_key(value: object) -> str | None:
    """The key when it has the accepted shape, otherwise None.

    A key is only a help for recognising a repeated request: one that does not fit is
    ignored, never answered with an error, so it can never keep an action from happening.
    Keys stay out of logs.
    """

    return value if isinstance(value, str) and _KEY.fullmatch(value) else None


__all__ = ["parse_request_key"]
