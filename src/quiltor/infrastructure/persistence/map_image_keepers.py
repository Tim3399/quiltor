"""Which kept copy refers to a map image the world no longer uses, remembered beside the copies.

A version the author keeps stays for good, so such an image stays a candidate of the sweep; without the
note every start would read the whole history again to learn the same (T-631). The note says only
what keeps an image, never that nothing does: a lost, old or damaged one costs a second reading
and cannot remove anything. It lies beside the copies, not in the world: there the id would count
as a use of the image, and it would travel into every version.
"""

from __future__ import annotations

import json
import os
import tempfile
from pathlib import Path

from quiltor.application.observability import StructuredLogger

NOTE_NAME = "map-image-keepers.json"


def noted(folder: Path, copies: set[str], logger: StructuredLogger | None = None) -> dict[str, str]:
    """The images noted in `folder` whose copy is still one of `copies`, each with that copy."""

    try:
        note = json.loads((folder / NOTE_NAME).read_bytes())
        if not isinstance(note, dict):
            raise ValueError("The note is no JSON object.")
    except FileNotFoundError:
        return {}
    except (OSError, ValueError, RecursionError) as error:
        _report(folder, error, logger)
        return {}
    return {image: copy for image, copy in note.items() if isinstance(copy, str) and copy in copies}


def note(folder: Path, keepers: dict[str, str], logger: StructuredLogger | None = None) -> None:
    """Replace the note. One that cannot be written is only missing at the next start."""

    try:
        descriptor, raw = tempfile.mkstemp(prefix=".map-image-keepers-", dir=folder)
        staged = Path(raw)
        try:
            with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
                json.dump(keepers, handle, sort_keys=True)
            staged.replace(folder / NOTE_NAME)
        finally:
            staged.unlink(missing_ok=True)
    except OSError as error:
        _report(folder, error, logger)


def _report(folder: Path, error: Exception, logger: StructuredLogger | None) -> None:
    if logger is not None:
        # Both kinds of copies lie in a folder named after their world.
        logger.event(
            "warning",
            "storage.map_image_note_failed",
            world_id=folder.name,
            error_type=type(error).__name__,
        )


__all__ = ["NOTE_NAME", "note", "noted"]
