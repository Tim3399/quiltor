"""Which kept copy refers to a map image the world no longer uses, remembered beside the copies.

Versions stay for good, so such an image stays a candidate of the sweep for good; without the
note every start would read the whole history again to learn the same (T-631). The note says only
what keeps an image, never that nothing does: a lost, old or damaged one costs a second reading
and cannot remove anything. It lies beside the copies, not in the world: there the id would count
as a use of the image, and it would travel into every version.
"""

from __future__ import annotations

import contextlib
import json
import os
import tempfile
from pathlib import Path

NOTE_NAME = "map-image-keepers.json"


def noted(folder: Path, copies: set[str]) -> dict[str, str]:
    """The images noted in `folder` whose copy is still one of `copies`, each with that copy."""

    try:
        note = json.loads((folder / NOTE_NAME).read_bytes())
    except (OSError, ValueError):
        return {}
    if not isinstance(note, dict):
        return {}
    return {image: copy for image, copy in note.items() if isinstance(copy, str) and copy in copies}


def note(folder: Path, keepers: dict[str, str]) -> None:
    """Replace the note. One that cannot be written is only missing at the next start."""

    with contextlib.suppress(OSError):
        descriptor, raw = tempfile.mkstemp(prefix=".map-image-keepers-", dir=folder)
        staged = Path(raw)
        try:
            with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
                json.dump(keepers, handle, sort_keys=True)
            staged.replace(folder / NOTE_NAME)
        finally:
            staged.unlink(missing_ok=True)


__all__ = ["NOTE_NAME", "note", "noted"]
