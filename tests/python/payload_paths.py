"""Changes to one place of a payload, named by its path."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any


def step(target: Any, key: Any) -> Any:
    """One path step; ``"@id"`` picks the list entry with that id, so cases survive reordering."""

    if isinstance(key, str) and key.startswith("@"):
        return next(entry for entry in target if entry["id"] == key[1:])
    return target[key]


def set_path(path: tuple[Any, ...], value: object) -> Callable[[dict[str, Any]], None]:
    """A change that puts `value` at `path` of a payload."""

    def apply(payload: dict[str, Any]) -> None:
        target: Any = payload
        for key in path[:-1]:
            target = step(target, key)
        target[path[-1]] = value

    return apply
