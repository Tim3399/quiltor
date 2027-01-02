"""The white space the wire contracts know, which is not the one `str.strip()` knows."""

import re

# What `\s` and `String.prototype.trim` take as white space in ECMAScript: the set the wire
# schemas and the client judge edges by.
ECMASCRIPT_WHITESPACE = (
    "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007"
    "\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
)

# What `str.strip()` takes off and `trim()` leaves: U+001C to U+001F and U+0085.
_PYTHON_ONLY_WHITESPACE = "\x1c\x1d\x1e\x1f\x85"


_WORD = re.compile(f"[^{ECMASCRIPT_WHITESPACE}]+")


def word_count(value: str) -> int:
    """The words of a text as the author counts them: what stands between white space (D-217).

    Editor and client count this way (`wordCount.ts`); contracts/fixtures/word-count.v1.json
    holds both to it.
    """

    return len(_WORD.findall(value))


def trimmed_name(value: str, limit: int | None = None) -> str:
    """A name without white space at its edges, by either set, cut to `limit` characters.

    For names the server trims or replaces when blank: the client's `trim()` has to leave the
    result alone, and so do the readers that use `str.strip()`. Where the server only judges what
    the client sent, `ECMASCRIPT_WHITESPACE` alone is the rule.
    """

    edges = ECMASCRIPT_WHITESPACE + _PYTHON_ONLY_WHITESPACE
    # Trimmed again after the cut, which can leave white space at the new end.
    return value.strip(edges)[:limit].strip(edges)


__all__ = ["ECMASCRIPT_WHITESPACE", "trimmed_name", "word_count"]
