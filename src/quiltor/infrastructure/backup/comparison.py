"""Compare two texts by words or by lines, with a fixed limit on the work and on memory (T-692).

Every comparison is a search for the fewest changes. It costs little when the texts differ in few
places, however long they are and however far apart the places. Every search is paid from an
`Effort`, and every file has its share, so no file takes the steps of the others. Files that were
given up may be compared once more with the steps the others left. What stays too much is shown as
changed as a whole, and `rough` says so.
"""

from __future__ import annotations

import difflib
import re
import sys
from array import array
from collections.abc import Callable, Iterable, Sequence
from typing import Any

# Runs of non-space, single newlines, and runs of blanks kept separate, so rewrapping a paragraph
# does not read as every word having changed.
_TOKEN_RE = re.compile(r"\S+|\n|[^\S\n]+")
_LINE_ENDS = "\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029"  # where str.splitlines cuts
_Opcode = tuple[str, int, int, int, int]

#: What all files of one comparison may cost: one step for each token that is looked at, about
#: 0.3 µs, and each that led to a change is kept with four bytes. One search by words takes at
#: most half of its steps, so both find about 4,400 changes in one file.
WORD_STEPS = 20_000_000
LINE_STEPS = 10_000_000
#: Together these keep one comparison below 200 MB. Two versions of a chapter of 8 MiB fit,
#: unless their words or lines are a few letters long or the text needs four bytes a letter.
TEXT_BYTES = 36 * 1024 * 1024
TOKENS = 6_000_000
DIFFERENT_TOKENS = 200_000
LINES = 200_000
#: The answer, which exists twice while it is put together. By words, each line end that was
#: added or removed takes seven letters of it.
ANSWER_BYTES = 40 * 1024 * 1024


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

    def share(self, parts: int) -> Effort:
        """One of `parts` equal shares of what is left; what it does not use stays here."""
        return Effort(self.left // max(1, parts), self)


class _Known(difflib.SequenceMatcher):
    """Groups opcodes that are there already."""

    def __init__(self, opcodes: list[_Opcode]) -> None:
        super().__init__(None, "", "")
        self._known = opcodes

    def get_opcodes(self) -> list[Any]:
        return self._known


def _opcodes(old: Sequence[Any], new: Sequence[Any], steps: Effort) -> list[_Opcode]:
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
        _add_all(found, _fewest_changes(old[head:old_end], new[head:new_end], steps), head, head)
    else:
        _add(found, "delete" if head < old_end else "insert", head, old_end, head, new_end)
    _add(found, "equal", old_end, len(old), new_end, len(new))
    return found


def _fewest_changes(old: Sequence[Any], new: Sequence[Any], steps: Effort) -> list[_Opcode]:
    """The shortest way from `old` to `new` that adds and removes single tokens (the
    difference algorithm of Eugene Myers, 1986). A way that has removed k tokens more than it
    added is on diagonal k. `reach` is how far in `old` the ways with one change less come, on
    the diagonals -changes + 1, -changes + 3, ..."""
    n, m = len(old), len(new)
    reach = [0]
    rounds: list[array[int]] = []
    for changes in range(n + m + 1):
        steps.spend(changes + 1)
        walked, most = 0, steps.left
        further: list[int] = []
        try:
            for at in range(changes + 1):
                if at == 0 or (at != changes and reach[at - 1] < reach[at]):
                    x = reach[at]  # by adding a token
                else:
                    x = reach[at - 1] + 1  # by removing one
                start, k = x, 2 * at - changes
                while x < n and x - k < m and old[x] == new[x - k]:
                    x += 1
                walked += x - start
                if x >= n and x - k >= m:
                    return _way_back(rounds, n, m)
                if walked > most:
                    raise TooMuchWork
                further.append(x)
        finally:
            steps.spend(min(walked, most))
        rounds.append(array("i", further))
        reach = further
    raise AssertionError("removing and adding every token is always a way")


def _way_back(rounds: list[array[int]], n: int, m: int) -> list[_Opcode]:
    x, y = n, m
    back: list[_Opcode] = []
    for changes in range(len(rounds), 0, -1):
        k, reach = x - y, rounds[changes - 1]
        at = (k + changes) // 2
        added = at == 0 or (at != changes and reach[at - 1] < reach[at])
        i = reach[at] if added else reach[at - 1]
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


def _add_all(found: list[_Opcode], more: Iterable[_Opcode], i: int, j: int) -> None:
    """Add the opcodes of a part that begins at `i` and `j`."""
    for tag, i1, i2, j1, j2 in more:
        _add(found, tag, i + i1, i + i2, j + j1, j + j2)


def _line_by_line(
    old: array[int], new: array[int], line_end: int, steps: Effort
) -> tuple[list[_Opcode], bool]:
    """How the words of `old` become those of `new` when they differ in too many places to be
    searched as one: the lines first, then the words of the lines that changed. Also whether
    words that did not change may stand there as changed."""
    all_changed: list[_Opcode] = [("replace", 0, len(old), 0, len(new))]
    lines = _within(_lines, old, new, line_end)
    if lines is None:
        return all_changed, True
    old_lines, old_at, new_lines, new_at = lines
    blocks = _within(_opcodes, old_lines, new_lines, steps.share(2))
    if blocks is None or len(blocks) == 1:  # one block is what was searched already
        return all_changed, True
    found: list[_Opcode] = []
    rough = False
    to_search = sum(tag == "replace" for tag, *_ in blocks)
    for tag, i1, i2, j1, j2 in blocks:
        i1, i2, j1, j2 = old_at[i1], old_at[i2], new_at[j1], new_at[j2]
        words: list[_Opcode] = [(tag, 0, i2 - i1, 0, j2 - j1)]
        if tag == "replace":
            searched = _within(_opcodes, old[i1:i2], new[j1:j2], steps.share(to_search))
            to_search -= 1
            rough = rough or searched is None
            words = searched or words
        _add_all(found, words, i1, j1)
    return found, rough


def _within[**P, T](search: Callable[P, T], *args: P.args, **kwargs: P.kwargs) -> T | None:
    """What `search` finds, or None. Whatever comes next runs outside an `except`, which would
    keep everything the given up search had in memory."""
    try:
        return search(*args, **kwargs)
    except TooMuchWork:
        return None


def _lines(
    old: array[int], new: array[int], line_end: int
) -> tuple[array[int], array[int], array[int], array[int]]:
    """The lines of `old`, each as a number, and where they begin; then those of `new`."""
    known: dict[bytes, int] = {}
    room = Effort(LINES)
    found: list[array[int]] = []
    for words in (old, new):
        room.spend(words.count(line_end) + 1)
        lines, at = array("i"), array("i", [0])
        while at[-1] < len(words):
            try:
                end = words.index(line_end, at[-1]) + 1
            except ValueError:
                end = len(words)
            lines.append(known.setdefault(words[at[-1] : end].tobytes(), len(known)))
            at.append(end)
        found += [lines, at]
    old_lines, old_at, new_lines, new_at = found
    return old_lines, old_at, new_lines, new_at


def _size(old: str, new: str) -> int:
    return sys.getsizeof(old) + sys.getsizeof(new)


def _bytes_a_letter(text: str) -> int:
    """What Python keeps for each letter: the widest one decides for all."""
    if text.isascii():
        return 1
    widest = max(text)
    return 1 if widest <= "\xff" else 2 if widest <= "\uffff" else 4


class _Comparison:
    """The files of one comparison. They share the steps and the limits on their texts."""

    def __init__(self, files: int, steps: int, longest: int) -> None:
        self._steps = Effort(steps)
        self._longest = longest
        #: The files for which what did not change may stand there as changed.
        self._given_up: set[str] = set()
        self._begin(files)

    def _begin(self, files: int) -> None:
        self._files = files
        self._first_share = self._steps.share(files).left
        self._bytes = Effort(TEXT_BYTES)
        self._length = Effort(self._longest)  # tokens or lines

    @property
    def rough(self) -> bool:
        return bool(self._given_up)

    def _next_share(self) -> Effort:
        share = self._steps.share(self._files)
        self._files -= 1
        return share

    def once_more(self) -> set[str]:
        """The files to compare once more, now that the others have left more steps than each had
        at first; none where that would be no help."""
        again = set(self._given_up)
        if not again or self._steps.share(len(again)).left <= self._first_share:
            return set()
        self._begin(len(again))
        return again


class WordComparison(_Comparison):
    """By words. `TooMuchWork`: the texts are too long for that."""

    def __init__(self, files: int = 1) -> None:
        super().__init__(files, WORD_STEPS, TOKENS)
        self._letters: dict[str, int] = {}  # of the answer, for each file
        self._bytes_a_letter = 1  # the answer is one text: its widest letter decides

    def __call__(self, path: str, old: str, new: str) -> str:
        """The changed lines with removals as [-this-] and additions as {+that+}, inline; a line
        end that was removed or added is a ¶ at the end of its mark. One line stands around the
        changes, and @@ heads each group. The versions panel parses exactly this
        (packages/client/src/modules/history), so the shape is a contract."""
        self._bytes.spend(_size(old, new))
        self._bytes_a_letter = max(self._bytes_a_letter, *map(_bytes_a_letter, (old, new)))
        self._letters.pop(path, None)
        most = ANSWER_BYTES // self._bytes_a_letter - sum(self._letters.values())
        room = Effort(most)
        shown = _Shown(room)
        at = 0
        for i1, i2, j1, j2 in self._changes(path, old, new):
            shown.equal(new[at:j1])
            shown.changed(old, i1, i2, "[-", "-]")
            shown.changed(new, j1, j2, "{+", "+}")
            at = j2
        shown.rest(new[at:])
        self._letters[path] = most - room.left
        return "".join(shown.pieces)

    def _changes(self, path: str, old: str, new: str) -> list[tuple[int, int, int, int]]:
        """Where the changed parts begin and end, in `old` and in `new`. The numbers of the words
        are let go before the answer is written."""
        self._given_up.discard(path)
        head, tail = _equal_lines(old, new)
        known: dict[str, int] = {}
        old_words, old_at = self._cut(old, head, len(old) - tail, known)
        new_words, new_at = self._cut(new, head, len(new) - tail, known)
        line_end = known.get("\n", -1)
        del known
        steps = self._next_share()
        opcodes = _within(_opcodes, old_words, new_words, steps.share(2))
        if opcodes is None:
            opcodes, rough = _line_by_line(old_words, new_words, line_end, steps)
            if rough:
                self._given_up.add(path)
        return [
            (old_at[i1], old_at[i2], new_at[j1], new_at[j2])
            for tag, i1, i2, j1, j2 in opcodes
            if tag != "equal"
        ]

    def _cut(
        self, text: str, start: int, end: int, known: dict[str, int]
    ) -> tuple[array[int], array[int]]:
        """The words and blanks of a part of `text`, each as its number in `known`, and where
        they begin; the end of the part comes last."""
        words, at = array("i"), array("i")
        for token in _TOKEN_RE.finditer(text, start, end):
            words.append(known.setdefault(token.group(), len(known)))
            at.append(token.start())
            if len(words) > self._length.left or len(known) > DIFFERENT_TOKENS:
                raise TooMuchWork
        self._length.spend(len(words))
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
    """The lines of a text that changed, and one line around them. Every line carries its own
    end, and another one parts it from the next. Every letter is paid from `room` before it is
    written."""

    def __init__(self, room: Effort) -> None:
        self._room = room
        #: What is shown; put together, it is the answer.
        self.pieces: list[str] = []
        self._line_begins = False  # after the last change, not within its line

    def equal(self, text: str) -> None:
        """What did not change, before a change."""
        before = text.rfind("\n", 0, max(0, text.rfind("\n"))) + 1
        if self.pieces:
            after = self._line_after(text)
            if after >= before:
                self._write(text)
                return
            self._write(text[:after])
        self._room.spend(3)
        self.pieces.append("@@\n")
        self._write(text[before:])

    def changed(self, text: str, begin: int, stop: int, start: str, end: str) -> None:
        """The part of `text` from `begin` to `stop`."""
        if begin == stop:
            return
        # A mark must not go over a line end: the panel reads line by line.
        line_end = f"¶{end}\n\n"
        self._line_begins = text[stop - 1] == "\n"
        last = line_end if self._line_begins else end
        stop -= self._line_begins
        ends = text.count("\n", begin, stop)
        grown = len(line_end + start) - 1
        self._room.spend(len(start) + stop - begin + ends * grown + len(last))
        marked = text[begin:stop].replace("\n", line_end + start)
        self.pieces += [start, marked, last]

    def rest(self, text: str) -> None:
        """What did not change, after the last change."""
        after = self._line_after(text)
        if after < len(text):
            self._write(text[: after - 1])
            self._room.spend(1)
            self.pieces.append("\n")
        else:
            self._write(text)

    def _line_after(self, text: str) -> int:
        """Where the line after the last change ends."""
        at = 0
        for _ in range(1 if self._line_begins else 2):
            at = text.find("\n", at) + 1
            if not at:
                return len(text)
        return at

    def _write(self, text: str) -> None:
        self._room.spend(len(text) + text.count("\n"))
        self.pieces.append(text.replace("\n", "\n\n"))


class LineComparison(_Comparison):
    """By lines. It always answers."""

    def __init__(self, files: int = 1) -> None:
        super().__init__(files, LINE_STEPS, LINES)

    def __call__(self, path: str, old: str, new: str) -> str:
        """A unified diff."""
        try:
            self._bytes.spend(_size(old, new))
            ends = sum(text.count(end) for text in (old, new) for end in _LINE_ENDS)
            self._length.spend(ends + 2)
        except TooMuchWork:
            return f"Files a/{path} and b/{path} are too large to compare"
        self._given_up.discard(path)
        old_lines, new_lines = old.splitlines(), new.splitlines()
        try:
            opcodes = _opcodes(old_lines, new_lines, self._next_share())
        except TooMuchWork:
            self._given_up.add(path)
            opcodes = [("replace", 0, len(old_lines), 0, len(new_lines))]
        out = [f"--- a/{path}\n+++ b/{path}"]  # the lines are put in as they are, not copied
        for group in _Known(opcodes).get_grouped_opcodes(3):
            first, last = group[0], group[-1]
            out.append(f"\n@@ -{_range(first[1], last[2])} +{_range(first[3], last[4])} @@")
            for tag, i1, i2, j1, j2 in group:
                if tag == "equal":
                    out += [part for line in old_lines[i1:i2] for part in ("\n ", line)]
                    continue
                out += [part for line in old_lines[i1:i2] for part in ("\n-", line)]
                out += [part for line in new_lines[j1:j2] for part in ("\n+", line)]
        return "".join(out) if len(out) > 1 else ""


def _range(start: int, stop: int) -> str:
    """Lines `start` to `stop` as a unified diff names them."""
    length = stop - start
    if length == 1:
        return str(start + 1)
    return f"{start + 1 if length else start},{length}"


__all__ = ["LineComparison", "TooMuchWork", "WordComparison"]
