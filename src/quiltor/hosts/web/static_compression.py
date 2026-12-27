"""Gzip for the built client, made on first use and held in memory (T-332).

Not committed beside the files: the gzip copies alone are over 5 MB in every build of
`dist/`. Not Brotli: the standard library cannot write it, and the server takes no new
dependency for it. A proxy that compresses on its own leaves an encoded answer as it is,
and `Vary` keeps a shared cache from handing it to a client that asked for none.
"""

from __future__ import annotations

import gzip
import hashlib
import os
import threading
from collections.abc import Callable
from dataclasses import dataclass, replace
from pathlib import Path

#: Text the build writes. Fonts and pictures are compressed in themselves.
COMPRESSIBLE = frozenset({".css", ".html", ".js", ".json", ".map", ".svg", ".txt"})
#: Below this a gzip header and the extra work buy nothing.
MIN_BYTES = 1024
#: All gzip copies together. A whole build needs about 5 MB; a file that does not fit any
#: more goes out uncompressed rather than being compressed again for every request.
CACHE_BYTES = 8 * 1024 * 1024


@dataclass(frozen=True)
class Representation:
    etag: str
    encoding: str  # "" for the file as it is
    modified: float
    body: bytes | None = None  # the gzip copy; None: the caller streams the file itself
    unchanged: bool = False  # the client holds it already: nothing to send


@dataclass(frozen=True)
class _Entry:
    stamp: tuple[int, int]  # mtime_ns and size of the file it was made from
    path: Path
    digest: str
    length: int | None = None  # of the gzip copy, once it was made, also where it did not fit
    body: bytes | None = None


def quality(header: str, coding: str) -> float | None:
    """The q value an Accept-Encoding header gives `coding`; None where it does not name it."""
    for item in header.split(","):
        name, _, parameters = item.partition(";")
        if name.strip().lower() != coding:
            continue
        key, _, value = parameters.partition("=")
        if key.strip().lower() != "q":
            return 1.0
        try:
            return float(value.strip())
        except ValueError:
            return 0.0
    return None


def wants_gzip(header: str) -> bool:
    named = quality(header, "gzip")
    if named is None:
        named = quality(header, "x-gzip")
    offered = named if named is not None else quality(header, "*")
    return bool(offered and offered > 0 and offered >= (quality(header, "identity") or 0))


class CompressedFiles:
    """One entry per file, however a request spells its name; copies of at most `limit` bytes."""

    def __init__(self, limit: int = CACHE_BYTES) -> None:
        self._limit = limit
        self._lock = threading.Lock()  # held for the books only, never while reading
        self._entries: dict[tuple[int, int], _Entry] = {}
        self._making: dict[tuple[int, int], threading.Lock] = {}
        self.held = 0

    def representation(
        self,
        path: Path,
        accept: str,
        holds: Callable[[str, float], bool] = lambda _t, _m: False,
        salt: str = "",
    ) -> Representation:
        """What to send for `path`; `holds` says whether the client has that tag already.

        A file is read when it is seen for the first time (its tag, in pieces) and when its
        copy is made; not to answer "not modified". The gzip tag starts with the coding
        instead of ending in it: Caddy's `encode` strips a trailing `-gzip"` from
        `If-None-Match`. `salt` goes into the tag, for headers that change without the file.
        Raises OSError as stat does.
        """
        status = path.stat()
        # A file system without file numbers answers 0; then the name has to do.
        key = (status.st_dev, status.st_ino or hash(str(path)))
        entry = self._entry(key, status, path)
        modified = status.st_mtime
        if status.st_size >= MIN_BYTES and wants_gzip(accept):
            etag = f'"gzip-{entry.digest}{salt}"'
            if holds(etag, modified):
                return Representation(etag, "gzip", modified, unchanged=True)
            body = self._copy(key, entry)
            if body is not None:
                return Representation(etag, "gzip", modified, body=body)
        etag = f'"{entry.digest}{salt}"'
        return Representation(etag, "", modified, unchanged=holds(etag, modified))

    def _current(self, key: tuple[int, int], stamp: tuple[int, int]) -> _Entry | None:
        with self._lock:
            entry = self._entries.get(key)
        return entry if entry is not None and entry.stamp == stamp else None

    def _guard(self, key: tuple[int, int]) -> threading.Lock:
        with self._lock:  # one reader per file; other files do not wait for it
            return self._making.setdefault(key, threading.Lock())

    def _entry(self, key: tuple[int, int], status: os.stat_result, path: Path) -> _Entry:
        stamp = (status.st_mtime_ns, status.st_size)
        entry = self._current(key, stamp)
        if entry is not None:
            return entry
        with self._guard(key):
            entry = self._current(key, stamp)
            if entry is None:
                with path.open("rb") as file:
                    digest = hashlib.file_digest(file, "sha256").hexdigest()[:32]
                entry = _Entry(stamp, path, digest)
                with self._lock:
                    self._drop(key)
                    self._entries[key] = entry
        return entry

    def _copy(self, key: tuple[int, int], entry: _Entry) -> bytes | None:
        with self._guard(key):
            entry = self._current(key, entry.stamp) or entry
            if entry.body is not None:
                return entry.body
            with self._lock:
                if entry.length is not None and not self._has_room(entry.length):
                    return None
            body = gzip.compress(entry.path.read_bytes(), 6, mtime=0)
            with self._lock:
                fits = self._has_room(len(body))
                self._drop(key)
                self._entries[key] = replace(entry, length=len(body), body=body if fits else None)
                if fits:
                    self.held += len(body)
                return body if fits else None

    def _has_room(self, length: int) -> bool:
        """Whether `length` more bytes fit, after forgetting the files that are gone."""
        if self.held + length <= self._limit:
            return True
        for key, entry in list(self._entries.items()):
            try:
                status = entry.path.stat()
            except OSError:
                status = None
            if status is None or entry.stamp != (status.st_mtime_ns, status.st_size):
                self._drop(key)
                self._making.pop(key, None)
        return self.held + length <= self._limit

    def _drop(self, key: tuple[int, int]) -> None:
        entry = self._entries.pop(key, None)
        if entry is not None and entry.body is not None:
            self.held -= len(entry.body)


def matches(if_none_match: str, etag: str) -> bool:
    """RFC 9110 weak comparison: a proxy that compresses may have marked the tag weak."""
    return any(
        tag == "*" or tag.removeprefix("W/") == etag
        for tag in (part.strip() for part in if_none_match.split(","))
    )
