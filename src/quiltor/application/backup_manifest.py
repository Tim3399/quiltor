"""Versioned, fail-closed contract for untrusted backup manifests and blobs."""

from __future__ import annotations

import hashlib
import json
import re
import unicodedata
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Literal, TypedDict, TypeGuard

from quiltor.domain.json_values import JsonObject, as_object

CURRENT_FORMAT_VERSION = 2
SUPPORTED_FORMAT_VERSIONS = frozenset({1, CURRENT_FORMAT_VERSION})
ENCRYPTION_NONE = "none"

DATABASE_NAME = "world.sqlite3"
TEXT_DIRECTORIES = frozenset({"manuscripts", "profiles"})
DIGEST_RE = re.compile(r"^[0-9a-f]{64}$")
WORLD_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
CREATED_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})?$")
ENCODED_PATH_TOKEN_RE = re.compile(r"%(?:2e|2f|5c)", re.IGNORECASE)
# The whole run before "2e", "2f" or "5c": "%%2e" is a token again once one "%" is gone. The
# look behind starts a match at a run's first "%" only, which keeps the search linear.
_PERCENT_BEFORE_TOKEN_RE = re.compile(r"(?<!%)%+(?=2e|2f|5c)", re.IGNORECASE)

MANIFEST_FIELDS = frozenset(
    {"format", "encryption", "created", "world", "title", "message", "parent", "files", "id"}
)
_TEXT_FIELDS = MANIFEST_FIELDS - {"format", "encryption", "files"}
FILE_RECORD_FIELDS = frozenset({"sha256", "size"})

MAX_MANIFEST_BYTES = 2 * 1024 * 1024
MAX_FILES = 20_001
MAX_DATABASE_BYTES = 512 * 1024 * 1024
MAX_BLOB_BYTES = MAX_DATABASE_BYTES
MAX_TEXT_FILE_BYTES = 8 * 1024 * 1024
MAX_TOTAL_BYTES = 1024 * 1024 * 1024
MAX_FILENAME_BYTES = 240
MAX_TITLE_LENGTH = 500
MAX_MESSAGE_LENGTH = 4_000

_WINDOWS_RESERVED = frozenset(
    {
        "con",
        "prn",
        "aux",
        "nul",
        *(f"com{number}" for number in range(1, 10)),
        *(f"lpt{number}" for number in range(1, 10)),
    }
)
_CONFUSABLE_SEPARATORS = frozenset({"\u2044", "\u2215", "\u29f8", "\ufe68", "\uff0f", "\uff3c"})
_UNPORTABLE_CHARACTERS = _CONFUSABLE_SEPARATORS | frozenset('<>:"/\\|?*')


# Who named a snapshot (contracts/persistence/history-labels). The store keeps it
# beside the history; the client words every kind but "manual" itself.
SaidKind = Literal[
    "manual",
    "automatic",
    "changes",
    "before-restore",
    "cloud-sync",
    "before-cloud-sync",
    "cloud-sync-conflict",
]
# A writing backup Quiltor made on its own as the author worked (T-233): the only kind that may
# be thinned out. "automatic" to every reader of a list.
SnapshotKind = Literal[SaidKind, "periodic"]


class BackupContractError(ValueError):
    """Safe public error for a malformed manifest or corrupt content blob."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


class ManifestFileDescriptor(TypedDict):
    """One file of a V2 manifest, as it is written into the manifest."""

    sha256: str
    size: int


class SnapshotManifest(TypedDict):
    """A manifest `validate_manifest` accepted (contracts/backup)."""

    format: Literal[1, 2]
    encryption: Literal["none"]
    created: str
    world: str
    title: str
    message: str
    parent: str
    # V1 names the digest alone.
    files: dict[str, str] | dict[str, ManifestFileDescriptor]
    id: str


class SyncHead(TypedDict):
    """The version a backup server holds as the current one (contracts/backup/sync-head)."""

    generation: int
    snapshotId: str | None


@dataclass(frozen=True, slots=True)
class ManifestFile:
    logical_path: str
    digest: str
    size: int | None

    @property
    def maximum_size(self) -> int:
        return MAX_DATABASE_BYTES if self.logical_path == DATABASE_NAME else MAX_TEXT_FILE_BYTES


@dataclass(frozen=True, slots=True)
class ValidatedBackupManifest:
    document: SnapshotManifest
    files: tuple[ManifestFile, ...]

    @property
    def identifier(self) -> str:
        return self.document["id"]

    @property
    def world(self) -> str:
        return self.document["world"]


def _invalid() -> BackupContractError:
    return BackupContractError("invalid_backup_manifest", "Backup snapshot failed validation.")


def _unsupported() -> BackupContractError:
    return BackupContractError(
        "unsupported_backup_format", "Backup snapshot format is not supported."
    )


def _integrity() -> BackupContractError:
    return BackupContractError(
        "backup_content_integrity", "Backup content failed integrity verification."
    )


def _strict_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise _invalid()
        result[key] = value
    return result


def strict_json_loads(payload: object, *, maximum_bytes: int) -> Any:
    """Parse JSON without accepting duplicate object keys or oversized input."""

    if isinstance(payload, bytes):
        if len(payload) > maximum_bytes:
            raise _invalid()
        try:
            text = payload.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise _invalid() from exc
    elif isinstance(payload, str):
        if len(payload.encode("utf-8")) > maximum_bytes:
            raise _invalid()
        text = payload
    else:
        raise _invalid()
    try:
        return json.loads(text, object_pairs_hook=_strict_object)
    except BackupContractError:
        raise
    except (TypeError, ValueError, RecursionError) as exc:
        raise _invalid() from exc


def canonical_manifest_bytes(
    document_without_id: Mapping[str, object], format_version: int
) -> bytes:
    """Canonical bytes used to derive a snapshot identifier.

    V1 preserves the historical Python serialization used by released builds.
    V2 fixes the public contract to compact UTF-8 JSON.
    """

    if format_version == 1:
        encoded = json.dumps(document_without_id, sort_keys=True)
    elif format_version == CURRENT_FORMAT_VERSION:
        encoded = json.dumps(
            document_without_id,
            ensure_ascii=False,
            sort_keys=True,
            separators=(",", ":"),
        )
    else:
        raise _unsupported()
    return encoded.encode("utf-8")


def manifest_identifier(document_without_id: Mapping[str, object], format_version: int) -> str:
    return hashlib.sha256(canonical_manifest_bytes(document_without_id, format_version)).hexdigest()


def _is_manifest(value: JsonObject) -> TypeGuard[SnapshotManifest]:
    """Whether every field holds the type `SnapshotManifest` names. What the texts, paths and
    digests may say is up to `validate_manifest`."""

    files = as_object(value.get("files"))
    return (
        frozenset(value) == MANIFEST_FIELDS
        and type(value["format"]) is int
        and value["format"] in SUPPORTED_FORMAT_VERSIONS
        and value["encryption"] == ENCRYPTION_NONE
        and all(type(value[name]) is str for name in _TEXT_FIELDS)
        and files is not None
        and (_all_digests(files) if value["format"] == 1 else _all_descriptors(files))
    )


def _all_digests(files: JsonObject) -> bool:
    return all(type(value) is str for value in files.values())


def _all_descriptors(files: JsonObject) -> bool:
    records = [as_object(value) for value in files.values()]
    return all(
        record is not None
        and frozenset(record) == FILE_RECORD_FIELDS
        and type(record["sha256"]) is str
        and type(record["size"]) is int
        for record in records
    )


def _exact_object(value: object) -> JsonObject | None:
    """The value as an object if it is exactly a dict, as `json.loads` produces it."""

    entries = as_object(value)
    return entries if entries is not None and type(value) is dict else None


def _validate_world_id(value: object) -> str:
    if type(value) is not str or not WORLD_ID_RE.fullmatch(value) or value in {".", ".."}:
        raise _invalid()
    return value


def _validate_created(value: object) -> str:
    if type(value) is not str or not CREATED_RE.fullmatch(value):
        raise _invalid()
    try:
        datetime.fromisoformat(value.removesuffix("Z") + ("+00:00" if value.endswith("Z") else ""))
    except ValueError as exc:
        raise _invalid() from exc
    return value


def _validate_text(value: object, maximum: int) -> str:
    if type(value) is not str or len(value) > maximum or "\x00" in value:
        raise _invalid()
    return value


def _validate_logical_path(path: object) -> str:
    if type(path) is not str or not path or path != unicodedata.normalize("NFC", path):
        raise _invalid()
    if path == DATABASE_NAME:
        return path
    if path.count("/") != 1 or "\\" in path or ENCODED_PATH_TOKEN_RE.search(path):
        raise _invalid()
    directory, filename = path.split("/", 1)
    if directory not in TEXT_DIRECTORIES or not filename or filename in {".", ".."}:
        raise _invalid()
    if (
        filename != filename.strip()
        or filename.endswith(".")
        or not filename.casefold().endswith(".md")
        or len(filename.encode("utf-8")) > MAX_FILENAME_BYTES
        or any(ord(character) < 32 for character in filename)
        or any(character in _UNPORTABLE_CHARACTERS for character in filename)
    ):
        raise _invalid()
    if filename.split(".", 1)[0].casefold() in _WINDOWS_RESERVED:
        raise _invalid()
    return path


def portable_name(name: str, max_bytes: int | None = None) -> str:
    """`name` without what `_validate_logical_path` refuses in a part of a file name, at most
    `max_bytes` long. Whoever makes a file that a version takes along names it with this."""
    name = "".join(
        character
        for character in name
        if ord(character) >= 32 and character not in _UNPORTABLE_CHARACTERS
    )
    # After the removals: one between a letter and a combining mark kept the two apart.
    name = unicodedata.normalize("NFC", name)
    name = _PERCENT_BEFORE_TOKEN_RE.sub("", name)
    if max_bytes is not None:
        name = name.encode("utf-8")[:max_bytes].decode("utf-8", "ignore")
    return name


def _descriptor(path: str, value: object, format_version: int) -> ManifestFile:
    if format_version == 1:
        if type(value) is not str or not DIGEST_RE.fullmatch(value):
            raise _invalid()
        return ManifestFile(path, value, None)
    fields = _exact_object(value)
    if fields is None or frozenset(fields) != FILE_RECORD_FIELDS:
        raise _invalid()
    digest = fields.get("sha256")
    size = fields.get("size")
    if type(digest) is not str or not DIGEST_RE.fullmatch(digest) or type(size) is not int:
        raise _invalid()
    record = ManifestFile(path, digest, size)
    if size < (1 if path == DATABASE_NAME else 0) or size > record.maximum_size:
        raise _invalid()
    return record


def validate_manifest(
    document: object,
    *,
    expected_world: str | None = None,
    expected_id: str | None = None,
) -> ValidatedBackupManifest:
    """Validate exact schema, identity, portable paths and declared sizes."""

    manifest = _exact_object(document)
    if manifest is None or frozenset(manifest) != MANIFEST_FIELDS:
        raise _invalid()
    format_version = manifest.get("format")
    if type(format_version) is not int or format_version not in SUPPORTED_FORMAT_VERSIONS:
        raise _unsupported()
    if manifest.get("encryption") != ENCRYPTION_NONE:
        raise _unsupported()
    world = _validate_world_id(manifest.get("world"))
    if expected_world is not None and world != _validate_world_id(expected_world):
        raise BackupContractError(
            "backup_world_mismatch", "Backup snapshot belongs to a different world."
        )
    _validate_created(manifest.get("created"))
    _validate_text(manifest.get("title"), MAX_TITLE_LENGTH)
    _validate_text(manifest.get("message"), MAX_MESSAGE_LENGTH)
    parent = manifest.get("parent")
    if type(parent) is not str or (parent and not DIGEST_RE.fullmatch(parent)):
        raise _invalid()
    identifier = manifest.get("id")
    if type(identifier) is not str or not DIGEST_RE.fullmatch(identifier):
        raise _invalid()
    if expected_id is not None and identifier != expected_id:
        raise BackupContractError(
            "backup_id_mismatch", "Backup snapshot identifier does not match its request."
        )

    raw_files = _exact_object(manifest.get("files"))
    if raw_files is None or not raw_files or len(raw_files) > MAX_FILES:
        raise _invalid()
    records: list[ManifestFile] = []
    collision_keys: set[str] = set()
    declared_total = 0
    digest_sizes: dict[str, int] = {}
    for raw_path, value in raw_files.items():
        path = _validate_logical_path(raw_path)
        collision_key = unicodedata.normalize("NFC", path).casefold()
        if collision_key in collision_keys:
            raise BackupContractError(
                "backup_path_collision", "Backup snapshot contains colliding file names."
            )
        collision_keys.add(collision_key)
        record = _descriptor(path, value, format_version)
        if record.size is not None:
            declared_total += record.size
            previous_size = digest_sizes.setdefault(record.digest, record.size)
            if previous_size != record.size:
                raise _invalid()
        records.append(record)
    if DATABASE_NAME not in raw_files or declared_total > MAX_TOTAL_BYTES:
        raise _invalid()

    body = {key: value for key, value in manifest.items() if key != "id"}
    if manifest_identifier(body, format_version) != identifier:
        raise BackupContractError(
            "backup_id_mismatch", "Backup snapshot identifier failed verification."
        )
    if not _is_manifest(manifest):
        # Refused above already; this says it to the type checker.
        raise _invalid()
    return ValidatedBackupManifest(document=manifest.copy(), files=tuple(records))


def verify_blob(record: ManifestFile, payload: object) -> bytes:
    if type(payload) is not bytes or len(payload) > record.maximum_size:
        raise _integrity()
    if record.size is not None and len(payload) != record.size:
        raise _integrity()
    if hashlib.sha256(payload).hexdigest() != record.digest:
        raise _integrity()
    return payload


def version_file_paths(directory: str, filenames: Iterable[str]) -> tuple[dict[str, str], int]:
    """The paths a version keeps the files of one text folder under, each with its name on the
    disk, and how many it has to leave out (N3-F3).

    Whoever makes a file there chooses its name: Finder stores "für" decomposed, which a version
    refuses. Such a file goes under its composed name; one whose name is refused even then is
    left out, so that one file never keeps the whole world from being kept. Of two names that
    only differ in composition or case, the already composed one keeps the name.
    """

    kept: dict[str, str] = {}
    taken: set[str] = set()
    left_out = 0
    composed_first = sorted(
        filenames, key=lambda name: (unicodedata.normalize("NFC", name) != name, name)
    )
    for filename in composed_first:
        composed = unicodedata.normalize("NFC", filename)
        stem, suffix = composed[:-3], composed[-3:]
        candidate, attempt = composed, 1
        while True:
            try:
                path = _validate_logical_path(f"{directory}/{candidate}")
            except (BackupContractError, UnicodeError):
                left_out += 1
                break
            if path.casefold() not in taken:
                taken.add(path.casefold())
                kept[path] = filename
                break
            attempt += 1
            candidate = f"{stem} ({attempt}){suffix}"
    return kept, left_out


def build_manifest_files(
    files: Iterable[tuple[str, bytes]],
) -> dict[str, ManifestFileDescriptor]:
    """Create V2 file descriptors after applying the same path/size rules as readers."""

    descriptors: dict[str, ManifestFileDescriptor] = {}
    total = 0
    for path, payload in files:
        canonical = _validate_logical_path(path)
        if canonical in descriptors or type(payload) is not bytes:
            raise _invalid()
        maximum = MAX_DATABASE_BYTES if canonical == DATABASE_NAME else MAX_TEXT_FILE_BYTES
        if len(payload) > maximum or (canonical == DATABASE_NAME and not payload):
            raise _invalid()
        total += len(payload)
        if total > MAX_TOTAL_BYTES:
            raise _invalid()
        descriptors[canonical] = {
            "sha256": hashlib.sha256(payload).hexdigest(),
            "size": len(payload),
        }
    if DATABASE_NAME not in descriptors or len(descriptors) > MAX_FILES:
        raise _invalid()
    return descriptors


__all__ = [
    "CURRENT_FORMAT_VERSION",
    "DATABASE_NAME",
    "DIGEST_RE",
    "ENCRYPTION_NONE",
    "MAX_BLOB_BYTES",
    "MAX_MANIFEST_BYTES",
    "MAX_TOTAL_BYTES",
    "BackupContractError",
    "ManifestFile",
    "SaidKind",
    "SnapshotKind",
    "SnapshotManifest",
    "SyncHead",
    "ValidatedBackupManifest",
    "build_manifest_files",
    "manifest_identifier",
    "portable_name",
    "strict_json_loads",
    "validate_manifest",
    "verify_blob",
    "version_file_paths",
]
