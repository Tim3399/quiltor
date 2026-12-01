"""Recognising a restore that is asked for a second time with the same key (T-446)."""

from __future__ import annotations

import hashlib
import time
from collections import OrderedDict
from collections.abc import Callable, Mapping
from pathlib import Path

from quiltor.application.backups.errors import RestoreTargetChanged

_KEPT = 64
_KEPT_SECONDS = 3600.0


def restore_what(way: str, target: str) -> str:
    """What a key stands for: the way of restoring and what is restored."""

    return hashlib.sha256(f"{way}\0{target}".encode()).hexdigest()


class FirstSights:
    """The revisions a world had when a key was first seen, for as long as this process runs.

    A first attempt that failed leaves no receipt. When somebody saved since, its repeat must
    not succeed over that save.
    """

    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._seen: OrderedDict[tuple[Path, str], tuple[float, dict[str, int]]] = OrderedDict()

    def check(self, database: Path, key: str, revisions: Mapping[str, int]) -> None:
        now = self._clock()
        while self._seen and next(iter(self._seen.values()))[0] <= now - _KEPT_SECONDS:
            self._seen.popitem(last=False)
        first = self._seen.get((database, key))
        if first is None:
            self._seen[(database, key)] = (now, dict(revisions))
            if len(self._seen) > _KEPT:
                self._seen.popitem(last=False)
        elif first[1] != dict(revisions):
            raise RestoreTargetChanged()


__all__ = ["FirstSights", "restore_what"]
