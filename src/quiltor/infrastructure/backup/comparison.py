"""Compare two texts by words or by lines, with a fixed limit on the work (T-692).

`difflib` looks at every pair of equal tokens again and again, so its time grows with the square
of a text and more. Every search here is paid from an `Effort` before it starts. Two long texts
that differ a lot run out of it, and the caller shows them in a coarser way.
"""

from __future__ import annotations

import difflib
import re
from collections.abc import Callable, Iterable, Sequence
from itertools import accumulate
from typing import Any

_TOKEN_RE = re.compile(r"\S+|\n|[^\S\n]+")
_Opcode = tuple[str, int, int, int, int]

#: What all files of one comparison may cost. A step is one pair of equal tokens, about 0.1 µs.
EXACT_WORD_STEPS = 10_000_000
WORD_STEPS = 30_000_000
LINE_STEPS = 10_000_000
#: More text than this, both sides of all files together, is not cut into words at all: every
#: word is an object of its own. Two versions of a long novel stay below it.
WORD_CHARACTERS = 3_000_000


class TooMuchWork(Exception):
    """The comparison would take more than its limit."""


class Effort:
    def __init__(self, steps: int) -> None:
        self._left = steps

    def spend(self, steps: int) -> None:
        if steps > self._left:
            raise TooMuchWork
        self._left -= steps


class _Paid(difflib.SequenceMatcher):
    """Pays for each search from the most it can look at."""

    def __init__(
        self, old: Sequence[str], new: Sequence[str], effort: Effort, *, autojunk: bool
    ) -> None:
        super().__init__(None, old, new, autojunk)
        self._effort = effort
        # Where each token of `new` stands; documented in difflib, missing from the type stubs.
        places: dict[str, list[int]] = self.b2j  # pyright: ignore[reportAttributeAccessIssue]
        self._cost = [0, *accumulate(1 + len(places.get(token, ())) for token in old)]

    def find_longest_match(
        self, alo: int = 0, ahi: int | None = None, blo: int = 0, bhi: int | None = None
    ) -> difflib.Match:
        end = len(self._cost) - 1 if ahi is None else ahi
        self._effort.spend(self._cost[end] - self._cost[alo])
        return super().find_longest_match(alo, ahi, blo, bhi)


class _Known(difflib.SequenceMatcher):
    """Groups opcodes that are there already."""

    def __init__(self, opcodes: list[_Opcode]) -> None:
        super().__init__(None, "", "")
        self._known = opcodes

    def get_opcodes(self) -> list[Any]:
        return self._known


def _opcodes(
    old: Sequence[str], new: Sequence[str], search: Callable[[Sequence[str], Sequence[str]], list]
) -> list[_Opcode]:
    """The opcodes for the whole texts; only what lies between their equal ends is searched."""
    shorter = min(len(old), len(new))
    head = 0
    while head < shorter and old[head] == new[head]:
        head += 1
    tail = 0
    while tail < shorter - head and old[-1 - tail] == new[-1 - tail]:
        tail += 1
    old_end, new_end = len(old) - tail, len(new) - tail
    found: list[_Opcode] = [("equal", 0, head, 0, head)] if head else []
    found += [
        (tag, i1 + head, i2 + head, j1 + head, j2 + head)
        for tag, i1, i2, j1, j2 in search(old[head:old_end], new[head:new_end])
    ]
    if tail:
        found.append(("equal", old_end, len(old), new_end, len(new)))
    return found


class WordComparison:
    """The files of one comparison, by words. `TooMuchWork` asks for lines instead."""

    def __init__(self) -> None:
        self._characters = Effort(WORD_CHARACTERS)
        self._exact = Effort(EXACT_WORD_STEPS)
        self._rough = Effort(WORD_STEPS)

    def __call__(self, old: str, new: str) -> list[str]:
        """One text with removals as [-this-] and additions as {+that+}, inline.
        The versions panel parses exactly these markers (markWords() in
        packages/client/src/modules/history), so the shape is a contract."""
        self._characters.spend(len(old) + len(new))
        old_tokens, new_tokens = _TOKEN_RE.findall(old), _TOKEN_RE.findall(new)
        out: list[str] = []
        for tag, i1, i2, j1, j2 in _opcodes(old_tokens, new_tokens, self._search):
            if tag in ("delete", "replace"):
                out.append("[-" + "".join(old_tokens[i1:i2]) + "-]")
            if tag in ("insert", "replace"):
                out.append("{+" + "".join(new_tokens[j1:j2]) + "+}")
            if tag == "equal":
                out.append("".join(old_tokens[i1:i2]))
        # Markers must not straddle a line break, or a single changed paragraph would
        # swallow every following line into one unreadable block.
        lines = "".join(out).replace("\n", "\n\x00").split("\x00")
        marked = [i for i, line in enumerate(lines) if "[-" in line or "{+" in line]
        return _hunks(lines, marked, context=1)

    def _search(self, old: Sequence[str], new: Sequence[str]) -> list:
        try:
            return _Paid(old, new, self._exact, autojunk=False).get_opcodes()
        except TooMuchWork:
            # Without starting a match at the most frequent tokens, the spaces above all.
            return _Paid(old, new, self._rough, autojunk=True).get_opcodes()


class LineComparison:
    """The files of one comparison, by lines. It always answers."""

    def __init__(self) -> None:
        self._effort = Effort(LINE_STEPS)

    def __call__(self, path: str, old: str, new: str) -> list[str]:
        old_lines, new_lines = old.splitlines(), new.splitlines()
        opcodes = _opcodes(old_lines, new_lines, self._search)
        out: list[str] = []
        for group in _Known(opcodes).get_grouped_opcodes(3):
            first, last = group[0], group[-1]
            out.append(f"@@ -{_range(first[1], last[2])} +{_range(first[3], last[4])} @@")
            for tag, i1, i2, j1, j2 in group:
                if tag == "equal":
                    out += [" " + line for line in old_lines[i1:i2]]
                    continue
                out += ["-" + line for line in old_lines[i1:i2]]
                out += ["+" + line for line in new_lines[j1:j2]]
        return [f"--- a/{path}", f"+++ b/{path}", *out] if out else []

    def _search(self, old: Sequence[str], new: Sequence[str]) -> list:
        try:
            return _Paid(old, new, self._effort, autojunk=True).get_opcodes()
        except TooMuchWork:
            return [("replace", 0, len(old), 0, len(new))]


def _range(start: int, stop: int) -> str:
    """Lines `start` to `stop` as a unified diff names them."""
    length = stop - start
    if length == 1:
        return str(start + 1)
    return f"{start + 1 if length else start},{length}"


def _hunks(lines: list[str], interesting: Iterable[int], context: int) -> list[str]:
    """Group changed lines into @@-separated hunks with `context` lines around
    each, matching what unified diffs look like to the versions panel's parser."""
    keep: set[int] = set()
    for index in interesting:
        keep.update(range(max(0, index - context), min(len(lines), index + context + 1)))
    out: list[str] = []
    previous = None
    for index in sorted(keep):
        if previous is None or index != previous + 1:
            out.append("@@")
        out.append(lines[index])
        previous = index
    return out


__all__ = ["LineComparison", "TooMuchWork", "WordComparison"]
