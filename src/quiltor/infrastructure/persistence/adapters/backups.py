"""Filesystem/SQLite adapter for local safety copies and readable mirrors."""

from __future__ import annotations

import errno
import os
from collections.abc import Callable
from pathlib import Path

from quiltor.application.backups.types import CopyCheck, LocalBackup, RestoreLookup, RestoreRequest
from quiltor.application.observability import StructuredLogger
from quiltor.application.place_maps import KeptCopyUnreadable
from quiltor.domain.json_values import JsonObject
from quiltor.domain.manuscript import chapters_in_tree_order
from quiltor.infrastructure.persistence import map_image_keepers, mirror
from quiltor.infrastructure.persistence.mirror_adoption import adopt_mirrors
from quiltor.infrastructure.persistence.sqlite import restore, restore_receipts
from quiltor.infrastructure.persistence.sqlite.map_image_references import ids_in_copy


class SQLiteBackupRepository:
    def __init__(self, structured_logger: StructuredLogger | None = None) -> None:
        self._structured_logger = structured_logger
        # Worlds whose copies could not be checked: said once per start, not at every save.
        self._unchecked: set[str] = set()

    def _report(self, world_id: str, check: CopyCheck) -> None:
        if self._structured_logger is None or check.health == "ok":
            return
        name = "world.damaged"
        if check.health == "unknown":
            if world_id in self._unchecked:
                return
            self._unchecked.add(world_id)
            name = "backup.check_failed"
        self._structured_logger.event("warning", name, world_id=world_id, **check.log_fields())

    def _report_rotation(self, world_id: str, error: OSError) -> None:
        if self._structured_logger is None:
            return
        self._structured_logger.event(
            "warning",
            "backup.rotation_failed",
            world_id=world_id,
            error_type=type(error).__name__,
            errno=error.errno,
            errno_name=errno.errorcode.get(error.errno) if error.errno is not None else None,
        )

    @property
    def interval_seconds(self) -> int:
        return restore.BACKUP_INTERVAL

    @property
    def keep(self) -> int:
        return restore.MAX_BACKUPS

    def backup_if_due(self, database: Path, backups: Path) -> str | None:
        return restore.backup_if_due(
            db_path=database,
            backups_dir=backups,
            report=lambda check: self._report(database.stem, check),
            report_rotation=lambda error: self._report_rotation(database.stem, error),
        )

    def keep_damaged(self, database: Path, backups: Path) -> None:
        restore.keep_damaged_world(database, backups)

    def list_local(self, backups: Path) -> list[LocalBackup]:
        return restore.list_backups(backups)

    @staticmethod
    def _rotation(backups: Path) -> list[str]:
        """The names of the backups in the rotation, newest first."""
        try:
            return restore.backup_names(backups)[::-1]
        except OSError as error:
            raise KeptCopyUnreadable("The local backups cannot be listed.") from error

    @staticmethod
    def _rotated_out(name: str, backups: Path) -> bool:
        """Whether a save removed the backup meanwhile; False when the folder cannot say."""
        try:
            return name not in os.listdir(backups)
        except OSError:
            return False

    def noted_images(self, backups: Path) -> set[str]:
        """The map images an earlier `map_images` found in a backup that is still there."""
        names = set(self._rotation(backups))
        return set(map_image_keepers.noted(backups, names, self._structured_logger))

    def map_images(self, backups: Path, wanted: set[str], stopped: Callable[[], bool]) -> set[str]:
        """Those of `wanted` any backup in the rotation refers to, noted for the next start;
        KeptCopyUnreadable when one that has to be asked cannot be read. Damaged worlds put
        aside are not in it and hold their own images."""
        names = self._rotation(backups)
        keepers: dict[str, str] = {}
        try:
            for name in names:
                if stopped() or wanted <= keepers.keys():
                    break
                try:
                    images = ids_in_copy(backups / name)
                except KeptCopyUnreadable:
                    if self._rotated_out(name, backups):
                        continue
                    raise
                keepers |= dict.fromkeys((wanted & images) - keepers.keys(), name)
        finally:
            if keepers:
                earlier = map_image_keepers.noted(backups, set(names))
                map_image_keepers.note(backups, earlier | keepers, self._structured_logger)
        return set(keepers)

    def preview_local(self, name: str, backups: Path) -> dict[str, JsonObject]:
        with restore.staged_backup(name, backups) as staged:
            return staged.documents

    def restore_local(
        self,
        name: str,
        database: Path,
        backups: Path,
        previous_revisions: dict[str, int],
        request: RestoreRequest | None = None,
    ) -> None:
        restore.restore_backup(
            name,
            db_path=database,
            backups_dir=backups,
            previous_revisions=previous_revisions,
            request=request,
            report=lambda check: self._report(database.stem, check),
            report_rotation=lambda error: self._report_rotation(database.stem, error),
        )

    def find_restore(self, database: Path, key: str, owner_sub: str | None = None) -> RestoreLookup:
        return restore_receipts.find_restore(database, key, owner_sub)

    def mirror_manuscript(
        self, manuscript: JsonObject, destination: Path, *, remember: bool = True
    ) -> None:
        mirror.mirror_text(
            chapters_in_tree_order(manuscript), manuscript_dir=destination, remember=remember
        )

    def mirror_story_world(
        self, state: JsonObject, destination: Path, *, remember: bool = True
    ) -> None:
        mirror.mirror_profiles(state, profile_dir=destination, remember=remember)

    def adopt_mirrors(self, database: Path, manuscripts: Path, story_world: Path) -> None:
        adopt_mirrors(database, manuscripts, story_world)

    def safe_name(self, title: str) -> str:
        return mirror.safe_name(title)


__all__ = ["SQLiteBackupRepository"]
