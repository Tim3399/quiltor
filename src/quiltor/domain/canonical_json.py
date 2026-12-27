"""One digest for equal JSON values, whatever the order of their keys.

Digests are stored and compared across versions, so the canonical form must not change.
"""

from __future__ import annotations

import hashlib
import json


def canonical_digest(value: object, *, errors: str = "strict") -> str:
    """The SHA-256 of `value` as canonical JSON. `errors` is what becomes of a lone surrogate,
    which UTF-8 cannot write: as for `str.encode`."""
    canonical = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8", errors)).hexdigest()
