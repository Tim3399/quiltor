"""Storing and serving the images a place's maps are drawn on.

Map images are the one place the product keeps user-supplied binary. They live
in the world database rather than beside it, which is what puts them inside
backup, history and restore without touching the fail-closed backup manifest --
that contract admits `world.sqlite3` and `manuscripts`/`profiles` markdown and
nothing else, and a restore would leave any other directory silently stale.

The document keeps only the frames that reference an image by id; the bytes
never travel with it. A story-world document is re-sent whole on every autosave,
so carrying map bytes inside it would push every keystroke through the request
ceiling.
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import NamedTuple, Protocol

from quiltor.application.errors import ApplicationNotFound, InvalidApplicationInput
from quiltor.domain.story_world.place_map_image import (
    ImageFormat,
    UnsupportedImage,
    identify,
)

#: An image nothing refers to any more goes, but only once it has been unreferenced for this
#: long (D-781). That also covers an upload whose frame is not saved yet.
UNREFERENCED_GRACE = timedelta(days=30)


class MapImageRejected(InvalidApplicationInput):
    """The uploaded bytes are not a map image the product will store."""

    code = "place_map.image_rejected"


class KeptCopyUnreadable(RuntimeError):
    """A kept version or backup cannot say which images it refers to, so none may go."""


class RemovedImages(NamedTuple):
    """What a sweep removed, and what kept the synchronization from taking note of it."""

    removed: int
    sync_error: Exception | None = None


class MapImageMissing(ApplicationNotFound):
    """No stored image carries that id."""

    code = "place_map.image_missing"


@dataclass(frozen=True, slots=True)
class MapImage:
    """What a caller learns about a stored image, without its bytes."""

    #: The lowercase SHA-256 of the stored bytes.
    id: str
    mime: str
    width: int
    height: int
    byte_size: int


@dataclass(frozen=True, slots=True)
class MapImageContent:
    """A stored image and the type it was proven to be when it arrived."""

    #: The lowercase SHA-256 of `data`, which is also the image's id.
    id: str
    mime: str
    data: bytes


class PlaceMapRepository(Protocol):
    def store(self, payload: bytes, image_format: ImageFormat, database: Path) -> MapImage: ...

    def content(self, image_id: str, database: Path) -> MapImageContent | None: ...

    def dimensions(self, ids: Iterable[str], database: Path) -> dict[str, tuple[int, int]]:
        """The pixel size of each known image among `ids`; unknown ids are left out."""
        ...

    def unreferenced(self, database: Path, *, since: datetime, now: datetime) -> set[str]:
        """The images the world itself has not referred to since `since` or longer."""
        ...

    def prune_unreferenced(self, candidates: set[str], database: Path, *, since: datetime) -> int:
        """Delete those of `candidates` that are still `unreferenced`, in one transaction."""
        ...


class PlaceMapUseCases:
    """Accepts map images, hands them back, and forgets the ones nobody kept."""

    def __init__(self, repository: PlaceMapRepository) -> None:
        self._repository = repository

    def store(self, payload: bytes, database: Path) -> MapImage:
        """Identify `payload` by its bytes and keep it, or refuse it.

        The declared content type never reaches this call. What a browser will
        do with these bytes when they are served back is decided by what they
        actually are, so that is what decides whether they may be stored.
        """

        try:
            image_format = identify(payload)
        except UnsupportedImage as error:
            raise MapImageRejected(str(error)) from error
        return self._repository.store(payload, image_format, database)

    def content(self, image_id: str, database: Path) -> MapImageContent:
        found = self._repository.content(image_id, database)
        if found is None:
            raise MapImageMissing("No map image is stored under that id.")
        return found

    def unreferenced(self, database: Path, *, now: datetime | None = None) -> set[str]:
        """Images the world itself has not referred to for the whole grace period."""

        moment = now or datetime.now(UTC)
        return self._repository.unreferenced(
            database, since=moment - UNREFERENCED_GRACE, now=moment
        )

    def forget_unreferenced(
        self, candidates: set[str], database: Path, *, now: datetime | None = None
    ) -> int:
        """Remove those of `candidates` the world still does not refer to.

        `candidates` are what `unreferenced` named, less what a kept version or backup refers
        to; the world is asked once more, because it may have changed in between.
        """

        moment = now or datetime.now(UTC)
        return self._repository.prune_unreferenced(
            candidates, database, since=moment - UNREFERENCED_GRACE
        )


__all__ = [
    "UNREFERENCED_GRACE",
    "KeptCopyUnreadable",
    "MapImage",
    "MapImageContent",
    "MapImageMissing",
    "MapImageRejected",
    "PlaceMapRepository",
    "PlaceMapUseCases",
]
