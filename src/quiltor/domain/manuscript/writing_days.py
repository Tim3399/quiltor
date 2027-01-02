"""What was written and what has grown from it, joined when a version comes back (T-204, T-489)."""

from __future__ import annotations

from collections.abc import Mapping

from quiltor.domain.json_values import JsonObject, as_array, as_object
from quiltor.domain.story_world.validation import (
    MAX_WRITING_DAYS,
    valid_writing_days,
    valid_writing_garden,
)

#: Words a day needs to count until the author sets a minimum.
DEFAULT_GARDEN_MINIMUM = 100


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


def _garden(value: object) -> JsonObject | None:
    garden = as_object(value)
    return garden if garden is not None and valid_writing_garden(garden) else None


def _kept(garden: JsonObject) -> set[str]:
    return {str(day) for day in as_array(garden.get("keptDays")) or ()}


def counted_days(days: object, garden: object) -> set[str]:
    """The days the garden has grown on: at the minimum of their own day, or kept (T-489).

    `countedDays` in `gardenDays.ts` counts the same way; contracts/fixtures/writing-garden.v1.json
    holds both.
    """
    written = as_object(days)
    valid = _garden(garden) or {}
    counted = _kept(valid)
    if written is None or not valid_writing_days(written):
        return counted
    minimums = [
        (str(row["from"]), words)
        for row in map(as_object, as_array(valid.get("minimums")) or ())
        if row and isinstance(words := row["words"], int)
    ]
    minimum = DEFAULT_GARDEN_MINIMUM
    ahead = 0
    for day in sorted(written):
        while ahead < len(minimums) and minimums[ahead][0] <= day:
            minimum = minimums[ahead][1]
            ahead += 1
        words = written[day]
        if isinstance(words, int) and words >= minimum:
            counted.add(day)
    return counted


def joined_writing(
    present: Mapping[str, object], restored: Mapping[str, object]
) -> dict[str, object]:
    """`writingDays` and `writingGarden` of two states of a world; what is empty is left out.

    The minimums are those of the present world, also when it has none. A day that has counted in
    its own state stays, whatever the minimum of the other.
    """
    days = joined_writing_days(present.get("writingDays"), restored.get("writingDays"))
    here, there = _garden(present.get("writingGarden")), _garden(restored.get("writingGarden"))
    setting = there if here is None and "writingGarden" in present else here
    minimums = (setting or {}).get("minimums")
    counted: set[str] = set()
    kept: set[str] = set()
    for state, garden in ((present, here), (restored, there)):
        counted |= counted_days(state.get("writingDays"), garden)
        kept |= _kept(garden or {})
    kept |= counted - counted_days(days, {"minimums": minimums} if minimums else {})
    joined: dict[str, object] = {**(there or {}), **(here or {})}
    joined.pop("minimums", None)
    joined.pop("keptDays", None)
    if minimums:
        joined["minimums"] = minimums
    if kept:
        joined["keptDays"] = sorted(kept)[-MAX_WRITING_DAYS:]
    return {
        **({"writingDays": days} if days else {}),
        **({"writingGarden": joined} if joined else {}),
    }


__all__ = ["DEFAULT_GARDEN_MINIMUM", "counted_days", "joined_writing", "joined_writing_days"]
