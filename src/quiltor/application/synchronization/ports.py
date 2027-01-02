"""Ports used by synchronization orchestration."""

from __future__ import annotations

from typing import Protocol

from quiltor.application.synchronization.types import SavedSync


class SyncStateStore(Protocol):
    def load(self, world_id: str, endpoint: str, account_id: str) -> SavedSync | None: ...
    def of_world(self, world_id: str) -> list[tuple[str, str, SavedSync]]:
        """Every state of one world, as (endpoint, account id, state)."""
        ...

    def save(self, world_id: str, endpoint: str, account_id: str, state: SavedSync) -> None: ...


__all__ = ["SyncStateStore"]
