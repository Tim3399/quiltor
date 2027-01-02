"""World catalogue and ownership use cases."""

from __future__ import annotations

from pathlib import Path

from quiltor.application.telemetry import UseCaseObserver
from quiltor.application.worlds.ports import WorldRepository
from quiltor.application.worlds.types import (
    OpenedWorld,
    PublicWorld,
    WorldPaths,
    WorldRestore,
    WorldSummary,
)


class WorldUseCases:
    def __init__(self, worlds: WorldRepository, observer: UseCaseObserver) -> None:
        self._worlds = worlds
        self._observer = observer

    @property
    def data_directory(self) -> Path:
        return self._worlds.data_directory

    @property
    def worlds_directory(self) -> Path:
        return self._worlds.worlds_directory

    def prepare(self) -> None:
        with self._observer.observe("persistence", "prepare"):
            self._worlds.prepare()

    def is_valid_id(self, world_id: str) -> bool:
        return self._worlds.is_valid_id(world_id)

    def list(self, owner_sub: str | None = None) -> list[PublicWorld]:
        return [world.public() for world in self._worlds.list(owner_sub)]

    def list_trash(self, owner_sub: str) -> list[PublicWorld]:
        return [world.public() for world in self._worlds.list_trash(owner_sub)]

    def list_previews(self, owner_sub: str) -> list[PublicWorld]:
        return [world.public() for world in self._worlds.list_previews(owner_sub)]

    def create(
        self, title: str, backup_url: str, owner_sub: str, request_key: str | None = None
    ) -> PublicWorld:
        with self._observer.observe("persistence", "create_world"):
            return self._worlds.create(title, backup_url, owner_sub, request_key).public()

    def find_requested(
        self, title: str, backup_url: str, owner_sub: str, request_key: str
    ) -> PublicWorld | None:
        """The world an earlier call with this key made, or None (T-431)."""
        with self._observer.observe("persistence", "find_requested_world"):
            found = self._worlds.find_requested(title, backup_url, owner_sub, request_key)
            return found.public() if found else None

    def create_preview(self, title: str, owner_sub: str) -> WorldSummary:
        """A world marked as a preview of the example world, hidden from the list."""
        with self._observer.observe("persistence", "create_preview"):
            return self._worlds.create_preview(title, owner_sub)

    def require_owner(self, world_id: str, owner_sub: str | None) -> None:
        """PermissionError for another account's world, FileNotFoundError for none."""
        self._worlds.require_owner(world_id, owner_sub)

    def discard_preview(self, world_id: str, owner_sub: str | None) -> None:
        """Remove a preview; ValueError when the world has become real meanwhile."""
        with self._observer.observe("persistence", "discard_preview"):
            self._worlds.discard_preview(world_id, owner_sub)

    def expired_previews(self) -> list[str]:
        with self._observer.observe("persistence", "expired_previews"):
            return self._worlds.expired_previews()

    def finish_promotion(self, world_id: str) -> PublicWorld:
        """After the first change of a preview: a real world with a title of its own."""
        with self._observer.observe("persistence", "finish_promotion"):
            return self._worlds.finish_promotion(world_id).public()

    def rename(self, world_id: str, title: str, owner_sub: str) -> PublicWorld:
        """Another title for the owner's world; its documents and their revisions stay."""
        with self._observer.observe("persistence", "rename_world"):
            return self._worlds.rename(world_id, title, owner_sub).public()

    def set_backup_url(self, world_id: str, backup_url: str) -> str:
        """Store the world's own sync target; empty removes it. Returns the stored value."""
        with self._observer.observe("persistence", "set_backup_url"):
            return self._worlds.set_backup_url(world_id, backup_url)

    def open(self, world_id: str, owner_sub: str | None = None) -> OpenedWorld:
        with self._observer.observe("persistence", "open_world"):
            return self._worlds.open(world_id, owner_sub)

    def open_if_there(self, world_id: str, owner_sub: str) -> OpenedWorld | None:
        """None for a world that is gone or in the trash: for the caller that is no failure."""
        with self._observer.observe("persistence", "open_world"):
            try:
                return self._worlds.open(world_id, owner_sub)
            except FileNotFoundError:
                return None

    def bring_back(self, world_id: str) -> bool:
        """Whether a world whose file was put aside is at its place again. Under the lock."""
        return self._worlds.bring_back(world_id)

    def paths_for(self, world_id: str) -> WorldPaths:
        return self._worlds.paths_for(world_id)

    def delete(self, world_id: str, owner_sub: str) -> bool:
        """Whether this call changed anything; False means the world was already where wanted."""
        with self._observer.observe("persistence", "delete_world"):
            return self._worlds.delete(world_id, owner_sub)

    def restore(self, world_id: str, owner_sub: str) -> WorldRestore:
        with self._observer.observe("persistence", "restore_world"):
            return self._worlds.restore(world_id, owner_sub)

    def purge(self, world_id: str, owner_sub: str, deleted_at: str | None = None) -> bool:
        """`deleted_at`: the trash entry meant; a request for one that is gone changes nothing."""
        with self._observer.observe("persistence", "purge_world"):
            if deleted_at:
                return self._worlds.purge(world_id, owner_sub, deleted_at)
            return self._worlds.purge(world_id, owner_sub)

    def purge_damaged(self, world_id: str, owner_sub: str) -> bool:
        """A world that cannot be opened has no trash; it goes for good at once (T-439-2)."""
        with self._observer.observe("persistence", "purge_damaged_world"):
            return self._worlds.purge_damaged(world_id, owner_sub)

    def is_gone(self, world_id: str) -> bool:
        """Whether no file of the world is left, in the trash or put aside included."""
        return self._worlds.is_gone(world_id)

    def assign_owner(self, world_id: str, owner_sub: str) -> None:
        self._worlds.assign_owner(world_id, owner_sub)


__all__ = ["WorldUseCases"]
