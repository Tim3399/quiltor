"""Compare two texts by words or by lines, with a fixed limit on the work and on memory (T-692).

`difflib` looks at every pair of equal tokens again and again, so its time grows with the square
of a text and more. Every search here is paid from an `Effort`. What is too much for `difflib` is
searched for the fewest changes instead: that costs little when the texts differ in few places,
however long they are and however far apart the places. It never marks more than `difflib` does.
"""

from __future__ import annotations

import difflib
import re
import sys
from array import array
from collections.abc import Callable, Sequence
from typing import Any

# Runs of non-space, single newlines, and runs of blanks kept separate, so rewrapping a paragraph
# does not read as every word having changed.
_TOKEN_RE = re.compile(r"\S+|\n|[^\S\n]+")
_LINE_ENDS = "\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029"  # where str.splitlines cuts
_Opcode = tuple[str, int, int, int, int]

#: What all files of one comparison may cost. A step is one pair of equal tokens, about 0.1 µs.
WORD_STEPS = 20_000_000
LINE_STEPS = 20_000_000
#: What `difflib` may take of it for one search before the fewest changes are searched.
SEARCH_STEPS = 10_000_000
#: More changes than this between two texts are not searched one by one: what was found on the
#: way to them is kept, and that grows with their square.
CHANGES = 4000
#: Together these keep one comparison below 200 MB. Two versions of a chapter of 8 MiB fit,
#: unless their words or lines are a few letters long or the text needs four bytes a letter.
TEXT_BYTES = 36 * 1024 * 1024
TOKENS = 6_000_000
DIFFERENT_TOKENS = 200_000
SEARCH_TOKENS = 1_000_000
LINES = 200_000


class TooMuchWork(Exception):
    """The comparison would take more than its limit."""


class Effort:
    def __init__(self, steps: int, whole: Effort | None = None) -> None:
        self.left = steps
        self._whole = whole

    def spend(self, steps: int) -> None:
        if steps > self.left:
            raise TooMuchWork
        if self._whole is not None:
            self._whole.spend(steps)
        self.left -= steps


class _Paid(difflib.SequenceMatcher):
    """Pays for each search from the most it can look at."""

    def __init__(
        self, old: Sequence[Any], new: Sequence[Any], effort: Effort, *, autojunk: bool
    ) -> None:
        super().__init__(None, old, new, autojunk)
        self._effort = effort
        # Where each token of `new` stands; documented in difflib, missing from the type stubs.
        places: dict[Any, list[int]] = self.b2j  # pyright: ignore[reportAttributeAccessIssue]
        self._cost = array("q", [0])
        for token in old:
            self._cost.append(self._cost[-1] + 1 + len(places.get(token, ())))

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
    old: Sequence[Any], new: Sequence[Any], steps: Effort, *, autojunk: bool = False
) -> list[_Opcode]:
    """How `old` becomes `new`; only what lies between their equal ends is searched."""
    shorter = min(len(old), len(new))
    head = 0
    while head < shorter and old[head] == new[head]:
        head += 1
    tail = 0
    while tail < shorter - head and old[-1 - tail] == new[-1 - tail]:
        tail += 1
    old_end, new_end = len(old) - tail, len(new) - tail
    found: list[_Opcode] = []
    _add(found, "equal", 0, head, 0, head)
    if head < old_end and head < new_end:
        middle = old[head:old_end], new[head:new_end]
        for tag, i1, i2, j1, j2 in _searched(*middle, steps, autojunk):
            _add(found, tag, head + i1, head + i2, head + j1, head + j2)
    else:
        _add(found, "delete" if head < old_end else "insert", head, old_end, head, new_end)
    _add(found, "equal", old_end, len(old), new_end, len(new))
    return found


def _searched(
    old: Sequence[Any], new: Sequence[Any], steps: Effort, autojunk: bool
) -> Sequence[_Opcode]:
    if len(old) + len(new) <= SEARCH_TOKENS:
        found = _as_difflib(old, new, Effort(SEARCH_STEPS, steps), autojunk)
        if found is not None:
            return found
    return _fewest_changes(old, new, steps)


def _as_difflib(
    old: Sequence[Any], new: Sequence[Any], effort: Effort, autojunk: bool
) -> Sequence[_Opcode] | None:
    try:
        return _Paid(old, new, effort, autojunk=autojunk).get_opcodes()
    except TooMuchWork:
        return None


def _fewest_changes(old: Sequence[Any], new: Sequence[Any], steps: Effort) -> list[_Opcode]:
    """The shortest way from `old` to `new` that adds and removes single tokens (the
    difference algorithm of Eugene Myers, 1986). `reach[k]` is how far in `old` the ways with `changes`
    changes come that have removed k tokens more than they added."""
    n, m = len(old), len(new)
    reach = {1: 0}
    rounds: list[array[int]] = []  # of each round, `reach` for -changes, -changes + 2, ...
    for changes in range(min(n + m, CHANGES) + 1):
        left = steps.left
        for k in range(-changes, changes + 1, 2):
            if k == -changes or (k != changes and reach[k - 1] < reach[k + 1]):
                x = reach[k + 1]
            else:
                x = reach[k - 1] + 1
            start = x
            while x < n and x - k < m and old[x] == new[x - k]:
                x += 1
            reach[k] = x
            left -= x - start + 1
            if left < 0:
                raise TooMuchWork
            if x >= n and x - k >= m:
                return _way_back(rounds, n, m)
        steps.spend(steps.left - left)
        rounds.append(array("i", [reach[k] for k in range(-changes, changes + 1, 2)]))
    raise TooMuchWork


def _way_back(rounds: list[array[int]], n: int, m: int) -> list[_Opcode]:
    x, y = n, m
    back: list[_Opcode] = []
    for changes in range(len(rounds), 0, -1):
        k, before = x - y, rounds[changes - 1]

        def reached(k: int, before: array[int] = before, changes: int = changes) -> int:
            return before[(k + changes - 1) // 2]

        added = k == -changes or (k != changes and reached(k - 1) < reached(k + 1))
        i = reached(k + 1) if added else reached(k - 1)
        j = i - (k + 1 if added else k - 1)
        after_i, after_j = (i, j + 1) if added else (i + 1, j)
        back.append(("equal", after_i, x, after_j, y))
        back.append(("insert" if added else "delete", i, after_i, j, after_j))
        x, y = i, j
    back.append(("equal", 0, x, 0, y))
    found: list[_Opcode] = []
    for opcode in reversed(back):
        _add(found, *opcode)
    return found


def _add(found: list[_Opcode], tag: str, i1: int, i2: int, j1: int, j2: int) -> None:
    """Add an opcode; two that touch become one, so equal and changed parts take turns."""
    if i1 == i2 and j1 == j2:
        return
    if found and (found[-1][0] == "equal") == (tag == "equal"):
        before, i1, _, j1, _ = found.pop()
        tag = tag if tag == before else "replace"
    found.append((tag, i1, i2, j1, j2))


def _size(old: str, new: str) -> int:
    return sys.getsizeof(old) + sys.getsizeof(new)


class WordComparison:
    """The files of one comparison, by words. `TooMuchWork` asks for lines instead."""

    def __init__(self) -> None:
        self._steps = Effort(WORD_STEPS)
        self._bytes = Effort(TEXT_BYTES)
        self._tokens = Effort(TOKENS)

    def __call__(self, _path: str, old: str, new: str) -> list[str]:
        """The changed lines with removals as [-this-] and additions as {+that+}, inline.
        The versions panel parses exactly these markers (markWords() in
        packages/client/src/modules/history), so the shape is a contract."""
        self._bytes.spend(_size(old, new))
        head, tail = _equal_lines(old, new)
        old_end, new_end = len(old) - tail, len(new) - tail
        known: dict[str, int] = {}
        old_words, old_at = self._cut(old, head, old_end, known)
        new_words, new_at = self._cut(new, head, new_end, known)
        del known
        shown = _Shown()
        shown.equal(new, 0, head)
        for tag, i1, i2, j1, j2 in _opcodes(old_words, new_words, self._steps):
            if tag == "equal":
                shown.equal(new, new_at[j1], new_at[j2])
                continue
            shown.changed(old[old_at[i1] : old_at[i2]], "[-", "-]")
            shown.changed(new[new_at[j1] : new_at[j2]], "{+", "+}")
        shown.equal(new, new_end, len(new))
        return shown.hunks()

    def _cut(
        self, text: str, start: int, end: int, known: dict[str, int]
    ) -> tuple[array[int], array[int]]:
        """The words and blanks of a part of `text`, each as its number in `known`, and where
        they begin; the end of the part comes last."""
        words, at = array("i"), array("i")
        for token in _TOKEN_RE.finditer(text, start, end):
            words.append(known.setdefault(token.group(), len(known)))
            at.append(token.start())
            if len(words) > self._tokens.left or len(known) > DIFFERENT_TOKENS:
                raise TooMuchWork
        self._tokens.spend(len(words))
        at.append(end)
        return words, at


def _equal_lines(old: str, new: str) -> tuple[int, int]:
    """How many characters of whole lines are equal at the start and at the end."""
    shorter = min(len(old), len(new))
    head = _equal_until(shorter, lambda at, end: old[at:end] == new[at:end])
    head = old.rfind("\n", 0, head) + 1
    n, m = len(old), len(new)
    tail = _equal_until(
        shorter - head, lambda at, end: old[n - end : n - at] == new[m - end : m - at]
    )
    tail_start = old.find("\n", n - tail)
    return head, 0 if tail_start < 0 else n - tail_start


def _equal_until(length: int, equal: Callable[[int, int], bool]) -> int:
    at, step = 0, 1 << 16
    while step:
        if at + step <= length and equal(at, at + step):
            at += step
        else:
            step //= 2
    return at


class _Shown:
    """The lines of a text that changed, and those around them."""

    def __init__(self) -> None:
        self._number = 0  # of the line being written
        self._line: list[str] = []
        self._marked = False
        self._lines: list[tuple[int, bool, str]] = []

    def equal(self, text: str, start: int, end: int) -> None:
        # Of many equal lines only the first two and the last two can stand beside a change.
        first = start
        for _ in range(2):
            first = text.find("\n", first, end) + 1
            if not first:
                self._write(text[start:end])
                return
        last = text.rfind("\n", first, end)
        last = text.rfind("\n", first, last) + 1 if last >= 0 else 0
        if not last:
            self._write(text[start:end])
            return
        self._write(text[start:first])
        self._number += text.count("\n", first, last)
        self._write(text[last:end])

    def changed(self, text: str, start: str, end: str) -> None:
        if text:
            self._write(text, start, end)

    def _write(self, text: str, start: str = "", end: str = "") -> None:
        # A mark must not go over a line break: the panel reads line by line.
        parts = text.split("\n")
        for number, part in enumerate(parts, 1):
            if start and (part or number < len(parts)):
                self._marked = True
            self._line.append(f"{start}{part}{end}" if part else "")
            if number < len(parts):
                self._end_line("\n")

    def _end_line(self, ending: str = "") -> None:
        self._lines.append((self._number, self._marked, "".join(self._line) + ending))
        self._number += 1
        self._line = []
        self._marked = False

    def hunks(self) -> list[str]:
        """The changed lines with one line around each, in groups headed by @@, as the versions
        panel's parser knows them from unified diffs."""
        self._end_line()
        marked = {number for number, changed, _ in self._lines if changed}
        out: list[str] = []
        previous = None
        for number, _, line in self._lines:
            if marked.isdisjoint((number - 1, number, number + 1)):
                continue
            if previous is None or number != previous + 1:
                out.append("@@")
            out.append(line)
            previous = number
        return out


class LineComparison:
    """The files of one comparison, by lines. It always answers."""

    def __init__(self) -> None:
        self._steps = Effort(LINE_STEPS)
        self._bytes = Effort(TEXT_BYTES)
        self._lines = Effort(LINES)
        #: Whether lines that did not change may stand there as changed.
        self.rough = False

    def __call__(self, path: str, old: str, new: str) -> list[str]:
        """The pieces of a unified diff."""
        try:
            self._bytes.spend(_size(old, new))
            ends = sum(text.count(end) for text in (old, new) for end in _LINE_ENDS)
            self._lines.spend(ends + 2)
        except TooMuchWork:
            return [f"Files a/{path} and b/{path} are too large to compare"]
        old_lines, new_lines = old.splitlines(), new.splitlines()
        try:
            # Frequent lines, the empty ones above all, start no match, as in any unified diff.
            opcodes = _opcodes(old_lines, new_lines, self._steps, autojunk=True)
        except TooMuchWork:
            self.rough = True
            opcodes = [("replace", 0, len(old_lines), 0, len(new_lines))]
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


def _range(start: int, stop: int) -> str:
    """Lines `start` to `stop` as a unified diff names them."""
    length = stop - start
    if length == 1:
        return str(start + 1)
    return f"{start + 1 if length else start},{length}"


__all__ = ["LineComparison", "TooMuchWork", "WordComparison"]
