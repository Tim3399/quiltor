"""Ports used by synchronization orchestration."""

from __future__ import annotations

from typing import Any, Protocol


class SyncStateStore(Protocol):
    def load(self, world_id: str, endpoint: str, account_id: str) -> dict[str, Any] | None: ...
    def save(
        self, world_id: str, endpoint: str, account_id: str, state: dict[str, Any]
    ) -> None: ...


__all__ = ["SyncStateStore"]
