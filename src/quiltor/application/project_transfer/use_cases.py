from __future__ import annotations

from quiltor.application.project_transfer.ports import ProjectTransferRepository
from quiltor.application.project_transfer.types import PublicProjectTransferPreview
from quiltor.application.telemetry import UseCaseObserver
from quiltor.application.worlds.types import PublicWorld


class ProjectTransferUseCases:
    def __init__(self, repository: ProjectTransferRepository, observer: UseCaseObserver) -> None:
        self._repository = repository
        self._observer = observer

    def export(self, world_id: str, owner_sub: str) -> tuple[str, bytes]:
        with self._observer.observe("persistence", "export_project"):
            return self._repository.export(world_id, owner_sub)

    def preview(self, archive: bytes) -> PublicProjectTransferPreview:
        with self._observer.observe("persistence", "preview_project_import"):
            return self._repository.preview(archive).public()

    def import_archive(
        self, archive: bytes, owner_sub: str, request_key: str | None = None
    ) -> PublicWorld:
        with self._observer.observe("persistence", "import_project"):
            return self._repository.import_archive(archive, owner_sub, request_key).public()

    def find_requested(
        self, owner_sub: str, archive: bytes, request_key: str
    ) -> PublicWorld | None:
        """The world an earlier import with this key made, or None (T-431)."""
        with self._observer.observe("persistence", "find_requested_import"):
            found = self._repository.find_requested(owner_sub, archive, request_key)
            return found.public() if found else None


__all__ = ["ProjectTransferUseCases"]
