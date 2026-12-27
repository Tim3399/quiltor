"""The words written on each day, joined when a version comes back (T-204)."""

from __future__ import annotations

from quiltor.domain.json_values import as_object
from quiltor.domain.story_world.validation import MAX_WRITING_DAYS, valid_writing_days


def joined_writing_days(present: object, restored: object) -> dict[str, object]:
    """The days of both; a day both have keeps the present value, and the oldest go first.

    Days that are no writing days count as none: they must not hold up a restore.
    """
    joined: dict[str, object] = {}
    for days in (as_object(restored), as_object(present)):
        if days is not None and valid_writing_days(days):
            joined.update(days)
    return {day: joined[day] for day in sorted(joined)[-MAX_WRITING_DAYS:]}


__all__ = ["joined_writing_days"]
