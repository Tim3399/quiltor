"""Narrowing of decoded JSON values, the one place in domain and application that casts.

Data that crossed a JSON boundary arrives as `object`. `isinstance(value, dict)` narrows it
only to `dict[Unknown, Unknown]`, which strict type checking rejects, and the usual way out
-- `cast` or `Any` -- turns the check off for everything downstream.

`as_object` and `as_array` do the check and the narrowing together. The `cast` below is safe
because it follows the runtime test: JSON object keys are strings, so an object whose keys
are not all `str` is refused here rather than trusted. Nested values stay `object` and are
narrowed in turn where they are read.

Rule: no `cast` anywhere else in `quiltor.domain` or `quiltor.application`. Needing one means
a value should go through `as_object`, `as_mapping` or `as_array` instead.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import cast

type JsonObject = dict[str, object]

# The largest integer JavaScript, the other reader of these documents, holds exactly (2^53 - 1).
MAX_SAFE_INTEGER = 9_007_199_254_740_991


def as_object(value: object) -> JsonObject | None:
    """The value itself as a `JsonObject`, or None if it is not a dict with only str keys."""

    if not isinstance(value, dict):
        return None
    entries = cast("dict[object, object]", value)
    if not all(isinstance(key, str) for key in entries):
        return None
    return cast("JsonObject", value)


def as_mapping(value: object) -> Mapping[str, object] | None:
    """The value itself as a read-only `Mapping[str, object]`, or None if it is not one.

    For transport boundaries that accept any mapping rather than only a decoded `dict`. As
    in `as_object`, a mapping with a key that is not a `str` is refused.
    """

    if not isinstance(value, Mapping):
        return None
    entries = cast("Mapping[object, object]", value)
    if not all(isinstance(key, str) for key in entries):
        return None
    return cast("Mapping[str, object]", value)


def as_array(value: object) -> list[object] | None:
    """The value itself as a list of unnarrowed items, or None if it is not a list."""

    if not isinstance(value, list):
        return None
    return cast("list[object]", value)


def object_rows(value: object) -> list[JsonObject]:
    """The objects of a decoded JSON list; other items are skipped, anything else is empty."""

    return [row for item in as_array(value) or [] if (row := as_object(item)) is not None]


def text_field(row: JsonObject, key: str) -> str:
    """The string under `key`, or "" if it is missing or not a string."""

    value = row.get(key)
    return value if isinstance(value, str) else ""


__all__ = [
    "MAX_SAFE_INTEGER",
    "JsonObject",
    "as_array",
    "as_mapping",
    "as_object",
    "object_rows",
    "text_field",
]
