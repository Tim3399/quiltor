"""The names a ZIP that a person hands in may use for its members."""

from __future__ import annotations

from pathlib import PurePosixPath


def safe_member(name: str) -> bool:
    if not name or "\\" in name or name.startswith("/"):
        return False
    path = PurePosixPath(name)
    return not path.is_absolute() and all(part not in {"", ".", ".."} for part in path.parts)


__all__ = ["safe_member"]
