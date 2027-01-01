"""Is a folder holding the llama.cpp runtime complete, and which folder is in use (T-527)?

Quiltor installs into ``runtime/llamacpp/``, published in one rename together with a note that
lists every file and its size. Older versions copied straight into ``runtime/`` and left no note;
there the binaries themselves are asked which libraries they load.

Both checks name only what is certainly missing. A file that cannot be read right now, a format
this module does not know, or a library that may come from elsewhere counts as present: calling a
working assistant broken is worse than letting a broken one fail at its start.
"""

from __future__ import annotations

import functools
import json
import mmap
import os
import re
import struct
from pathlib import Path

_Image = bytes | mmap.mmap

FOLDER = "llamacpp"
NOTE = "quiltor-installed.json"

# The libraries a llama.cpp release carries itself; everything else belongs to the system.
_SHIPPED = re.compile(
    r"(?:(?:ggml|llama|mtmd)[A-Za-z0-9_.-]*\.dll|libomp\d+[A-Za-z0-9_.-]*\.dll"
    r"|lib(?:ggml|llama|mtmd)[A-Za-z0-9_.-]*(?:\.dylib|\.so(?:\.[0-9]+)*))",
    re.IGNORECASE,
)
_GGML_BASE = re.compile(r"(?:lib)?ggml-base\b", re.IGNORECASE)
_GGML_CPU = re.compile(r"(?:lib)?ggml-cpu", re.IGNORECASE)


def write_note(folder: Path, sizes: dict[str, int], release: str = "") -> None:
    note: dict[str, object] = {"files": sizes}
    if release:
        note["release"] = release
    (folder / NOTE).write_text(json.dumps(note, indent=2), encoding="utf-8")


def installed_release(folder: Path) -> str | None:
    """The llama.cpp release the note names; None without a note or without a release in it."""
    try:
        return str(json.loads((folder / NOTE).read_text(encoding="utf-8"))["release"])
    except (OSError, ValueError, TypeError, KeyError):
        return None


def installed_binary(runtime: Path, binary_name: str) -> Path | None:
    """The downloaded server to run: the published folder first, then an older flat install."""
    for folder in (runtime / FOLDER, runtime):
        if not absent(folder / binary_name) and not missing_files(folder, binary_name):
            return folder / binary_name
    return None


def missing_files(folder: Path, binary_name: str) -> list[str]:
    """Names of files this install certainly lacks (or holds in the wrong size)."""
    sizes = _read_note(folder)
    if sizes is None or binary_name not in sizes:
        return missing_libraries(folder, binary_name)
    return [name for name, size in sizes.items() if absent(folder / name, size)]


def missing_libraries(folder: Path, binary_name: str) -> list[str]:
    """Shipped libraries the server loads, directly or through another one, that are nowhere."""
    if absent(folder / binary_name):
        return [binary_name]
    if os.path.islink(folder / binary_name):
        return []  # a link to the user's own build, whose libraries lie beside its target
    missing: list[str] = []
    seen: set[str] = set()
    pending = [binary_name]
    while pending:
        name = pending.pop()
        if name.casefold() in seen:
            continue
        seen.add(name.casefold())
        if not absent(folder / name):
            pending.extend(item for item in _imports(folder / name) if _SHIPPED.fullmatch(item))
        elif all(absent(place / name) for place in _system_folders()):
            missing.append(name)
    # The CPU backends are opened while the server runs, so no import names them. One of the
    # variants is enough; without ggml-base (older builds) the CPU code is part of ggml itself.
    # A ggml-base from the system loads its backends from there, so only a local one counts.
    local_base = any(_GGML_BASE.match(name) and not absent(folder / name) for name in seen)
    if local_base and not _has_cpu_backend(folder, seen):
        missing.append("ggml-cpu")
    return sorted(missing)


def _has_cpu_backend(folder: Path, seen: set[str]) -> bool:
    if any(_GGML_CPU.match(name) for name in seen):
        return True
    try:
        return any(_GGML_CPU.match(name) for name in os.listdir(folder))
    except OSError:
        return True


def foreign_changes(folder: Path) -> bool:
    """True unless the folder holds nothing but files of Quiltor's note, in the noted sizes.

    A folder Quiltor may replace without asking; anything else in it is the user's.
    """
    sizes = _read_note(folder)
    if sizes is None:
        return True
    try:
        names = [name for name in os.listdir(folder) if name != NOTE]
    except OSError:
        return True
    return any(name not in sizes or absent(folder / name, sizes[name]) for name in names)


def absent(path: Path, size: int | None = None) -> bool:
    try:
        actual = path.stat().st_size
    except (FileNotFoundError, NotADirectoryError):
        return True
    except OSError:
        return False
    return size is not None and actual != size


def _read_note(folder: Path) -> dict[str, int] | None:
    try:
        files = json.loads((folder / NOTE).read_text(encoding="utf-8"))["files"]
        return {str(name): int(size) for name, size in files.items()}
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        return None


def _system_folders() -> list[Path]:
    """Where a loader also looks, so that a library found there is not called missing."""
    root = os.environ.get("SYSTEMROOT")
    places = [Path(root) / "System32", Path(root)] if root else []
    for variable in ("PATH", "LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH"):
        places.extend(Path(item) for item in os.environ.get(variable, "").split(os.pathsep) if item)
    places.extend(Path(item) for item in ("/usr/local/lib", "/usr/lib", "/usr/lib64", "/lib"))
    places.extend(Path("/usr/lib").glob("*-linux-gnu"))
    return places


def _imports(path: Path) -> tuple[str, ...]:
    try:
        info = path.stat()
        return _read_imports(path, info.st_size, info.st_mtime_ns)
    except OSError:
        return ()


@functools.lru_cache(maxsize=128)
def _read_imports(path: Path, _size: int, _changed: int) -> tuple[str, ...]:
    """Libraries the file cannot load without; empty when the format is not understood.

    The file is mapped, not read: only the pages of its headers are touched, so a library of
    several hundred megabytes costs no more memory than a small one. Whatever goes wrong while
    reading a damaged file means "not understood".
    """
    try:
        with (
            path.open("rb") as handle,
            mmap.mmap(handle.fileno(), 0, access=mmap.ACCESS_READ) as data,
        ):
            if data[:2] == b"MZ":
                return tuple(_pe_imports(data))
            if data[:6] == b"\x7fELF\x02\x01":
                return tuple(_elf_imports(data))
            if data[:4] == b"\xcf\xfa\xed\xfe":
                return tuple(_macho_imports(data))
    except Exception:  # noqa: BLE001, S110 - a damaged file must never stop the check
        pass
    return ()


def _text(data: _Image, offset: int) -> str:
    if offset < 0:
        raise ValueError("Offset lies before the file.")
    end = data.find(b"\0", offset)
    if end < 0:
        raise ValueError("Text runs past the end of the file.")
    return data[offset:end].decode("utf-8", "replace")


def _file_offset(address: int, areas: list[tuple[int, int, int]]) -> int:
    for start, size, offset in areas:
        if start <= address < start + size:
            return address - start + offset
    raise ValueError("Address lies outside the file.")


def _pe_imports(data: _Image) -> list[str]:
    """The import table of a Windows image; delay-loaded libraries are not in it."""
    header = struct.unpack_from("<I", data, 60)[0]
    sections, optional_size = (
        struct.unpack_from("<H", data, header + 6)[0],
        struct.unpack_from("<H", data, header + 20)[0],
    )
    optional = header + 24
    if struct.unpack_from("<H", data, optional)[0] != 0x20B:  # PE32+
        return []
    areas = []
    for index in range(sections):
        virtual_size, address, raw_size, raw = struct.unpack_from(
            "<IIII", data, optional + optional_size + 40 * index + 8
        )
        areas.append((address, max(virtual_size, raw_size), raw))
    table = struct.unpack_from("<I", data, optional + 112 + 8)[0]
    names: list[str] = []
    if table:
        entry = _file_offset(table, areas)
        while name := struct.unpack_from("<I", data, entry + 12)[0]:
            names.append(_text(data, _file_offset(name, areas)))
            entry += 20
    return names


def _elf_imports(data: _Image) -> list[str]:
    """DT_NEEDED of a 64-bit little-endian ELF file that looks for libraries beside itself."""
    headers = struct.unpack_from("<Q", data, 32)[0]
    entry_size, count = struct.unpack_from("<HH", data, 54)
    areas, dynamic = [], None
    for index in range(count):
        kind, _, offset, address, _, size = struct.unpack_from(
            "<IIQQQQ", data, headers + entry_size * index
        )
        if kind == 1:
            areas.append((address, size, offset))
        elif kind == 2:
            dynamic = offset
    if dynamic is None:
        return []
    tags: list[tuple[int, int]] = []
    while (tag := struct.unpack_from("<QQ", data, dynamic + 16 * len(tags)))[0]:
        tags.append((tag[0], tag[1]))
    strings = _file_offset(next((value for tag, value in tags if tag == 5), -1), areas)
    for tag, value in tags:
        if tag in (15, 29) and not _only_beside(_text(data, strings + value).split(":")):
            return []
    return [_text(data, strings + value) for tag, value in tags if tag == 1]


def _macho_imports(data: _Image) -> list[str]:
    """Libraries a 64-bit Mach-O file loads from beside itself; weak ones may be absent."""
    names, rpaths, command = [], [], 32
    for _ in range(struct.unpack_from("<I", data, 16)[0]):
        kind, size, text = struct.unpack_from("<III", data, command)
        if kind == 0xC:
            names.append(_text(data, command + text))
        elif kind == 0x8000001C:
            rpaths.append(_text(data, command + text))
        command += size
    if not _only_beside(rpaths):
        return []
    return [name.rsplit("/", 1)[-1] for name in names if name.startswith("@")]


def _only_beside(search: list[str]) -> bool:
    """False when the file also names other folders, so a library may come from there."""
    beside = {"", "$ORIGIN", "${ORIGIN}", "@loader_path", "@executable_path"}
    return all(item.rstrip("/.") in beside for item in search)


__all__ = [
    "FOLDER",
    "NOTE",
    "absent",
    "foreign_changes",
    "installed_binary",
    "installed_release",
    "missing_files",
    "missing_libraries",
    "write_note",
]
