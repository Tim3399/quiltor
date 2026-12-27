"""The words written on each day, joined when a version comes back (T-204)."""

from __future__ import annotations

from quiltor.domain.json_values import as_object
from quiltor.domain.story_world.validation import MAX_WRITING_DAYS, valid_writing_days


def joined_writing_days(present: object, restored: object) -> dict[str, object]:
    """The days of both, of a day both have the higher value; the oldest go first.

    A text that was lost and comes back with the version brings its words of the day back too.
    A day written on after the version has the higher value already.

    Days that are no writing days count as none: they must not hold up a restore.
    """
    joined: dict[str, object] = {}
    for days in (as_object(restored), as_object(present)):
        if days is not None and valid_writing_days(days):
            for day, words in days.items():
                known = joined.get(day)
                if isinstance(words, int) and (not isinstance(known, int) or words > known):
                    joined[day] = words
    return {day: joined[day] for day in sorted(joined)[-MAX_WRITING_DAYS:]}


__all__ = ["joined_writing_days"]
