"""When an unused map image goes: opening the world, a month later, and only if nothing kept
refers to it (D-781).

It deletes stored data, so every doubt keeps the image. The world itself says which images it
has not referred to for the whole grace period; every kept version and every local backup is
then asked too, and one that cannot be read keeps everything. The files of versions and backups
are never changed: they hold their images themselves.
"""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path
from typing import Protocol

from quiltor.application.backups.types import WorldBackupContext
from quiltor.application.place_maps import PlaceMapUseCases, RemovedImages
from quiltor.application.worlds.types import OpenedWorld


class KeptVersions(Protocol):
    def context(
        self,
        world_id: str,
        endpoint_url: str,
        database: Path,
        manuscripts: Path,
        profiles: Path,
        title: str = "",
    ) -> WorldBackupContext: ...

    def noted_images(self, context: WorldBackupContext, /) -> set[str]:
        """The images known to be kept by a version that is still there, without reading one."""
        ...

    def map_images(
        self, context: WorldBackupContext, wanted: set[str], stopped: Callable[[], bool], /
    ) -> set[str]:
        """Those of `wanted` any version refers to; KeptCopyUnreadable when one cannot be read."""
        ...


class KeptBackups(Protocol):
    def noted_images(self, backups: Path) -> set[str]:
        """The images known to be kept by a backup that is still there, without reading one."""
        ...

    def map_images(self, backups: Path, wanted: set[str], stopped: Callable[[], bool]) -> set[str]:
        """Those of `wanted` any local backup refers to; KeptCopyUnreadable when one cannot be
        read."""
        ...


class SyncedContent(Protocol):
    def removing_images(
        self, context: WorldBackupContext, remove: Callable[[], int]
    ) -> RemovedImages: ...


class MapImageSweep:
    def __init__(
        self,
        place_maps: PlaceMapUseCases,
        versions: KeptVersions,
        backups: KeptBackups,
        synced: SyncedContent,
    ) -> None:
        self._place_maps = place_maps
        self._versions = versions
        self._backups = backups
        self._synced = synced

    def candidates(self, world: OpenedWorld) -> set[str]:
        """What the world itself no longer refers to. Quick; the caller holds the world."""

        if world.summary.preview:
            return set()  # nobody's world yet: looking at it must not write it
        return self._place_maps.unreferenced(world.paths.documents.database)

    def unkept(
        self,
        world: OpenedWorld,
        candidates: set[str],
        stopped: Callable[[], bool] = lambda: False,
    ) -> set[str]:
        """Those of `candidates` no version and no backup refers to.

        It may read every one of them, so the caller holds no lock. A version or backup made
        meanwhile needs no look: it can only refer to an image the world referred to meanwhile,
        and that restarts the image's grace period.
        """

        context, backups = self._context(world), world.paths.documents.backups
        left = candidates - self._versions.noted_images(context)
        left -= self._backups.noted_images(backups)
        if left:
            left -= self._versions.map_images(context, left, stopped)
        if left:
            left -= self._backups.map_images(backups, left, stopped)
        return set() if stopped() else left

    def remove(self, world: OpenedWorld, unkept: set[str]) -> RemovedImages:
        """Remove them, if the world still agrees. The caller holds the world."""

        database = world.paths.documents.database
        return self._synced.removing_images(
            self._context(world),
            lambda: self._place_maps.forget_unreferenced(unkept, database),
        )

    def _context(self, world: OpenedWorld) -> WorldBackupContext:
        location = world.paths.documents
        return self._versions.context(
            world.summary.id,
            world.summary.backup_url,
            location.database,
            location.manuscript_mirrors,
            location.story_world_mirrors,
            title=world.summary.title,
        )


__all__ = ["KeptBackups", "KeptVersions", "MapImageSweep", "SyncedContent"]
