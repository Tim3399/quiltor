from __future__ import annotations

import io
import re
import zipfile
from collections import Counter
from pathlib import PurePosixPath
from xml.etree import ElementTree as ET

from quiltor.application.manuscript_import import (
    MAX_DOCX_BYTES,
    ImportChapter,
    ImportUnit,
    InvalidManuscriptFile,
    ManuscriptLimitExceeded,
    ParsedManuscript,
    ParsedUnitManuscript,
    TrackedChangesManuscriptContent,
    TrackedMoveManuscriptContent,
    UnsupportedManuscriptContent,
)
from quiltor.domain.text_offsets import utf16_length
from quiltor.domain.white_space import trimmed_name, word_count
from quiltor.infrastructure.importing.archive_members import safe_member
from quiltor.infrastructure.importing.tracked_changes import (
    CHANGE_ELEMENTS,
    accept_tracked_changes,
    has_unsettled_changes,
)

W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
R = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
_STRUCTURES = frozenset(f"{W}{name}" for name in ("tbl", "altChunk", "customXml", "txbxContent"))
MAX_MEMBERS = 256
MAX_EXPANDED_BYTES = 32 * 1024 * 1024
MAX_XML_BYTES = 16 * 1024 * 1024
MAX_PARAGRAPHS = 100_000
MAX_TEXT_CHARS = 10_000_000
MAX_XML_NODES = 500_000
MAX_XML_DEPTH = 128
_FALSE = {"0", "false", "off", "no"}


def parse_docx(file_name: str, payload: bytes) -> ParsedManuscript:
    document, styles, warnings, package_title, notes = _docx_parts(payload)
    remarks = _remarks(document)
    _announce_remarks(warnings, notes, remarks, remarks)
    return _parse_document(file_name, document, styles, warnings, package_title)


def parse_docx_units(file_name: str, payload: bytes) -> ParsedUnitManuscript:
    document, styles, warnings, package_title, notes = _docx_parts(payload)
    before = _remarks(document)
    tracked_changes = _accept_changes(document)
    _announce_remarks(warnings, notes, before, _remarks(document))
    parsed, title = _paragraph_units(file_name, document, styles, warnings, package_title)
    units = tuple(
        ImportUnit(index, text, marks, heading)
        for index, (text, marks, heading) in enumerate(parsed)
    )
    if not units:
        raise InvalidManuscriptFile("The DOCX contains no manuscript paragraphs.")
    warnings["formatting"] += sum(unit.is_heading and bool(unit.marks) for unit in units)
    return ParsedUnitManuscript(
        format="docx",
        title=title,
        units=units,
        source_words=sum(word_count(unit.text) for unit in units),
        source_paragraphs=len(units),
        warnings=tuple(
            {"code": code, "count": count} for code, count in sorted(warnings.items()) if count
        ),
        tracked_changes=tracked_changes,
    )


def _accept_changes(document: ET.Element) -> int:
    """How many tracked changes were accepted. Only the units reader (contract v2) can tell the
    author, so `parse_docx` (v1) goes on refusing them (T-202)."""

    body = document.find(f"{W}body")
    if body is None:
        return 0
    number = accept_tracked_changes(body)
    # A table, a text box or a table of contents is refused as such below, whatever was changed
    # in it: accepting its changes in Word would not help.
    if has_unsettled_changes(body) and not _has_refused_structure(body):
        raise TrackedChangesManuscriptContent("The DOCX contains changes that cannot be settled.")
    return number


def _docx_parts(payload: bytes):
    if not payload:
        raise InvalidManuscriptFile("The DOCX file is empty.")
    if len(payload) > MAX_DOCX_BYTES:
        raise ManuscriptLimitExceeded("The decoded DOCX exceeds 8 MiB.")
    try:
        archive = zipfile.ZipFile(io.BytesIO(payload))
    except (zipfile.BadZipFile, OSError) as error:
        raise InvalidManuscriptFile("The DOCX is not a readable ZIP archive.") from error
    with archive:
        members = archive.infolist()
        if not members or len(members) > MAX_MEMBERS:
            raise ManuscriptLimitExceeded("The DOCX contains too many archive members.")
        names = [member.filename for member in members]
        if len(names) != len(set(names)):
            raise InvalidManuscriptFile("The DOCX contains duplicate archive members.")
        expanded = 0
        for member in members:
            if member.flag_bits & 1:
                raise InvalidManuscriptFile("Encrypted DOCX files are not supported.")
            if not safe_member(member.filename):
                raise InvalidManuscriptFile("The DOCX contains an unsafe archive member.")
            expanded += member.file_size
            if expanded > MAX_EXPANDED_BYTES:
                raise ManuscriptLimitExceeded("The expanded DOCX is too large.")
        if "word/document.xml" not in names:
            raise InvalidManuscriptFile("The DOCX has no main document part.")
        document = _read_xml(archive, "word/document.xml")
        styles = _styles(archive) if "word/styles.xml" in names else _StyleBook.empty()
        warnings = _package_warnings(names)
        notes: list[tuple[str, str | None]] = []
        for part, tag in (("word/footnotes.xml", "footnote"), ("word/endnotes.xml", "endnote")):
            if part in names:
                notes += _real_notes(_read_xml(archive, part), tag)
        package_title = _core_title(archive) if "docProps/core.xml" in names else ""
        return document, styles, warnings, package_title, notes


def _read_xml(archive: zipfile.ZipFile, name: str) -> ET.Element:
    info = archive.getinfo(name)
    if info.file_size > MAX_XML_BYTES:
        raise ManuscriptLimitExceeded("A DOCX XML part is too large.")
    try:
        payload = archive.read(info)
    except (zipfile.BadZipFile, NotImplementedError, RuntimeError) as error:
        raise InvalidManuscriptFile("A DOCX XML part cannot be read.") from error
    # XML declarations and DTD keywords are ASCII even when the containing XML is
    # UTF-16/32. Removing NUL code-unit padding catches both byte orders without
    # trusting or fully decoding a client-controlled encoding declaration.
    upper = payload.upper().replace(b"\0", b"")
    if b"<!DOCTYPE" in upper or b"<!ENTITY" in upper:
        raise InvalidManuscriptFile("DTD and entity declarations are not allowed in DOCX XML.")
    try:
        root = ET.fromstring(payload)  # noqa: S314 - DTD and entity declarations are rejected above
    except (ET.ParseError, RecursionError) as error:
        raise InvalidManuscriptFile("A DOCX XML part is malformed.") from error
    nodes = 0
    stack = [(root, 1)]
    while stack:
        element, depth = stack.pop()
        nodes += 1
        if nodes > MAX_XML_NODES or depth > MAX_XML_DEPTH:
            raise ManuscriptLimitExceeded("A DOCX XML part is too complex.")
        stack.extend((child, depth + 1) for child in element)
    return root


def _core_title(archive: zipfile.ZipFile) -> str:
    root = _read_xml(archive, "docProps/core.xml")
    element = root.find("{http://purl.org/dc/elements/1.1/}title")
    if element is None:
        return ""
    return trimmed_name(element.text or "")


class _StyleBook:
    def __init__(self, styles: dict[str, tuple], defaults, defaults_unsupported: bool = False):
        self.styles = styles
        self.defaults = defaults
        self.defaults_unsupported = defaults_unsupported

    @classmethod
    def empty(cls):
        return cls({}, {"bold": False, "italic": False})

    def properties(self, style_id: str | None) -> dict[str, bool]:
        result = dict(self.defaults)
        result.update(self.explicit_properties(style_id))
        return result

    def explicit_properties(self, style_id: str | None) -> dict[str, bool]:
        result = {}
        chain: list[dict[str, bool]] = []
        seen: set[str] = set()
        current = style_id
        while current and current not in seen and len(seen) < 64:
            seen.add(current)
            style = self.styles.get(current)
            if style is None:
                break
            chain.append(style[2])
            current = style[1]
        for values in reversed(chain):
            result.update(values)
        return result

    def has_unsupported_formatting(self, style_id: str | None) -> bool:
        current = style_id
        seen: set[str] = set()
        while current and current not in seen and len(seen) < 64:
            seen.add(current)
            style = self.styles.get(current)
            if style is None:
                break
            if style[3]:
                return True
            current = style[1]
        return False

    def is_heading_one(self, style_id: str | None) -> bool:
        current = style_id
        seen: set[str] = set()
        while current and current not in seen and len(seen) < 64:
            seen.add(current)
            style = self.styles.get(current)
            name = style[0] if style else current
            normalized = re.sub(r"[\s_-]", "", name).casefold()
            if normalized in {"heading1", "überschrift1", "uberschrift1"}:
                return True
            current = style[1] if style else None
        return False


_HEADING_ONE = {"heading1", "überschrift1", "uberschrift1"}


def _styles(archive: zipfile.ZipFile) -> _StyleBook:
    root = _read_xml(archive, "word/styles.xml")
    default_rpr = root.find(f"{W}docDefaults/{W}rPrDefault/{W}rPr")
    defaults = _properties(default_rpr)
    defaults.setdefault("bold", False)
    defaults.setdefault("italic", False)
    styles = {}
    for element in root.findall(f"{W}style"):
        style_id = element.get(f"{W}styleId")
        if not style_id:
            continue
        name_element = element.find(f"{W}name")
        based = element.find(f"{W}basedOn")
        name = name_element.get(f"{W}val", style_id) if name_element is not None else style_id
        style_rpr = element.find(f"{W}rPr")
        style_ppr = element.find(f"{W}pPr")
        normalized_name = re.sub(r"[\s_-]", "", name).casefold()
        # The default paragraph style and Heading 1 carry the look of body text and chapter
        # titles, which Quiltor replaces with its own; Word fills them in every file it saves.
        is_heading_one = normalized_name in _HEADING_ONE
        base_look = element.get(f"{W}default") in {"1", "true"} or is_heading_one
        ignored = _HEADING_ONE_LOOK_RPR if is_heading_one else _BASE_LOOK_RPR
        styles[style_id] = (
            name,
            based.get(f"{W}val") if based is not None else None,
            _properties(style_rpr),
            _unsupported_rpr(style_rpr, ignored if base_look else set())
            or (not base_look and _unsupported_style_ppr(style_ppr, normalized_name)),
        )
    return _StyleBook(styles, defaults, _unsupported_rpr(default_rpr, _BASE_LOOK_RPR))


def _properties(rpr: ET.Element | None) -> dict[str, bool]:
    if rpr is None:
        return {}
    result = {}
    for key, tag in (("bold", "b"), ("italic", "i")):
        element = rpr.find(f"{W}{tag}")
        if element is not None:
            result[key] = element.get(f"{W}val", "true").casefold() not in _FALSE
    return result


_MAPPED_RPR = {f"{W}b", f"{W}i", f"{W}rStyle"}
# The proofing switches: which language a spell checker uses and whether it checks at all.
# Word sets them on its own (another language detected, text pasted in), they change nothing
# a reader sees, so dropping them is no loss wherever they stand (F-337-1).
_PROOFING_RPR = frozenset({f"{W}lang", f"{W}noProof"})
# The look of a whole text -- typeface, size, colour, kerning. Quiltor sets its own
# typography, so dropping these loses nothing an author put into the text. This holds for
# the base styles only (see `_styles`); on a run or another style the author chose them.
_BASE_LOOK_RPR = {
    f"{W}rFonts",
    f"{W}sz",
    f"{W}szCs",
    f"{W}color",
    f"{W}kern",
    *_PROOFING_RPR,
}
# Word 2007/2010 and LibreOffice also write the complex-script counterparts of bold and
# italic into Heading 1 (w:bCs, w:iCs). Quiltor sets the chapter title in its own type, so the
# style's weight is not kept either way and nothing an author wrote is lost (T-350). Only the
# chapter title style: in a body style or on a run they would still mean bold Arabic or Hebrew.
_HEADING_ONE_LOOK_RPR = frozenset({*_BASE_LOOK_RPR, f"{W}bCs", f"{W}iCs"})
# Markers that carry no text: where a bookmark, an editing permission, a spelling error, a
# comment range or a move begins or ends. Word writes them between runs and, when they span
# whole paragraphs, between paragraphs in w:body (F-334-1). Between runs the paragraph reader
# passes over them already, as it reads only w:r; in w:body this list admits them. The
# content of a move (w:moveFrom, w:moveTo) is not a marker and stays refused.
_INVISIBLE_MARKERS = frozenset(
    f"{W}{name}"
    for name in (
        "bookmarkStart",
        "bookmarkEnd",
        "permStart",
        "permEnd",
        "proofErr",
        "commentRangeStart",
        "commentRangeEnd",
        "moveFromRangeStart",
        "moveFromRangeEnd",
        "moveToRangeStart",
        "moveToRangeEnd",
    )
)


_BODY_CHILDREN = frozenset({f"{W}p", f"{W}sectPr", *_INVISIBLE_MARKERS})


def _has_refused_structure(body: ET.Element) -> bool:
    """Whether the body holds a structure the reader refuses, tracked changes aside."""

    return any(part.tag in _STRUCTURES for part in body.iter()) or any(
        child.tag not in _BODY_CHILDREN and child.tag not in CHANGE_ELEMENTS for child in body
    )


def _unsupported_rpr(rpr: ET.Element | None, ignored: frozenset | set = frozenset()) -> bool:
    if rpr is None:
        return False
    # Children outside the main namespace (w14:ligatures and the like) are Word extensions
    # that only fine-tune rendering.
    tags = {child.tag for child in rpr if child.tag.startswith(W)}
    return bool(tags - _MAPPED_RPR - ignored)


def _package_warnings(names: list[str]) -> Counter:
    warnings = Counter()
    warnings["headers_footers"] = sum(
        name.startswith(("word/header", "word/footer")) for name in names
    )
    # Which ones, the text says; without a mark in it, that there are any is all there is to say.
    warnings["comments"] = int(any(name.startswith("word/comments") for name in names))
    return warnings


def _real_notes(root: ET.Element, tag: str) -> list[tuple[str, str | None]]:
    """Notes the author wrote, without the separators Word keeps in every notes part (T-334)."""

    return [
        (tag, note.get(f"{W}id"))
        for note in root.findall(f"{W}{tag}")
        if note.get(f"{W}type", "normal") == "normal"
    ]


_REMARKS = {
    f"{W}footnoteReference": "footnote",
    f"{W}endnoteReference": "endnote",
    f"{W}commentReference": "comment",
    # A comment over whole paragraphs starts in w:body, one on a word in its paragraph.
    f"{W}commentRangeStart": "comment",
}


def _remarks(document: ET.Element) -> set[tuple[str, str | None]]:
    """The notes and comments the text refers to, each once, by kind and number."""

    return {
        (_REMARKS[element.tag], element.get(f"{W}id"))
        for element in document.iter()
        if element.tag in _REMARKS
    }


def _announce_remarks(
    warnings: Counter,
    notes: list[tuple[str, str | None]],
    before: set[tuple[str, str | None]],
    left: set[tuple[str, str | None]],
) -> None:
    """Count the notes and comments the author loses, each once. `before` and `left` are the
    remarks of the text before and after its tracked changes were accepted: Word keeps a note
    whose reference was deleted until then."""

    gone = before - left
    comments = {remark for remark in left if remark[0] == "comment"}
    warnings["footnotes_endnotes"] = len((left - comments) | (set(notes) - gone))
    if comments or any(kind == "comment" for kind, _ in before):
        warnings["comments"] = len(comments)


# Word's Symbol font places its glyphs at private code points F020-F0FF (ECMA-376
# 17.3.3.30). The common ones are mapped to Unicode; any other symbol becomes U+FFFD and
# counts as lost formatting, so the author is told something did not come across.
_SYMBOL_FONT = {
    **dict(zip(range(0x41, 0x5B), "ΑΒΧΔΕΦΓΗΙϑΚΛΜΝΟΠΘΡΣΤΥςΩΞΨΖ", strict=True)),
    **dict(zip(range(0x61, 0x7B), "αβχδεφγηιϕκλμνοπθρστυϖωξψζ", strict=True)),
    0x5E: "⊥",
    0xA3: "≤",
    0xA5: "∞",
    0xAB: "↔",
    0xAC: "←",
    0xAD: "↑",
    0xAE: "→",
    0xAF: "↓",
    0xB0: "°",
    0xB1: "±",
    0xB3: "≥",
    0xB4: "\u00d7",  # multiplication sign
    0xB7: "•",
    0xB8: "÷",
    0xB9: "≠",
    0xBA: "≡",
    0xBB: "≈",
    0xBC: "…",
    0xD7: "⋅",
    0xDB: "⇔",
    0xDC: "⇐",
    0xDD: "⇑",
    0xDE: "⇒",
    0xDF: "⇓",
}
UNKNOWN_SYMBOL = "\ufffd"


def _symbol_text(sym: ET.Element) -> str:
    """The character a `w:sym` stands for, or U+FFFD when it has no Unicode meaning."""

    try:
        code = int(sym.get(f"{W}char", ""), 16)
    except ValueError:
        return UNKNOWN_SYMBOL
    in_font_area = 0xF000 <= code <= 0xF0FF
    if sym.get(f"{W}font", "").casefold() == "symbol":
        return _SYMBOL_FONT.get(code - 0xF000 if in_font_area else code, UNKNOWN_SYMBOL)
    if (
        in_font_area  # Wingdings and other picture fonts
        or code < 0x20
        or 0xD800 <= code <= 0xDFFF
        or 0xE000 <= code <= 0xF8FF
        or code > 0x10FFFF
    ):
        return UNKNOWN_SYMBOL
    return chr(code)


def _unsupported_style_ppr(ppr: ET.Element | None, normalized_name: str) -> bool:
    if ppr is None:
        return False
    for child in ppr:
        if (
            normalized_name in {"heading1", "überschrift1", "uberschrift1"}
            and child.tag == f"{W}outlineLvl"
            and child.get(f"{W}val") == "0"
        ):
            continue
        return True
    return False


def _parse_document(
    file_name: str,
    root: ET.Element,
    styles: _StyleBook,
    warnings: Counter,
    package_title: str,
) -> ParsedManuscript:
    parsed, title = _paragraph_units(file_name, root, styles, warnings, package_title)
    source_words = sum(word_count(text) for text, _marks, _heading in parsed)
    chapters: list[ImportChapter] = []
    current_title = title
    current_heading = ""
    current_paragraphs: list[tuple[str, tuple[dict, ...]]] = []
    saw_heading = False

    def finish() -> None:
        nonlocal current_paragraphs
        if not current_paragraphs and chapters and not current_heading:
            return
        body_text, marks = _join_paragraphs(current_paragraphs)
        chapters.append(
            ImportChapter(
                len(chapters),
                current_heading,
                current_title or f"Kapitel {len(chapters) + 1}",
                body_text,
                tuple(marks),
                len(current_paragraphs),
            )
        )
        current_paragraphs = []

    for text, marks, heading in parsed:
        if heading:
            if saw_heading or current_paragraphs:
                finish()
            saw_heading = True
            current_heading = text
            current_title = trimmed_name(text) or f"Kapitel {len(chapters) + 1}"
            if len(current_title) > 1000:
                raise InvalidManuscriptFile("A DOCX chapter heading exceeds the title limit.")
        else:
            current_paragraphs.append((text, marks))
    finish()
    if not chapters:
        chapters.append(ImportChapter(0, "", title, "", (), 0))
    warning_list = tuple(
        {"code": code, "count": count} for code, count in sorted(warnings.items()) if count
    )
    return ParsedManuscript(
        title=title,
        chapters=tuple(chapters),
        source_words=source_words,
        source_paragraphs=len(parsed),
        warnings=warning_list,
    )


def _paragraph_units(
    file_name: str,
    root: ET.Element,
    styles: _StyleBook,
    warnings: Counter,
    package_title: str,
):
    body = root.find(f"{W}body")
    if body is None:
        raise InvalidManuscriptFile("The DOCX has no document body.")
    moves = {f"{W}moveFrom", f"{W}moveTo"}
    tags = {element.tag for element in body.iter()}
    if tags & (CHANGE_ELEMENTS - moves) or _has_refused_structure(body):
        raise UnsupportedManuscriptContent("The DOCX contains unsupported body structures.")
    if tags & moves:
        # Moves are the only refused structure here, and Word settles them itself (accept or
        # reject), which the message to the author says (T-413).
        raise TrackedMoveManuscriptContent("The DOCX contains tracked moves.")
    paragraphs = body.findall(f"{W}p")
    if len(paragraphs) > MAX_PARAGRAPHS:
        raise ManuscriptLimitExceeded("The DOCX contains too many paragraphs.")
    parsed = []
    text_chars = 0
    for paragraph in paragraphs:
        value = _paragraph(paragraph, styles, warnings)
        text_chars += len(value[0])
        if text_chars > MAX_TEXT_CHARS:
            raise ManuscriptLimitExceeded("The DOCX contains too much text.")
        parsed.append(value)
    title = PurePosixPath(file_name.replace("\\", "/")).name
    if title.casefold().endswith(".docx"):
        title = title[:-5]
    title = trimmed_name(package_title or title, 100) or "Manuskript"
    return parsed, title


def _paragraph(paragraph: ET.Element, styles: _StyleBook, warnings: Counter):
    ppr = paragraph.find(f"{W}pPr")
    pstyle_element = ppr.find(f"{W}pStyle") if ppr is not None else None
    pstyle = pstyle_element.get(f"{W}val") if pstyle_element is not None else None
    outline = ppr.find(f"{W}outlineLvl") if ppr is not None else None
    heading = styles.is_heading_one(pstyle) or (
        outline is not None and outline.get(f"{W}val") == "0"
    )
    if ppr is not None and ppr.find(f"{W}numPr") is not None:
        warnings["numbering"] += 1
    if ppr is not None and {child.tag for child in ppr} - {
        f"{W}pStyle",
        f"{W}outlineLvl",
        f"{W}numPr",
        f"{W}rPr",
    }:
        warnings["formatting"] += 1
    if styles.has_unsupported_formatting(pstyle):
        warnings["formatting"] += 1
    if paragraph.findall(f".//{W}hyperlink"):
        warnings["hyperlinks"] += len(paragraph.findall(f".//{W}hyperlink"))
    images = paragraph.findall(f".//{W}drawing") + paragraph.findall(f".//{W}pict")
    warnings["images"] += len(images)
    fields = (
        paragraph.findall(f".//{W}fldSimple")
        + paragraph.findall(f".//{W}instrText")
        + paragraph.findall(f".//{W}fldChar")
    )
    warnings["fields"] += len(fields)
    parts: list[str] = []
    marks: list[dict] = []
    position = 0
    paragraph_style = styles.properties(pstyle)
    for run in paragraph.findall(f".//{W}r"):
        rpr = run.find(f"{W}rPr")
        rstyle_element = rpr.find(f"{W}rStyle") if rpr is not None else None
        rstyle = rstyle_element.get(f"{W}val") if rstyle_element is not None else None
        properties = dict(paragraph_style)
        if rstyle:
            properties.update(styles.explicit_properties(rstyle))
        properties.update(_properties(rpr))
        if (
            _unsupported_rpr(rpr, _PROOFING_RPR)
            or styles.has_unsupported_formatting(rstyle)
            or styles.defaults_unsupported
        ):
            warnings["formatting"] += 1
        allowed_run_children = {
            f"{W}rPr",
            f"{W}t",
            f"{W}tab",
            f"{W}br",
            f"{W}cr",
            f"{W}noBreakHyphen",
            f"{W}softHyphen",
            f"{W}drawing",
            f"{W}pict",
            f"{W}instrText",
            f"{W}fldChar",
            f"{W}commentReference",
            f"{W}footnoteReference",
            f"{W}endnoteReference",
            # Word writes this on saving wherever its layout began a page; it holds nothing.
            f"{W}lastRenderedPageBreak",
            f"{W}sym",
        }
        lost_symbols = sum(
            _symbol_text(child) == UNKNOWN_SYMBOL for child in run if child.tag == f"{W}sym"
        )
        warnings["formatting"] += lost_symbols
        if any(child.tag not in allowed_run_children for child in run):
            raise UnsupportedManuscriptContent("The DOCX contains unsupported run content.")
        text = "".join(
            child.text or ""
            if child.tag in {f"{W}t", f"{W}delText"}
            else "\t"
            if child.tag == f"{W}tab"
            else "\n"
            if child.tag in {f"{W}br", f"{W}cr"}
            else "\u2011"
            if child.tag == f"{W}noBreakHyphen"
            else "\u00ad"
            if child.tag == f"{W}softHyphen"
            else _symbol_text(child)
            if child.tag == f"{W}sym"
            else ""
            for child in run
        )
        if not text:
            continue
        start = position
        position += utf16_length(text)
        parts.append(text)
        for kind in ("bold", "italic"):
            if properties.get(kind):
                _append_mark(marks, start, position, kind)
    return "".join(parts), tuple(_canonical_marks(marks)), heading


def _join_paragraphs(paragraphs):
    body_parts = []
    marks = []
    offset = 0
    for index, (text, paragraph_marks) in enumerate(paragraphs):
        if index:
            body_parts.append("\n\n")
            offset += 2
        body_parts.append(text)
        for mark in paragraph_marks:
            _append_mark(marks, mark["from"] + offset, mark["to"] + offset, mark["kind"])
        offset += utf16_length(text)
    return "".join(body_parts), marks


def _append_mark(marks: list[dict], start: int, end: int, kind: str) -> None:
    if start == end:
        return
    if marks and marks[-1]["kind"] == kind and marks[-1]["to"] == start:
        marks[-1]["to"] = end
    else:
        marks.append({"from": start, "to": end, "kind": kind})


def _canonical_marks(marks: list[dict]) -> list[dict]:
    merged = []
    for kind in ("bold", "italic"):
        for mark in sorted(
            (candidate for candidate in marks if candidate["kind"] == kind),
            key=lambda candidate: (candidate["from"], candidate["to"]),
        ):
            if merged and merged[-1]["kind"] == kind and merged[-1]["to"] == mark["from"]:
                merged[-1]["to"] = mark["to"]
            else:
                merged.append(dict(mark))
    return sorted(merged, key=lambda mark: (mark["from"], mark["to"], mark["kind"]))


__all__ = ["parse_docx", "parse_docx_units"]
