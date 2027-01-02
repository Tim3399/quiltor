"""Runs the sweep of unused map images beside the server, one per opened world (D-781)."""

from __future__ import annotations

import threading
from collections.abc import Callable
from contextlib import AbstractContextManager
from dataclasses import dataclass, field

from quiltor.application.observability import StructuredLogger
from quiltor.application.place_map_sweep import MapImageSweep
from quiltor.application.worlds.lifecycle_locks import WorldLifecycleLocks
from quiltor.application.worlds.types import OpenedWorld


@dataclass(slots=True)
class MapImageSweeps:
    sweep: MapImageSweep
    open_world: Callable[[str, str], OpenedWorld | None]
    lock: AbstractContextManager[object]
    lifecycle: WorldLifecycleLocks
    logger: StructuredLogger
    stop: threading.Event = field(default_factory=threading.Event)
    # Changed under `lock` only.
    running: dict[str, threading.Thread] = field(default_factory=dict)

    def opened(self, world: OpenedWorld, owner_sub: str) -> None:
        """Called under `lock` when a person opens a world; never fails or delays the opening."""

        world_id = world.summary.id
        earlier = self.running.get(world_id)
        if self.stop.is_set() or (earlier is not None and earlier.is_alive()):
            return
        try:
            candidates = self.sweep.candidates(world)
            if not candidates:
                return
            thread = threading.Thread(
                target=self._run,
                args=(world, owner_sub, candidates),
                name="map-image-sweep",
                daemon=True,
            )
            thread.start()
        except Exception as error:  # noqa: BLE001 -- housekeeping never keeps a world shut
            self._failed(world_id, error)
            return
        # Only a started thread: `close` joins every one of them.
        self.running[world_id] = thread

    def _run(self, world: OpenedWorld, owner_sub: str, candidates: set[str]) -> None:
        world_id = world.summary.id
        try:
            unkept = self.sweep.unkept(world, candidates, self.stop.is_set)
            if not unkept:
                return
            with self.lifecycle.looking_up(world_id), self.lock:
                # Opened again: it may be in the trash, removed or restored by now.
                reopened = self.open_world(world_id, owner_sub)
                if reopened is None:
                    return
                outcome = self.sweep.remove(reopened, unkept)
            if outcome.removed:
                self.logger.event(
                    "info", "storage.map_images_removed", world_id=world_id, removed=outcome.removed
                )
            if outcome.sync_error is not None:
                self.logger.event(
                    "warning",
                    "sync.baseline_not_saved",
                    world_id=world_id,
                    error_type=type(outcome.sync_error).__name__,
                )
        except Exception as error:  # noqa: BLE001 -- housekeeping never ends a server
            self._failed(world_id, error)

    def _failed(self, world_id: str, error: Exception) -> None:
        self.logger.event(
            "warning",
            "storage.map_images_kept",
            world_id=world_id,
            error_type=type(error).__name__,
        )

    def close(self, timeout: float) -> None:
        self.stop.set()
        with self.lock:
            running = list(self.running.values())
        for thread in running:
            thread.join(timeout=timeout)


__all__ = ["MapImageSweeps"]
