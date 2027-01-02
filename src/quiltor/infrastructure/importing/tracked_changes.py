"""Accept the tracked changes of a Word body before its text is read (T-202).

Accepting means what Word's "accept all" means: what was inserted or moved here stays, what was
deleted or moved away goes, a deleted paragraph mark joins its paragraph with the next one, and
a changed look keeps the new look. The result holds no trace of a change, so the reader of the
paragraphs needs to know nothing about them.
"""

from __future__ import annotations

from collections import Counter
from xml.etree import ElementTree as ET

W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
_REMOVED = {f"{W}del": "deleted", f"{W}moveFrom": "moved away"}
_KEPT = {f"{W}ins": "inserted", f"{W}moveTo": "moved here"}
# The former look of a run, a paragraph, a list entry or a section.
_FORMER_LOOK = frozenset(
    f"{W}{name}" for name in ("rPrChange", "pPrChange", "sectPrChange", "numberingChange")
)
# What must not be left once the changes are accepted: a change at a place where this module does
# not know what it does to the text, or deleted text that no deletion encloses.
_UNSETTLED = frozenset(
    {
        *_REMOVED,
        *_KEPT,
        *_FORMER_LOOK,
        *(f"{W}{name}" for name in ("delText", "delInstrText", "cellIns", "cellDel", "cellMerge")),
    }
)
#: The elements that hold what was changed.
CHANGE_ELEMENTS = frozenset({*_REMOVED, *_KEPT})
# Runs of these alone carry nothing a reader sees; they do not separate two parts of a change.
_NO_CONTENT = frozenset(
    f"{W}{name}" for name in ("rPr", "commentReference", "lastRenderedPageBreak")
)


class _Changes:
    """Counts as a reader would: what one person changed in one piece is one change.

    Word writes such a piece in many elements, one per run and one per paragraph mark.
    """

    def __init__(self) -> None:
        self._found: Counter[str] = Counter()
        self._open: dict[str, tuple[str, str]] = {}
        self._layout_by: set[str] = set()
        #: No run of the paragraph was met yet: its first one continues the mark before it.
        self.paragraph_begins = True

    def meet(self, aspect: str, kind: str, change: ET.Element, beside: str = "") -> None:
        """`beside` is an aspect whose open piece this change may belong to as well."""

        piece = (kind, change.get(f"{W}author", ""))
        if self._open.get(aspect) != piece and self._open.get(beside) != piece:
            self._found[kind] += 1
        # Always the piece met last: the runs of one change then hold the same name, and no name
        # is read again for each of them.
        self._open[aspect] = piece

    def end(self, *aspects: str) -> None:
        for aspect in aspects:
            self._open.pop(aspect, None)

    def layout(self, notes: list[ET.Element]) -> None:
        """The notes on the former layout of the next paragraph, by one person or by several."""

        people = {note.get(f"{W}author", "") for note in notes}
        self._found["layout"] += len(people - self._layout_by)
        self._layout_by = people

    @property
    def number(self) -> int:
        """A move has two ends and counts once."""

        away, here = self._found["moved away"], self._found["moved here"]
        return self._found.total() - min(away, here)


def accept_tracked_changes(body: ET.Element) -> int:
    """Accept every change in the paragraphs of `body` in place; returns how many there were."""

    changes = _Changes()
    children: list[ET.Element] = []
    joined: list[ET.Element] = []
    last_gone: ET.Element | None = None
    for child in body:
        if child.tag in CHANGE_ELEMENTS and not len(child):
            continue
        if child.tag == f"{W}sectPr":
            _settle_section(child, changes)
        if child.tag != f"{W}p":
            children.append(child)
            continue
        _accept_inside(child, None, changes)
        properties = child.find(f"{W}pPr")
        content = [part for part in child if part is not properties]
        if _mark_goes(properties, changes):
            joined += content
            last_gone = child
            continue
        # The mark that stays decides about the paragraph: Word keeps style and layout there.
        child[:] = [*([properties] if properties is not None else []), *joined, *content]
        joined = []
        last_gone = None
        children.append(child)
    if last_gone is not None and any(_holds_content(part) for part in joined):
        # No paragraph follows that could take what is left; it keeps its own.
        properties = last_gone.find(f"{W}pPr")
        last_gone[:] = [*([properties] if properties is not None else []), *joined]
        end = next((i for i, part in enumerate(children) if part.tag == f"{W}sectPr"), None)
        children.insert(len(children) if end is None else end, last_gone)
    body[:] = children
    return changes.number


def has_unsettled_changes(body: ET.Element) -> bool:
    return any(element.tag in _UNSETTLED for element in body.iter())


def _holds_content(part: ET.Element) -> bool:
    """Whether a run is left in which a reader sees something: text, a picture, a note."""

    return any(child.tag not in _NO_CONTENT for run in part.iter(f"{W}r") for child in run)


def _accept_inside(
    element: ET.Element, within: tuple[str, ET.Element] | None, changes: _Changes
) -> None:
    """Settle the changes among the runs below `element`; `within` is the insertion around them."""

    children: list[ET.Element] = []
    _settle(element, within, changes, children)
    element[:] = children


def _settle(
    element: ET.Element,
    within: tuple[str, ET.Element] | None,
    changes: _Changes,
    children: list[ET.Element],
) -> None:
    """Add to `children` what stays of `element`; what an insertion holds goes there directly."""

    for child in element:
        if child.tag in _REMOVED:
            if len(child):
                changes.meet("text", _REMOVED[child.tag], child)
            continue
        if child.tag in _KEPT:
            _settle(child, (_KEPT[child.tag], child), changes, children)
            continue
        if child.tag == f"{W}r":
            _accept_run(child, within, changes)
        elif child.tag != f"{W}pPr" and len(child):
            _accept_inside(child, within, changes)
            if not len(child):
                continue  # a link whose whole text was deleted
        children.append(child)


def _accept_run(run: ET.Element, within: tuple[str, ET.Element] | None, changes: _Changes) -> None:
    properties = run.find(f"{W}rPr")
    if all(child.tag in _NO_CONTENT for child in run):
        if properties is not None:
            properties[:] = [part for part in properties if part.tag not in _FORMER_LOOK]
        return
    first, changes.paragraph_begins = changes.paragraph_begins, False
    if within is None:
        changes.end("text")
    else:
        changes.meet("text", *within)
    former = _take_former_look(properties) if properties is not None else []
    if former:
        changes.meet("look", "look", former[0], beside="look of the mark" if first else "")
    else:
        changes.end("look", "look of the mark")


def _mark_goes(properties: ET.Element | None, changes: _Changes) -> bool:
    """Whether the paragraph mark was deleted or moved away; settles the paragraph's layout."""

    changes.paragraph_begins = True
    if properties is None:
        changes.layout([])
        changes.end("text", "look of the mark")
        return False
    # The list belongs to the layout: entry after entry turned into a list is one piece.
    layout = [properties, *properties.findall(f"{W}numPr")]
    changes.layout([note for part in layout for note in _take_former_look(part)])
    section = properties.find(f"{W}sectPr")
    if section is not None:
        _settle_section(section, changes)
    mark = properties.find(f"{W}rPr")
    if mark is None:
        changes.end("text", "look of the mark")
        return False
    former = _take_former_look(mark)
    if former:
        changes.meet("look of the mark", "look", former[0], beside="look")
    else:
        changes.end("look of the mark")
    settled = {part.tag: part for part in mark if part.tag in _REMOVED or part.tag in _KEPT}
    mark[:] = [part for part in mark if part.tag not in settled]
    # An inserted mark that somebody deleted again is gone.
    for tag, kind in (*_REMOVED.items(), *_KEPT.items()):
        if tag in settled:
            changes.meet("text", kind, settled[tag])
            return tag in _REMOVED
    changes.end("text")
    return False


def _settle_section(section: ET.Element, changes: _Changes) -> None:
    former = _take_former_look(section)
    if former:
        changes.meet("section", "section", former[0])


def _take_former_look(properties: ET.Element) -> list[ET.Element]:
    """Take out the notes on how it looked before; a list entry notes with w:ins that it became
    one."""

    noted = _FORMER_LOOK | {f"{W}ins"} if properties.tag == f"{W}numPr" else _FORMER_LOOK
    former = [part for part in properties if part.tag in noted]
    if former:
        properties[:] = [part for part in properties if part.tag not in noted]
    return former


__all__ = ["CHANGE_ELEMENTS", "accept_tracked_changes", "has_unsettled_changes"]
