"""The mark that says a permanent removal has begun (T-435)."""

from __future__ import annotations

import json

# Set when a permanent removal begins, so that one that stopped halfway can be told from a world
# that was only put in the trash. It names the world and the moment it went to the trash; a
# value that does not fit the database it sits in counts for nothing (T-435).
PURGE_STARTED_KEY = "purge_started"


def purge_marker_fits(world_id: str, deleted_at: str, value: str | None) -> bool:
    """Whether a purge mark belongs to this world in the trash as it went there.

    A mark that names another id (a database copied from another world) or another moment (the
    world was restored by a version that does not know the mark, and trashed again) counts for
    nothing.
    """

    if not value:
        return False
    try:
        mark = json.loads(value)
    except ValueError:
        return False
    return (
        isinstance(mark, dict)
        and mark.get("id") == world_id
        and mark.get("deletedAt") == deleted_at
    )


__all__ = ["PURGE_STARTED_KEY", "purge_marker_fits"]
