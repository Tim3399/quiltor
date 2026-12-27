"""Ports used by synchronization orchestration."""

from __future__ import annotations

from typing import Any, Protocol


class SyncStateStore(Protocol):
    def load(self, world_id: str, endpoint: str, account_id: str) -> dict[str, Any] | None: ...
    def of_world(self, world_id: str) -> list[tuple[str, str, dict[str, Any]]]:
        """Every state of one world, as (endpoint, account id, state)."""
        ...

    def save(
        self, world_id: str, endpoint: str, account_id: str, state: dict[str, Any]
    ) -> None: ...


__all__ = ["SyncStateStore"]
