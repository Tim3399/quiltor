"""Gzip for the built client, made on first use and held in memory (T-332).

Not committed beside the files: the gzip copies alone are over 5 MB in every build of
`dist/`. Not Brotli: the standard library cannot write it, and the server takes no new
dependency for it. A proxy that compresses on its own leaves an encoded answer as it is,
and `Vary` keeps a shared cache from handing it to a client that asked for none.
"""

from __future__ import annotations

import gzip
import hashlib
import threading
from dataclasses import dataclass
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
    body: bytes
    etag: str
    encoding: str  # "" for the file as it is
    modified: float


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
    def __init__(self, limit: int = CACHE_BYTES) -> None:
        self._limit = limit
        self._lock = threading.Lock()
        # path -> (mtime_ns, size, digest, gzip copy or None where it does not fit)
        self._entries: dict[Path, tuple[int, int, str, bytes | None]] = {}
        self.held = 0

    def representation(self, path: Path, accept: str) -> Representation:
        """What to send for `path`. Raises OSError as reading the file does."""
        status = path.stat()
        body = path.read_bytes()
        with self._lock:
            entry = self._entries.get(path)
            if entry is None or entry[:2] != (status.st_mtime_ns, len(body)):
                if entry is not None and entry[3] is not None:
                    self.held -= len(entry[3])
                packed: bytes | None = None
                if len(body) >= MIN_BYTES:
                    packed = gzip.compress(body, 6, mtime=0)
                    if self.held + len(packed) > self._limit:
                        packed = None
                    else:
                        self.held += len(packed)
                digest = hashlib.sha256(body).hexdigest()[:32]
                entry = (status.st_mtime_ns, len(body), digest, packed)
                self._entries[path] = entry
        digest, packed = entry[2], entry[3]
        if packed is not None and wants_gzip(accept):
            return Representation(packed, f'"{digest}-gzip"', "gzip", status.st_mtime)
        return Representation(body, f'"{digest}"', "", status.st_mtime)


def matches(if_none_match: str, etag: str) -> bool:
    """RFC 9110 weak comparison: a proxy that compresses may have marked the tag weak."""
    return any(
        tag == "*" or tag.removeprefix("W/") == etag
        for tag in (part.strip() for part in if_none_match.split(","))
    )
