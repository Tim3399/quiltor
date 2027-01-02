"""Human-readable Markdown mirrors of the SQLite-authoritative manuscript and character
profiles -- these exist purely for reading, backups, and the snapshot history, never as a
second source of truth (SQLite always wins on load)."""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
import unicodedata
import uuid
from collections.abc import Callable, Mapping
from datetime import datetime
from pathlib import Path
from typing import Any

from quiltor.application.backup_manifest import MAX_FILENAME_BYTES, portable_name
from quiltor.domain.story_world.profile import normalize_profile
from quiltor.domain.text_offsets import utf16_length, utf16_offsets_to_indices

MIRROR_RE = re.compile(r"^\d{2,} - .*\.md$")  # writer uses f"{i:02d} - ...", unbounded above 99


# What the number and the suffix of a mirror may take, up to the manifest's 20 000 files.
_AROUND_NAME_BYTES = len("20000 - .md")
# Far more than the 70 characters a name keeps. A title of any length can reach `safe_name`.
_TITLE_CHARACTERS_READ = 1000


def safe_name(title: str) -> str:
    """A title as part of a mirror's name, one a version of the world accepts (T-296)."""
    name = portable_name((title or "")[:_TITLE_CHARACTERS_READ]).strip()
    name = re.sub(r"\s+", " ", name) or "Ohne Titel"
    return portable_name(name[:70], MAX_FILENAME_BYTES - _AROUND_NAME_BYTES)


def earlier_name(title: str) -> str:
    """`safe_name` as released up to v3.26.3, to find the mirrors written under it (T-296)."""
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "", title or "").strip()
    return (re.sub(r"\s+", " ", name) or "Ohne Titel")[:70]


def markdown_body(body: str, marks) -> str:
    """Bold and italic live as ranges beside the manuscript body, never as characters in it.

    The grammar check, mention scanner and assistant all read the raw text. The mirror is
    Markdown, so only here do the ranges become `**fett**`/`*kursiv*`.

    Mirrors ``markdownBody()`` in the manuscript module's ``marks.ts``; the two exports have
    to read the same, while their runtime-specific range traversal stays separate.
    """
    if not isinstance(marks, list) or not body:
        return body
    body_length = utf16_length(body)
    normalized_marks = []
    offsets: list[int] = []
    for mark in marks:
        if not isinstance(mark, dict) or mark.get("kind") not in ("bold", "italic"):
            continue
        start, end = mark.get("from"), mark.get("to")
        if type(start) is not int or type(end) is not int:
            continue
        normalized = (max(0, start), min(end, body_length), mark["kind"])
        if normalized[1] <= normalized[0]:
            continue
        normalized_marks.append(normalized)
        offsets.extend(normalized[:2])
    indices = utf16_offsets_to_indices(body, offsets)
    if indices is None:
        return body
    bold = bytearray(len(body))
    italic = bytearray(len(body))
    for start, end, kind in normalized_marks:
        span = bold if kind == "bold" else italic
        for index in range(indices[start], indices[end]):
            span[index] = 1
    if not any(bold) and not any(italic):
        return body

    out, run_start = [], 0
    for index in range(1, len(body) + 1):
        same = (
            index < len(body)
            and bold[index] == bold[run_start]
            and italic[index] == italic[run_start]
        )
        if same:
            continue
        out.append(_emphasize(body[run_start:index], bold[run_start], italic[run_start]))
        run_start = index
    return "".join(out)


def _emphasize(text: str, bold: int, italic: int) -> str:
    """Markdown emphasis cannot cross a blank line and its delimiters must not sit against
    whitespace, so a run is split at paragraph breaks and trimmed before it is wrapped."""
    if not bold and not italic:
        return text
    open_marker = ("**" if bold else "") + ("*" if italic else "")
    close_marker = ("*" if italic else "") + ("**" if bold else "")
    pieces = re.split(r"(\n\s*\n)", text)
    wrapped = []
    for piece in pieces:
        if not piece.strip() or re.fullmatch(r"\n\s*\n", piece):
            wrapped.append(piece)
            continue
        lead = piece[: len(piece) - len(piece.lstrip())]
        tail = piece[len(piece.rstrip()) :]
        wrapped.append(f"{lead}{open_marker}{piece.strip()}{close_marker}{tail}")
    return "".join(wrapped)


def note_markdown(note: str, marks, heading_offset: int = 0) -> str:
    """Render note marks as Markdown while keeping the persisted note plain.

    Note offsets are JavaScript/CodeMirror UTF-16 offsets. Heading marks cover
    exactly one non-empty source line; ``heading_offset`` nests them below a
    surrounding mirror section such as ``## Notizen``.
    """
    if not isinstance(note, str) or not note:
        return note
    if not isinstance(marks, list):
        return note

    safe_heading_offset = heading_offset if type(heading_offset) is int else 0
    output: list[str] = []
    line_start = 0
    for line in note.split("\n"):
        line_length = utf16_length(line)
        line_end = line_start + line_length
        inline_marks = []
        heading_level = None

        for mark in marks:
            if not isinstance(mark, dict):
                continue
            kind = mark.get("kind")
            start, end = mark.get("from"), mark.get("to")
            if type(start) is not int or type(end) is not int:
                continue
            if kind in {"bold", "italic"}:
                clipped_start = max(start, line_start)
                clipped_end = min(end, line_end)
                if clipped_end > clipped_start:
                    inline_marks.append(
                        {
                            "from": clipped_start - line_start,
                            "to": clipped_end - line_start,
                            "kind": kind,
                        }
                    )
            elif (
                kind == "heading"
                and start == line_start
                and end == line_end
                and line
                and type(mark.get("level")) is int
                and mark["level"] in {1, 2, 3}
            ):
                heading_level = mark["level"]

        prefix = ""
        if heading_level is not None:
            level = max(1, min(6, heading_level + safe_heading_offset))
            prefix = f"{'#' * level} "
        output.append(prefix + markdown_body(line, inline_marks))
        line_start = line_end + 1

    return "\n".join(output)


def manuscript_files(chapters, name_of: Callable[[str], str] | None = None) -> dict[str, str]:
    """The mirror files of chapters given in tree order (`chapters_in_tree_order`)."""
    files: dict[str, str] = {}
    for i, ch in enumerate(chapters, start=1):
        title = ch.get("title") or f"Kapitel {i}"
        body = markdown_body(ch.get("body") or "", ch.get("marks") or [])
        note = note_markdown(ch.get("note") or "", ch.get("noteMarks") or []).strip()
        text = f"# {title}\n\n{body.rstrip()}\n"
        if note:
            text += "\n---\n\n<!-- Notiz\n" + note.rstrip() + "\n-->\n"
        files[f"{i:02d} - {(name_of or safe_name)(title)}.md"] = text
    return files


def profile_files(state, name_of: Callable[[str], str] | None = None) -> dict[str, str]:
    """The mirror files of the character profiles of a story-world state."""
    nodes = state.get("nodes", [])
    edges = state.get("edges", [])
    names = {n.get("id"): (n.get("name") or "Ohne Namen") for n in nodes}
    files: dict[str, str] = {}

    for i, n in enumerate(nodes, start=1):
        name = n.get("name") or "Ohne Namen"
        lines = [f"# {name}", ""]
        if n.get("label"):
            lines += [f"*{n['label']}*", ""]
        if n.get("sub"):
            lines += [n["sub"], ""]

        # infrastructure is not strict: the profile is read untyped below.
        prof: dict[str, Any] = normalize_profile(n.get("profile"), str(n.get("id", "")))
        notes = note_markdown(
            prof.get("notes") or "", prof.get("noteMarks") or [], heading_offset=2
        ).strip()
        if notes:
            lines += ["## Notizen", "", notes, ""]
        for field in prof.get("fields") or []:
            k = (field.get("key") or "").strip()
            v = (field.get("value") or "").strip()
            if k or v:
                lines += [f"## {k or 'Ohne Titel'}", "", v, ""]

        relationships = []
        for e in edges:
            if e.get("from") == n.get("id"):
                relationships.append(
                    f"- → {names.get(e.get('to'), '?')}"
                    + (f" — {e['label']}" if e.get("label") else "")
                )
            elif e.get("to") == n.get("id"):
                relationships.append(
                    f"- ← {names.get(e.get('from'), '?')}"
                    + (f" — {e['label']}" if e.get("label") else "")
                )
        if relationships:
            lines += ["## Verbindungen im Diagramm", "", *relationships, ""]

        files[f"{i:02d} - {(name_of or safe_name)(name)}.md"] = "\n".join(lines).rstrip() + "\n"
    return files


def mirror_text(chapters, manuscript_dir: Path, *, remember: bool = True) -> None:
    """Write every chapter to Markdown for reading, backups, and versioning."""
    write_mirror(manuscript_dir, manuscript_files(chapters), remember=remember)


def mirror_profiles(state, profile_dir: Path, *, remember: bool = True) -> None:
    """Write every character profile to readable, versionable Markdown."""
    write_mirror(profile_dir, profile_files(state), remember=remember)


# --- The one writer of the mirrors (T-438) -------------------------------------------------
#
# The mirrors are an output: Quiltor never reads them back. What a person changed in one is
# theirs, though, and is never overwritten or deleted. A file belongs to Quiltor when its name
# and its checksum are in the world's ledger (`data/mirror-state/<world>.json`); everything
# else is set aside as "Von Hand …" before its name is written, or left where it is. One file of
# somebody's own is renamed even so: one that looks like a mirror, or starts with "Von Hand", under
# a name a version refuses.

LEDGER_DIRECTORY = "mirror-state"
TEMP_PREFIX = ".quiltor-mirror-"
TEMP_SUFFIX = ".tmp"
HAND_PREFIX = "Von Hand"


class MirrorIncomplete(OSError):
    """Some mirror files were held by another program and were left as they were."""


def checksum(data: bytes) -> str | None:
    """The checksum of a mirror's text; None for bytes that are no UTF-8 text.

    A byte order mark and Windows line ends are no change of the text: an editor that adds
    them has not made the file somebody's work.
    """
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        return None
    return text_checksum(text)


def text_checksum(text: str) -> str:
    text = text.removeprefix("\ufeff").replace("\r\n", "\n")
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def same_name(name: str) -> str:
    """Two names that only differ in case or Unicode form name the same mirror."""
    return unicodedata.normalize("NFC", name).casefold()


def ledger_path(directory: Path) -> Path:
    """`data/manuscripts/<world>` keeps its ledger at `data/mirror-state/<world>.json`."""
    return directory.parent.parent / LEDGER_DIRECTORY / f"{directory.name}.json"


def _ledger_kind(directory: Path) -> str:
    return directory.parent.name


def _read_ledger(path: Path) -> dict[str, Any]:
    try:
        ledger = json.loads(path.read_bytes().decode("utf-8"))
    except (OSError, ValueError):
        return {}
    return ledger if isinstance(ledger, dict) else {}


def _remembered(directory: Path) -> dict[str, list[str]] | None:
    """The files of this folder the ledger knows; None when there is no readable ledger."""
    entries = _read_ledger(ledger_path(directory)).get(_ledger_kind(directory))
    if not isinstance(entries, dict):
        return None
    if not all(
        isinstance(name, str)
        and isinstance(sums, list)
        and all(isinstance(value, str) for value in sums)
        for name, sums in entries.items()
    ):
        return None
    return entries


def _write_ledger(directory: Path, entries: Mapping[str, list[str]]) -> None:
    path = ledger_path(directory)
    path.parent.mkdir(parents=True, exist_ok=True)
    ledger = _read_ledger(path)
    ledger[_ledger_kind(directory)] = {name: list(sums) for name, sums in entries.items()}
    _replace_atomically(path, json.dumps(ledger, ensure_ascii=False, sort_keys=True).encode())


def _replace_atomically(path: Path, data: bytes) -> None:
    staged = path.with_name(f"{TEMP_PREFIX}{uuid.uuid4().hex}{TEMP_SUFFIX}")
    try:
        with open(staged, "wb") as file:
            file.write(data)
        os.replace(staged, path)
    finally:
        staged.unlink(missing_ok=True)


def mirrors_adopted(directory: Path) -> bool:
    """Whether this mirror folder has a ledger; without one, the first run adopts it."""
    return _remembered(directory) is not None


def is_remembered(directory: Path, name: str) -> bool:
    """Whether the file counts as one Quiltor wrote.

    The ledger says so. A folder without one (a world not saved since v3.26.2) is judged by
    the name, so a mirror is not taken for the author's file. A mirror the first run could not
    read stays out of the ledger and counts as the author's: nothing tells the two apart.
    """
    ledger = _remembered(directory)
    if ledger is None:
        return bool(MIRROR_RE.match(name))
    return same_name(name) in {same_name(known) for known in ledger}


def adopt(directory: Path, files: Mapping[str, str]) -> None:
    """The first run: remember the files that are exactly what Quiltor wrote before.

    `files` are the mirrors of the state the database held **before** this save or restore.
    A file with that very text holds nothing the database does not; that is the only proof
    that it is Quiltor's. A match in a version is none: a version takes along hand changes.
    """
    if mirrors_adopted(directory):
        return
    entries: dict[str, list[str]] = {}
    unreadable = 0
    for name, text in files.items():
        path = directory / name
        # An earlier name can be too long for the file system: no file then, and no error.
        if not os.path.isfile(path):
            continue
        written = text_checksum(text)
        try:
            data = path.read_bytes()
        except OSError:
            # Held by another program, or offline in a synced folder: this one file stays
            # unproven, the others are still adopted (F-438-5).
            unreadable += 1
            continue
        if checksum(data) == written:
            entries[name] = [written]
    _write_ledger(directory, entries)
    if unreadable:
        raise MirrorIncomplete(f"Mirror files that could not be read: {unreadable}")


def write_mirror(directory: Path, files: Mapping[str, str], *, remember: bool = True) -> None:
    """Write the mirror files of one folder; set aside or leave every file a person changed.

    Without a ledger (after an update, a copied folder, a migration on opening) only missing
    files and files with the same text are written and remembered: nothing is replaced, set
    aside or deleted. A file held by another program is left as it was, the others are
    finished, and MirrorIncomplete is raised at the end; the next run catches up.
    """
    directory.mkdir(parents=True, exist_ok=True)
    for leftover in directory.glob(f"{TEMP_PREFIX}*{TEMP_SUFFIX}"):
        with contextlib.suppress(OSError):
            leftover.unlink()
    remembered = _remembered(directory)
    cautious = remembered is None
    known: dict[str, set[str]] = {}
    for name, sums in (remembered or {}).items():
        known.setdefault(same_name(name), set()).update(sums)
    present = {path.name: path for path in directory.glob("*.md") if path.is_file()}

    # Before the files: the ledger knows the old and the new text of every file to be
    # written, so that after a crash in between neither of them counts as somebody's work.
    before: dict[str, list[str]] = {}
    for name, text in files.items():
        written = text_checksum(text)
        before[name] = sorted(known.get(same_name(name), set()) | {written})
    for name in present:
        if name not in files and same_name(name) in known:
            before[name] = sorted(known[same_name(name)])
    if not cautious:
        _write_ledger(directory, before)

    after: dict[str, list[str]] = {}
    skipped: list[str] = []
    for name, text in files.items():
        key = same_name(name)
        written = text_checksum(text)
        target = directory / name
        current = _current_file(target, present)
        try:
            seen = checksum(current.read_bytes()) if current is not None else None
            if current is None:
                _publish(target, text, None)
            elif seen == written and current.name == name:
                pass
            elif cautious:
                if seen != written:
                    continue  # not proven Quiltor's: the next save with a ledger decides
                current.unlink()
                _publish(target, text, None)
            elif seen is not None and seen in known.get(key, set()):
                if current.name != name:
                    current.unlink()
                    seen = None
                _publish(target, text, seen)
            else:
                set_aside(current)
                _publish(target, text, None)
        except PermissionError:
            skipped.append(name)
            # What is on the disk is still what the ledger knew before this run (F-438-3).
            if key in known:
                after[name] = sorted(known[key])
            continue
        after[name] = [written]

    written_now = {directory / name for name in files}
    for name, path in present.items():
        key = same_name(name)
        # A mirror name an earlier release gave and no version accepts: one such file and no
        # version of the world can be made (T-296). Changed by a person, it is set aside.
        refused = not cautious and _refused_mirror(name)
        if name in files or not (key in known or refused):
            continue  # somebody's own file, or a name just written
        try:
            if any(path.samefile(other) for other in written_now if other.exists()):
                continue  # a file system that ignores case: this is the file just written
            if key in known and checksum(path.read_bytes()) in known[key]:
                path.unlink()
            elif refused and name.startswith(HAND_PREFIX):
                _make_portable(path)  # set aside before: no second stamp
            elif refused:
                set_aside(path)
        except FileNotFoundError:
            pass
        except PermissionError:
            skipped.append(name)
            if key in known:
                after[name] = sorted(known[key])
    if remember or not cautious:
        # A cautious run after a failed adoption writes no ledger: the next save tries the
        # adoption again instead of taking this run's partial picture as the whole one.
        _write_ledger(directory, after)
    if skipped:
        raise MirrorIncomplete(f"Mirror files in use by another program: {len(skipped)}")


def _refused_mirror(name: str) -> bool:
    """A file under a name of Quiltor's own shape that a version would refuse."""
    ours = MIRROR_RE.match(name) or name.startswith(HAND_PREFIX)
    return bool(ours) and portable_name(name, MAX_FILENAME_BYTES) != name


def has_refused_mirror(directory: Path) -> bool:
    """Whether a file there keeps every version of the world from being made."""
    return any(_refused_mirror(path.name) for path in directory.glob("*.md"))


def _current_file(target: Path, present: Mapping[str, Path]) -> Path | None:
    """The file that holds `target`'s name: itself, or on a file system that ignores case,
    the file whose name differs from it only in case."""
    if target.name in present:
        return present[target.name]
    key = same_name(target.name)
    for name, path in present.items():
        if same_name(name) == key and target.exists() and path.samefile(target):
            return path
    return None


def _stage(target: Path, text: str) -> Path:
    staged = target.with_name(f"{TEMP_PREFIX}{uuid.uuid4().hex}{TEMP_SUFFIX}")
    with open(staged, "wb") as file:
        file.write(text.encode("utf-8"))
    return staged


def _publish(target: Path, text: str, seen: str | None) -> None:
    """Put `text` at `target`; `seen` is the checksum the file had when it was decided that
    it may go (None: there was none). A file that changed since is set aside first."""
    staged = _stage(target, text)
    try:
        if target.exists() and (seen is None or checksum(target.read_bytes()) != seen):
            set_aside(target)
        os.replace(staged, target)
    finally:
        staged.unlink(missing_ok=True)


def set_aside(path: Path, now: Callable[[], datetime] = datetime.now) -> Path:
    """Give a person's file a name no Quiltor ever writes or deletes: "Von Hand …"."""
    stamp = now().strftime("%Y-%m-%d %H%M%S")
    return _move_to_free_name(path, lambda attempt: hand_name(stamp, path.name, attempt))


def _make_portable(path: Path) -> None:
    """Give a set-aside file whose name a version refuses the accepted form of that name."""

    def name_for(attempt: int) -> str:
        suffix = (f" ({attempt})" if attempt > 1 else "") + ".md"
        room = MAX_FILENAME_BYTES - len(suffix.encode("utf-8"))
        return portable_name(path.name.removesuffix(".md"), room).rstrip(" .") + suffix

    accepted = path.with_name(name_for(1))
    if accepted.exists() and accepted.samefile(path):
        # A file system that takes both Unicode forms for one name: there is nothing to move
        # aside, and where it stores the decomposed form the name stays as it is.
        os.rename(path, accepted)
        return
    _move_to_free_name(path, name_for)


def _move_to_free_name(path: Path, name_for: Callable[[int], str]) -> Path:
    """Move `path` to the first of `name_for(1)`, `name_for(2)`, … that no file holds."""
    from quiltor.infrastructure.persistence.world_request import publish_exclusively

    for attempt in range(1, 1000):
        candidate = path.with_name(name_for(attempt))
        if publish_exclusively(path, candidate):
            # One of two names goes only where both are known to be the same file. Without hard
            # links the publishing was a rename, and the candidate is the only copy of the
            # person's text (T-522). What cannot be told is raised with both names left.
            try:
                doubled = path.samefile(candidate)
            except FileNotFoundError:
                return candidate
            if doubled:
                try:
                    path.unlink(missing_ok=True)
                except OSError:
                    # Held by another program: one name for it, not a new copy at every save.
                    candidate.unlink(missing_ok=True)
                    raise
            return candidate
    raise FileExistsError(f"No free name to set {path.name} aside.")


def hand_name(stamp: str, name: str, attempt: int = 1) -> str:
    """`Von Hand 2026-12-01 120304 - 01 - Anfang.md`, ` (2)` on a second one in the same second.

    It never starts with digits, so no Quiltor, also no older one, takes it for a mirror
    (`MIRROR_RE`). It is cut to what the backup manifest accepts, on a character boundary.
    """
    suffix = (f" ({attempt})" if attempt > 1 else "") + ".md"
    stem = f"{HAND_PREFIX} {stamp} - {name.removesuffix('.md')}"
    # A version takes along every `*.md` of the mirror folders, this one too.
    stem = portable_name(stem, MAX_FILENAME_BYTES - len(suffix.encode("utf-8")))
    return stem.rstrip(" .") + suffix
