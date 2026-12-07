"""Assistant interaction-log adapters backed by the assistant application slice."""

from __future__ import annotations

import threading
from typing import Any

from quiltor.application.assistant import AssistantAuditUseCases


class LockedAssistantInteractionLogger:
    """Records under the world lifecycle lock, then the application lock: that order (T-501).

    `record` opens the world, which may migrate it and so make a database that is missing;
    a preview left meanwhile would come back as a real world.
    """

    def __init__(
        self,
        assistant: AssistantAuditUseCases,
        lock: threading.Lock,
        lifecycle: threading.RLock | None = None,
    ) -> None:
        self._assistant = assistant
        self._lock = lock
        self._lifecycle = lifecycle if lifecycle is not None else threading.RLock()

    def record(
        self,
        question: str,
        response: dict[str, Any] | None = None,
        *,
        error: str = "",
        owner_sub: str,
        world_id: str,
        engine: str = "server",
    ) -> str:
        with self._lifecycle, self._lock:
            return self._assistant.record(
                owner_sub, world_id, question, response, error=error, engine=engine
            )


class ApplicationAssistantWorldAccess:
    """The worker's lookups, each under the world lifecycle lock (T-501).

    Opening a world may make its database; without the lock a preview discarded while the
    worker looked it up came back as a real, listed world. Never called under app.lock.
    """

    def __init__(
        self, assistant: AssistantAuditUseCases, lifecycle: threading.RLock | None = None
    ) -> None:
        self._assistant = assistant
        self._lifecycle = lifecycle if lifecycle is not None else threading.RLock()

    def exists(self, owner_sub: str, world_id: str) -> bool:
        with self._lifecycle:
            return self._assistant.world_exists(owner_sub, world_id)

    def revision(self, owner_sub: str, world_id: str) -> int:
        with self._lifecycle:
            return self._assistant.world_revision(owner_sub, world_id)

    def revisions(self, owner_sub: str, world_id: str) -> dict[str, int]:
        with self._lifecycle:
            return self._assistant.world_revisions(owner_sub, world_id)


__all__ = ["ApplicationAssistantWorldAccess", "LockedAssistantInteractionLogger"]
