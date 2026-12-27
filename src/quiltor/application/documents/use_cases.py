"""Document editing use cases."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from quiltor.application.backups.ports import BackupRepository
from quiltor.application.documents.ports import DocumentKind, DocumentRepository
from quiltor.application.documents.types import (
    DocumentLocation,
    DocumentSaveResult,
    DocumentWriter,
    VersionedDocument,
)
from quiltor.application.errors import InvalidApplicationInput
from quiltor.application.place_maps import PlaceMapRepository
from quiltor.application.telemetry import UseCaseObserver
from quiltor.domain.json_values import JsonObject
from quiltor.domain.manuscript import story_time_anchor_issue
from quiltor.domain.story_world.map_dimensions import map_image_ids, with_map_dimensions
from quiltor.domain.story_world.validation import valid_figures, valid_manuscript
from quiltor.domain.storyboard.validation import valid_storyboards


class InvalidDocumentState(InvalidApplicationInput):
    code = "document.invalid_state"


class InvalidChapterStoryTime(InvalidDocumentState):
    """A chapter anchor is malformed or conflicts with the canonical timeline."""

    code = "manuscript.story_time_invalid"


class DocumentUseCases:
    def __init__(
        self,
        documents: DocumentRepository,
        local_backups: BackupRepository,
        observer: UseCaseObserver,
        map_images: PlaceMapRepository,
    ) -> None:
        self._documents = documents
        self._local_backups = local_backups
        self._observer = observer
        self._map_images = map_images

    def load(self, kind: DocumentKind, database: Path) -> VersionedDocument:
        with self._observer.observe("persistence", f"load_{kind}"):
            state = self._documents.load(kind, database)
            if kind == "figures":
                state = self._sized_maps(state, database)
            return VersionedDocument(state, self._documents.revision(kind, database))

    def revisions(self, database: Path) -> dict[str, int]:
        """The stored revision of every document, without reading one (T-447).

        The caller holds the application lock, so the three belong together.
        """
        if not self._documents.exists(database):
            raise FileNotFoundError("This world does not exist.")
        return self._documents.revision_checkpoint(database)

    def load_pair(self, database: Path) -> tuple[JsonObject, JsonObject]:
        return (
            self._documents.load("manuscript", database),
            self._sized_maps(self._documents.load("figures", database), database),
        )

    def _sized_maps(self, state: dict[str, Any], database: Path) -> dict[str, Any]:
        """Maps without a frame size get their picture's, for the reader only.

        Nothing is written: the client keeps the filled-in size and the next ordinary
        save stores it. Backups, sync and project export read the repository directly
        and stay byte-faithful.
        """

        return with_map_dimensions(
            state, self._map_images.dimensions(map_image_ids(state), database)
        )

    def save(
        self,
        kind: DocumentKind,
        state: dict[str, Any],
        expected_revision: int | None,
        location: DocumentLocation,
        *,
        promote: bool = True,
    ) -> int:
        return self.save_with_status(
            kind, state, expected_revision, location, promote=promote
        ).revision

    def save_with_status(
        self,
        kind: DocumentKind,
        state: dict[str, Any],
        expected_revision: int | None,
        location: DocumentLocation,
        *,
        promote: bool = True,
        writer: DocumentWriter | None = None,
    ) -> DocumentSaveResult:
        """Save one document. Every route write promotes: a preview of the example world
        becomes a real world in the same transaction (T-214-5a). Only the server filling a
        fresh preview passes `promote=False`; that write keeps no local backup either, since
        a preview never gets one."""
        with self._observer.observe("persistence", f"save_{kind}"):
            validators = {
                "manuscript": valid_manuscript,
                "figures": valid_figures,
                "storyboards": valid_storyboards,
            }
            validator = validators[kind]
            if not validator(state):
                raise InvalidDocumentState("invalid document state")
            # Deleted for good while the request waited: a save makes no new file (T-230).
            if not self._documents.exists(location.database):
                raise FileNotFoundError("This world does not exist.")
            if kind != "storyboards":
                counterpart = self._documents.load(
                    "figures" if kind == "manuscript" else "manuscript",
                    location.database,
                )
                issue = story_time_anchor_issue(
                    state if kind == "manuscript" else counterpart,
                    counterpart if kind == "manuscript" else state,
                )
                if issue is not None:
                    params = {"document": kind, "reason": issue.reason}
                    if issue.chapter_id:
                        params["chapterId"] = issue.chapter_id
                    if issue.moment_id:
                        params["momentId"] = issue.moment_id
                    raise InvalidChapterStoryTime(
                        "invalid chapter story-time reference",
                        params=params,
                    )
            health = (
                self._local_backups.backup_if_due(location.database, location.backups)
                if promote
                else None
            )
            adopted = self._adopt_mirrors(kind, location)
            stored = self._documents.save(
                kind, state, expected_revision, location.database, promote=promote, writer=writer
            )
            if stored.outcome == "repeated":
                # Nothing was written, so the mirrors stay as they are too.
                return DocumentSaveResult(stored.revision, health=health, outcome=stored.outcome)
            try:
                with self._observer.observe("backup", f"mirror_{kind}"):
                    if kind == "manuscript":
                        self._local_backups.mirror_manuscript(
                            state, location.manuscript_mirrors, remember=adopted
                        )
                    elif kind == "figures":
                        self._local_backups.mirror_story_world(
                            state, location.story_world_mirrors, remember=adopted
                        )
            except Exception:  # noqa: BLE001 - committed data must still be acknowledged
                # The authoritative document and revision have already committed. A failed
                # derived mirror must not turn that acknowledged write into a stale retry.
                return DocumentSaveResult(
                    stored.revision, ("backup.mirror_failed",), health, outcome=stored.outcome
                )
            if not adopted:
                return DocumentSaveResult(
                    stored.revision, ("backup.mirror_failed",), health, outcome=stored.outcome
                )
            return DocumentSaveResult(stored.revision, health=health, outcome=stored.outcome)

    def _adopt_mirrors(self, kind: DocumentKind, location: DocumentLocation) -> bool:
        """The ledger's first run, from the state before this save (T-438).

        It has to run before the commit: afterwards the files on disk can no longer be told
        from the state that wrote them. It never keeps the save from happening (F-438-1).
        A file it cannot read stays unproven, the others are adopted. When it fails as a
        whole, the writer only adds and writes no ledger (`remember=False`), so the next save
        adopts again; a chapter this very save changed then differs from its old mirror and is
        set aside once, as after any first run that cannot prove the old file (F-438-5).
        """
        if kind == "storyboards":
            return True
        try:
            self._local_backups.adopt_mirrors(
                location.database, location.manuscript_mirrors, location.story_world_mirrors
            )
        except Exception:  # noqa: BLE001 - derived files never block a save
            return False
        return True


__all__ = ["DocumentUseCases", "InvalidChapterStoryTime", "InvalidDocumentState"]
