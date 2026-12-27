"""Which automatic versions of a world go (T-233). Pure: dates, ids and byte sizes in, ids out.

A version stays while it is young; older ones thin out to the newest of a day, of a week, of a
month. Over the allowance the world that uses the most thins harder first.
"""

from __future__ import annotations

from collections import Counter
from collections.abc import Collection, Hashable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import datetime

MOST_VERSIONS = 200


@dataclass(frozen=True)
class Tiers:
    """Calendar days back from today: below `every` all versions stay, below `daily` the newest
    of each day, below `weekly` of each week, beyond that of each month."""

    every: int
    daily: int
    weekly: int


# Level 0 is the ordinary thinning; 1 to 4 are taken one by one under a full allowance.
LEVELS = (
    Tiers(7, 30, 365),
    Tiers(1, 30, 365),
    Tiers(1, 7, 365),
    Tiers(1, 1, 365),
    Tiers(1, 1, 30),
)


@dataclass(frozen=True)
class Version:
    id: str
    #: Local and naive, the date of the state the version holds.
    made: datetime
    #: The blobs that only automatic versions name.
    blobs: frozenset[str] = frozenset()


@dataclass(frozen=True)
class WorldVersions:
    name: str
    #: Automatic versions only, oldest first.
    versions: Sequence[Version]
    #: Stored bytes of each blob the versions name.
    sizes: Mapping[str, int] = field(default_factory=dict)
    protected: Collection[str] = frozenset()


def _bucket(version: Version, now: datetime, tiers: Tiers) -> Hashable:
    day = version.made.date()
    age = (now.date() - day).days
    if age < tiers.every:
        return version.id
    if age < tiers.daily:
        return day
    if age < tiers.weekly:
        return tuple(day.isocalendar())[:2]
    return day.year, day.month


def thin(
    versions: Sequence[Version],
    protected: Collection[str],
    now: datetime,
    level: int = 0,
    most: int = MOST_VERSIONS,
) -> set[str]:
    """The ids to remove from `versions` (oldest first)."""
    taken: set[Hashable] = set()
    gone: set[str] = set()
    for version in reversed(versions):
        bucket = _bucket(version, now, LEVELS[level])
        if bucket in taken and version.id not in protected:
            gone.add(version.id)
        taken.add(bucket)
    over = len(versions) - len(gone) - most
    for version in versions:
        if over <= 0:
            break
        if version.id not in gone and version.id not in protected:
            gone.add(version.id)
            over -= 1
    return gone


class _World:
    def __init__(self, world: WorldVersions, now: datetime):
        self.world = world
        self.kept = list(world.versions)
        self.level = 0
        self.used = Counter(blob for version in self.kept for blob in version.blobs)
        self.size = sum(world.sizes.get(blob, 0) for blob in self.used)
        self.remove(thin(self.kept, world.protected, now))

    def remove(self, gone: set[str]) -> None:
        for version in self.kept:
            if version.id not in gone:
                continue
            for blob in version.blobs:
                self.used[blob] -= 1
                if not self.used[blob]:
                    self.size -= self.world.sizes.get(blob, 0)
        self.kept = [version for version in self.kept if version.id not in gone]

    def floor(self) -> int:
        """The bytes left once every unprotected version is gone."""
        held = set().union(*(v.blobs for v in self.kept if v.id in self.world.protected))
        return sum(self.world.sizes.get(blob, 0) for blob in held)

    def can_give(self) -> bool:
        return any(version.id not in self.world.protected for version in self.kept)


def fit(
    worlds: Sequence[WorldVersions], allowance: int, now: datetime
) -> tuple[dict[str, set[str]], int]:
    """The ids to remove of each world so that all together fit the allowance, and the bytes
    then used. The world that uses the most gives first: one level at a time, then its oldest
    versions, so a smaller world loses nothing before it is the largest. Where the protected
    versions alone are over the allowance, no world goes past the ordinary thinning."""
    states = [_World(world, now) for world in worlds]
    # Where the protected versions alone are over, thinning harder helps nobody (D-867).
    reachable = sum(state.floor() for state in states) <= allowance
    while reachable and sum(state.size for state in states) > allowance:
        giving = [state for state in states if state.can_give()]
        if not giving:
            break
        largest = max(giving, key=lambda state: state.size)
        protected = largest.world.protected
        if largest.level + 1 < len(LEVELS):
            largest.level += 1
            largest.remove(thin(largest.kept, protected, now, largest.level))
        else:
            largest.remove({next(v.id for v in largest.kept if v.id not in protected)})
    removed = {
        state.world.name: {v.id for v in state.world.versions} - {v.id for v in state.kept}
        for state in states
    }
    return removed, sum(state.size for state in states)
