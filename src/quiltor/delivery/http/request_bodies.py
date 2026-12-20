"""What the routes that read fields of a JSON body require of it (T-516)."""

from __future__ import annotations

from typing import Any

from quiltor.application.errors import RequestInvalid


class BodyNotAnObject(RequestInvalid):
    """The body is valid JSON, but a list, a text, a number or null: 400 `request.invalid`."""

    def __init__(self) -> None:
        super().__init__("The request body must be a JSON object.")


def json_object(payload: Any) -> dict[str, Any]:
    """The payload itself when it is an object; otherwise it is refused before it is used."""

    if not isinstance(payload, dict):
        raise BodyNotAnObject
    return payload


__all__ = ["BodyNotAnObject", "json_object"]
