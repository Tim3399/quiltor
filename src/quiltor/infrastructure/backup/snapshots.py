"""Version history for one world.

On-disk layout, under data/history/{world_id}/:

    index.jsonl        one JSON object per snapshot, oldest first
    labels.jsonl       who named each snapshot (history-labels/v1.md)
    pruned.jsonl       the parent of each version that was thinned out
    blobs/ab/cdef...   file contents, zlib-compressed, named by their SHA-256

Content addressing is what makes snapshotting the *whole* world on every commit
affordable: an untouched chapter is the same blob in all of them and is stored
once. A snapshot is added by appending its line, so a crash mid-write costs that
entry only; thinning out writes the index anew and renames it into place.

A snapshot's id is the SHA-256 of its manifest, which makes it both a name and a
checksum: two snapshots with the same id hold the same world. The History dialog
shows a short prefix and keeps the full id for lookups.

Every entry carries "format" and "encryption". Encryption is "none" today, and
adding it is a format bump handled at read time.
"""

from __future__ import annotations

import contextlib
import errno
import hashlib
import json
import os
import re
import sqlite3
import stat
import threading
import time
import zlib
from collections import Counter, OrderedDict
from collections.abc import Callable, Collection, Iterator, Mapping
from contextlib import AbstractContextManager, closing
from datetime import UTC, datetime
from pathlib import Path, PurePath, PureWindowsPath
from typing import Literal, TypedDict, cast, get_args

from quiltor.application.backup_manifest import (
    CURRENT_FORMAT_VERSION,
    DATABASE_NAME,
    DIGEST_RE,
    ENCRYPTION_NONE,
    MAX_BLOB_BYTES,
    MAX_MANIFEST_BYTES,
    MAX_TEXT_FILE_BYTES,
    MAX_TOTAL_BYTES,
    BackupContractError,
    ManifestFile,
    SaidKind,
    SnapshotKind,
    SnapshotManifest,
    build_manifest_files,
    manifest_identifier,
    strict_json_loads,
    validate_manifest,
    verify_blob,
    version_file_paths,
)
from quiltor.application.backups import (
    BackupAuthorization,
    BackupAuthorizationUnavailable,
    BackupEndpointNotConfigured,
    BackupGatewayError,
    BackupSnapshotNotFound,
    RemoteBackupGateway,
)
from quiltor.application.backups import WorldBackupContext as BackupContext
from quiltor.application.backups.errors import (
    BackupServerAnswer,
    BackupServerFailed,
    BackupServerRefusedSignIn,
)
from quiltor.application.backups.periodic_bytes import PERIODIC_BYTES_NAME, periodic_bytes
from quiltor.application.backups.types import (
    BackupResult,
    BackupStatus,
    CopyCheck,
    RestoreAnswer,
    VersionOrigin,
)
from quiltor.application.errors import ApplicationGatewayError, WorldDamaged
from quiltor.application.history import HistoryComparisonUnavailable, HistoryRevisionNotFound
from quiltor.application.history.types import (
    ChangedTitles,
    ChapterChange,
    ChapterComparison,
    ChapterComparisonInputs,
    ChapterRecord,
    ChapterText,
    ChapterTextInputs,
    ChapterTimeline,
    ChapterTimelineEntry,
    ChapterTimelineInputs,
    DiffFile,
    DiffInputs,
    HistoryContext,
    HistoryDiff,
    HistoryEntry,
    TextMark,
    VersionLine,
)
from quiltor.application.observability import StructuredLogger
from quiltor.application.place_maps import KeptCopyUnreadable
from quiltor.application.server_time import wire_time
from quiltor.application.synchronization.errors import SyncGatewayFailure
from quiltor.domain.canonical_json import canonical_digest
from quiltor.domain.text_offsets import utf16_offsets_to_indices
from quiltor.infrastructure.backup.comparison import (
    LineComparison,
    TooMuchWork,
    WordComparison,
)
from quiltor.infrastructure.persistence import map_image_keepers
from quiltor.infrastructure.persistence.installing import install_world
from quiltor.infrastructure.persistence.mirror import is_remembered
from quiltor.infrastructure.persistence.mirror_adoption import bring_over_refused
from quiltor.infrastructure.persistence.sqlite.map_image_references import ids_in_copy
from quiltor.infrastructure.platform import system
from quiltor.infrastructure.platform.ports import HeldDirectory
from quiltor.infrastructure.platform.restore_staging import COPY_PREFIX, restore_staging

FORMAT_VERSION = CURRENT_FORMAT_VERSION
TEXT_DIRS = ("manuscripts", "profiles")

# Manuscript/profile mirrors are always written as "{index:02d} - {title}.md"
# (see src/quiltor/infrastructure/persistence/mirror.py's MIRROR_RE) -- this recovers the human title from that.
_MIRROR_TITLE_RE = re.compile(r"^\d{2,} - (.+)\.md$")
# Who named a snapshot, so the client can word it in the reader's language. The
# message itself stays as written (English for generated names), because older
# builds show it as is and the fallback below reads it.
SNAPSHOT_KINDS: frozenset[str] = frozenset(get_args(SnapshotKind))

# The kind of each snapshot lives beside index.jsonl, not in the manifest: the
# manifest is hashed into the snapshot id and fail-closed for every older build.
LABELS_NAME = "labels.jsonl"
BLOB_STAGING_PREFIX = ".quiltor-blob-"
_MAX_LABEL_LINE_BYTES = 1024
# How many versions the list of versions shows (T-233 R3).
_LISTED_VERSIONS = 40
_LISTED_PERIODIC = 200
# A prune leaves a blob younger than this, whoever wrote it (D-867).
_YOUNG_BLOB_SECONDS = 3600
# Which versions were thinned out, and the parent each one had: {"id", "parent"} per line.
PRUNED_NAME = "pruned.jsonl"
HISTORY_STAGING_PREFIX = ".quiltor-history-"
_BLOB_REST = re.compile(r"[0-9a-f]{62}")

# The name a restore gives the state it is about to replace (D-57 F3). Persisted
# as written, like every generated name; its label says "before-restore".
BEFORE_RESTORE_MESSAGE = "Before restore"

# The names the server writes itself. Read only for snapshots without a label:
# those written before 3.25, restored from an endpoint that holds no "manual" label
# for them (D-814), or whose label append was interrupted.
_GENERATED_MESSAGES: tuple[tuple[re.Pattern[str], SnapshotKind], ...] = (
    (re.compile(r"Writing backup \d{4}-\d{2}-\d{2} \d{2}:\d{2}"), "automatic"),
    (re.compile(r'(?:Chapter|Profile) ".*" edited', re.DOTALL), "changes"),
    (re.compile(r"\d+ chapters?(?:, \d+ profiles?)? edited|\d+ profiles? edited"), "changes"),
    (re.compile(re.escape(BEFORE_RESTORE_MESSAGE)), "before-restore"),
    (re.compile(r"Cloud sync"), "cloud-sync"),
    (re.compile(r"Before cloud sync"), "before-cloud-sync"),
    (re.compile(r"Cloud sync conflict \(local\)"), "cloud-sync-conflict"),
)


def _automatic_message(moment: datetime) -> str:
    return f"Writing backup {moment:%Y-%m-%d %H:%M}"


def message_kind(message: str) -> SnapshotKind:
    """The kind the history reports for a snapshot without a label, read from its
    stored name: every name the server ever generated, anything else is manual."""
    for pattern, kind in _GENERATED_MESSAGES:
        if pattern.fullmatch(message):
            return kind
    return "manual"


def _version_line(entry: SnapshotManifest, labels: Mapping[str, SnapshotKind]) -> VersionLine:
    message = entry.get("message", "")
    return {
        "hash": entry["id"],
        "shortHash": entry["id"][:8],
        "date": wire_time(entry["created"]),
        "subject": message,
        "kind": _said_kind(labels.get(entry["id"]) or message_kind(message)),
    }


def _said_kind(kind: SnapshotKind) -> SaidKind:
    """The kind a reader is told: that a version may be thinned out is this machine's matter."""
    return "automatic" if kind == "periodic" else kind


def _surviving(
    version: str, by_id: Mapping[str, SnapshotManifest], pruned: Mapping[str, str]
) -> SnapshotManifest | None:
    """`version`, or where it was thinned out the nearest one before it that is still there."""
    seen: set[str] = set()
    while version not in by_id and version in pruned and version not in seen:
        seen.add(version)
        version = pruned[version]
    return by_id.get(version)


def _read_with(entry: SnapshotManifest, inputs: ChapterTimelineInputs) -> list[str]:
    parent = _surviving(entry.get("parent", ""), inputs.by_id, inputs.pruned)
    return [parent["id"]] if parent else []


def _labelled(line: bytes) -> str | None:
    """The version a line of the labels speaks of, None for a torn one."""
    try:
        parsed = json.loads(line)
    except ValueError:
        return None
    said = parsed.get("id") if isinstance(parsed, dict) else None
    return said if isinstance(said, str) else None


def _named_over(entry: SnapshotManifest) -> bool:
    """Whether a "manual" label of this version says more than its name does."""
    return message_kind(str(entry.get("message", ""))) != "manual"


# The endpoint's own "no" about one label (D-814). Every other failure leaves the label due.
_LABEL_REFUSALS = frozenset({"sync.label_unknown_version", "sync.label_refused"})

# Historical extension data is read from an untrusted snapshot database. Bound a
# single value to the maximum size of its already-validated database blob before
# asking SQLite to materialize it. A tighter limit would reject valid v1 extension
# fields, whose target IDs and future keys are intentionally unbounded.
_MAX_CHAPTER_EXTRA_BYTES = MAX_BLOB_BYTES
_MAX_TEXT_MARKS = 10_000
_MAX_TRANSFER_STATUS_BYTES = 16 * 1024
_MAX_TRANSFER_ENDPOINTS = 32
_TRANSFER_STATUS_FORMAT = 1


def _historical_text_marks(extra_json: str, body: str) -> list[TextMark] | None:
    try:
        extra = json.loads(extra_json)
    except (RecursionError, TypeError, ValueError):
        return None
    if not isinstance(extra, dict):
        return None
    marks = extra.get("marks", [])
    if not isinstance(marks, list) or len(marks) > _MAX_TEXT_MARKS:
        return None

    offsets: list[int] = []
    for mark in marks:
        if not isinstance(mark, dict) or not isinstance(mark.get("kind"), str):
            return None
        if mark["kind"] not in {"bold", "italic"}:
            return None
        start, end = mark.get("from"), mark.get("to")
        if type(start) is not int or type(end) is not int or start < 0 or end <= start:
            return None
        offsets.extend((start, end))
    if utf16_offsets_to_indices(body, offsets) is None:
        return None

    previous_end: dict[str, int] = {}
    for mark in sorted(marks, key=lambda item: item["from"]):
        if mark["from"] < previous_end.get(mark["kind"], -1):
            return None
        previous_end[mark["kind"]] = mark["to"]
    return marks


def _unsafe_destination() -> BackupContractError:
    return BackupContractError(
        "unsafe_backup_destination", "Backup destination failed safety checks."
    )


def _damaged_content() -> BackupContractError:
    return BackupContractError(
        "backup_content_integrity", "Backup content failed integrity verification."
    )


def _fetched_blob(record: ManifestFile, fetch: Callable[[str], bytes]) -> bytes:
    try:
        payload = fetch(record.digest)
    except (ApplicationGatewayError, OSError) as exc:
        raise BackupContractError(
            "backup_content_unavailable", "Backup content could not be retrieved."
        ) from exc
    return verify_blob(record, payload)


def _missing_chapter(*, available: bool) -> ChapterRecord:
    """The record of a chapter without a text: absent, or (not `available`) unreadable."""
    return {"available": available, "exists": False, "text": "", "marks": []}


def _is_link_or_reparse(path: Path) -> bool:
    try:
        metadata = path.lstat()
    except FileNotFoundError:
        return False
    attributes = getattr(metadata, "st_file_attributes", 0)
    reparse_flag = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)
    return stat.S_ISLNK(metadata.st_mode) or bool(attributes & reparse_flag)


def _assert_no_link_or_reparse(path: Path) -> None:
    """Reject links/junctions in every existing component of a mutation path."""

    for component in (path, *path.parents):
        if _is_link_or_reparse(component):
            raise _unsafe_destination()


@contextlib.contextmanager
def _held(folder: Path) -> Iterator[HeldDirectory]:
    """Make `folder` and hold it to write in; no link may stand in for it, before or after.

    A link put in place of a component between the checks gets nothing where the system holds
    folders by descriptor (T-642, T-651); on Windows all of it goes by path, see the adapter. The
    last check is for what was written: a link that came meanwhile hides it from every reader.
    """

    _assert_no_link_or_reparse(folder)
    try:
        with system.hold_directory_no_follow(folder) as held:
            _assert_no_link_or_reparse(folder)
            yield held
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR):
            raise _unsafe_destination() from exc
        raise
    _assert_no_link_or_reparse(folder)


def _make_root(ctx: HistoryContext) -> None:
    with _held(ctx.root):
        pass


_EXTENDED_DRIVE_RE = re.compile(r"\\\\\?\\([A-Za-z]:\\.*)", re.DOTALL)
_EXTENDED_UNC_RE = re.compile(
    r"\\\\\?\\UNC\\(?![?.]\\)([^\\/]+\\[^\\/]+(?:\\.*)?)", re.DOTALL | re.IGNORECASE
)


def _without_extended_prefix(path: PurePath) -> PurePath:
    r"""The same path without Windows' `\\?\`, for a drive or a network share only.

    Path.resolve leaves the prefix on when another process replaces the file while it looks
    (T-461). Other device paths keep it, and so does one with `..`, which the prefix makes a name.
    """

    text = str(path)
    if ".." in PureWindowsPath(text).parts:
        return path
    if drive := _EXTENDED_DRIVE_RE.fullmatch(text):
        return type(path)(drive[1])
    if share := _EXTENDED_UNC_RE.fullmatch(text):
        return type(path)(rf"\\{share[1]}")
    return path


def _assert_contained(directory: Path, candidate: Path) -> None:
    _assert_no_link_or_reparse(directory)
    _assert_no_link_or_reparse(candidate)
    try:
        _without_extended_prefix(candidate.resolve(strict=False)).relative_to(
            _without_extended_prefix(directory.resolve(strict=False))
        )
    except ValueError as exc:
        raise _unsafe_destination() from exc


def _manifest_digests(entry: Mapping[str, object], expected_world: str) -> dict[str, str]:
    validated = validate_manifest(entry, expected_world=expected_world)
    return {record.logical_path: record.digest for record in validated.files}


def _assert_safe_tree(directory: Path) -> None:
    _assert_no_link_or_reparse(directory)
    if not directory.exists():
        return
    if not directory.is_dir():
        raise _unsafe_destination()
    for entry in directory.rglob("*"):
        if _is_link_or_reparse(entry):
            raise _unsafe_destination()


def _validate_sqlite_database(path: Path) -> None:
    try:
        if not path.read_bytes()[:16] == b"SQLite format 3\x00":
            raise _damaged_content()
        uri = f"{path.resolve().as_uri()}?mode=ro&immutable=1"
        with closing(sqlite3.connect(uri, uri=True)) as connection:
            result = connection.execute("PRAGMA quick_check").fetchone()
        if result != ("ok",):
            raise _damaged_content()
    except BackupContractError:
        raise
    except (OSError, sqlite3.Error) as exc:
        raise _damaged_content() from exc


def _assert_no_links_at(database: Path) -> None:
    for suffix in ("", "-wal", "-shm", "-journal"):
        _assert_no_link_or_reparse(Path(f"{database}{suffix}"))


def _install_world(
    ctx: BackupContext,
    database: bytes,
    prepare: Callable[[Path], None] | None,
    guard: Callable[[Path], None] | None,
) -> None:
    """Stage the snapshot's database away from the world, prepare it there, put it in place.

    The database alone is the world; the Markdown mirrors are derived from it and written
    anew by the caller (T-436).
    """

    destinations = (ctx.database, ctx.manuscripts, ctx.profiles)
    for destination in destinations:
        _assert_no_link_or_reparse(destination)
        _assert_no_link_or_reparse(destination.parent)
    resolved_destinations = tuple(path.resolve(strict=False) for path in destinations)
    if len({str(path).casefold() for path in resolved_destinations}) != 3 or any(
        left in right.parents or right in left.parents
        for index, left in enumerate(resolved_destinations)
        for right in resolved_destinations[index + 1 :]
    ):
        raise _unsafe_destination()
    _assert_safe_tree(ctx.manuscripts)
    _assert_safe_tree(ctx.profiles)

    for destination in destinations:
        with _held(destination.parent):
            pass

    with restore_staging("quiltor-restore-") as directory:
        staged = Path(directory) / DATABASE_NAME
        staged.write_bytes(database)
        _validate_sqlite_database(staged)
        if prepare is not None:
            prepare(staged)
        # Opening the world replays its WAL, so the files beside it are checked before that,
        # and again once it is open.
        _assert_no_links_at(ctx.database)

        def guarded(database: Path) -> None:
            _assert_no_links_at(database)
            if guard is not None:
                guard(database)

        install_world(staged, ctx.database, guard=guarded)


def _changed_names(changes: list[str]) -> tuple[list[str], list[str]]:
    """Chapter and profile titles behind change entries ("M  manuscripts/01 - X.md")."""
    chapters: list[str] = []
    profiles: list[str] = []
    for line in changes:
        directory, _, name = line[3:].strip().partition("/")
        match = _MIRROR_TITLE_RE.match(name)
        if not match:
            continue
        if directory == "manuscripts":
            chapters.append(match.group(1))
        elif directory == "profiles":
            profiles.append(match.group(1))
    return chapters, profiles


def _manifest_changes(current: dict[str, str], previous: dict[str, str]) -> list[str]:
    """The change entries between two manifests: a two-character status code plus the path,
    the shape the History dialog and _describe_changes() read ("M  manuscripts/01 - Storm.md")."""
    changes = [
        f"{'A' if path not in previous else 'M'}  {path}"
        for path, digest in sorted(current.items())
        if previous.get(path) != digest
    ]
    changes.extend(f"D  {path}" for path in sorted(previous) if path not in current)
    return changes


def _describe_changes(changes: list[str]) -> str | None:
    """Turn change entries into an author-facing summary, e.g. 'Chapter "The Storm"
    edited' or '2 chapters, 1 profile edited'. Returns None when nothing under
    manuscripts/ or profiles/ changed (e.g. only the database)."""
    chapters, profiles = _changed_names(changes)
    if not chapters and not profiles:
        return None
    if len(chapters) == 1 and not profiles:
        return f'Chapter "{chapters[0]}" edited'
    if len(profiles) == 1 and not chapters:
        return f'Profile "{profiles[0]}" edited'
    parts = []
    if chapters:
        parts.append(f"{len(chapters)} chapter{'s' if len(chapters) != 1 else ''}")
    if profiles:
        parts.append(f"{len(profiles)} profile{'s' if len(profiles) != 1 else ''}")
    return ", ".join(parts) + " edited"


_Compare = WordComparison | LineComparison
_CHAPTER_STATE_CACHE_SIZE = 4096


class _ChapterState(TypedDict):
    available: bool
    exists: bool
    digest: str


def _chapter_digest(text: str, marks: list[TextMark]) -> str:
    """One chapter's text and marks, canonically: equal digests mean the same words
    with the same bold and italic ranges."""
    ordered = sorted(marks, key=lambda mark: json.dumps(mark, sort_keys=True))
    return canonical_digest({"text": text, "marks": ordered})


class SnapshotStore:
    """Version history for world backup directories.

    Stateless by design: every method takes an explicit BackupContext instead of
    mutating shared instance state, so requests for different worlds never
    cross-talk even when handled concurrently.
    """

    def __init__(
        self,
        history_dir: Path | Callable[[], Path],
        remote_gateway: RemoteBackupGateway | None = None,
        *,
        now: Callable[[], datetime] = datetime.now,
        structured_logger: StructuredLogger | None = None,
        # "damaged" keeps a copy of the world from becoming a version (T-439).
        check_copy: Callable[[Path], CopyCheck] | None = None,
        is_damage: Callable[[BaseException], bool] = lambda _error: False,
    ):
        self._history_dir = history_dir
        self._remote_gateway = remote_gateway
        self._structured_logger = structured_logger
        self._check_copy = check_copy
        self._is_damage = is_damage
        #: (endpoint, world, version) whose label the endpoint answered for (_send_labels)
        self._labels_answered: set[tuple[str, str, str]] = set()
        # Tests hand in a clock to give snapshots distinct dates; the server never does.
        self._now = now
        # What a chapter looked like in one snapshot, by (snapshot id, chapter id). A
        # snapshot is content-addressed and never changes, so an entry is never stale;
        # the cache only spares reopening the snapshot's whole database (T-86).
        self._chapter_states: OrderedDict[tuple[str, str], _ChapterState] = OrderedDict()
        self._chapter_states_lock = threading.Lock()
        # The images a version's database refers to, by the database's digest: never stale either.
        self._map_images: dict[str, set[str]] = {}
        # The index of the world listed last, as long as its file stays the same (T-233 R3).
        self._listed_index: tuple[tuple[object, ...], list[SnapshotManifest]] | None = None

    @property
    def history_dir(self) -> Path:
        return self._history_dir() if callable(self._history_dir) else self._history_dir

    def context(
        self,
        world_id: str,
        endpoint_url: str,
        database: Path,
        manuscripts: Path,
        profiles: Path,
        title: str = "",
    ) -> BackupContext:
        # A world without its own endpoint falls back to the account-wide one, so
        # configuring the backup service once is enough for every world.
        return BackupContext(
            root=self.history_dir / world_id,
            database=database,
            manuscripts=manuscripts,
            profiles=profiles,
            endpoint_url=endpoint_url
            or (self._remote_gateway.default_endpoint() if self._remote_gateway else ""),
            title=title,
        )

    # ----------------------------------------------------------------- storage

    def _blob_path(self, ctx: HistoryContext, digest: str) -> Path:
        # Two-character shard: a long-lived history can hold tens of thousands of
        # blobs, and some filesystems degrade badly with that many siblings.
        if not DIGEST_RE.fullmatch(digest):
            raise _damaged_content()
        return ctx.root / "blobs" / digest[:2] / digest[2:]

    def _write_blob(self, ctx: BackupContext, payload: bytes) -> str:
        digest = hashlib.sha256(payload).hexdigest()
        target = self._blob_path(ctx, digest)
        _assert_contained(ctx.root, target)
        # A prior crash or disk corruption must not become trusted merely
        # because a correctly named path exists.
        if target.exists() and self._holds_blob(ctx, digest, payload):
            return digest
        with _held(target.parent) as shard:
            try:
                # In one step, so a crash cannot leave a half-written blob that its own name
                # claims is complete content, and on disk before the index entry that names it.
                # The prefix is what the sweep of a later start knows (T-435).
                shard.put(target.name, zlib.compress(payload, 6), prefix=BLOB_STAGING_PREFIX)
            except PermissionError:
                # Windows refuses while another process has the blob open. Named by its content,
                # it is stored once the target holds that content, whoever wrote it.
                if not self._holds_blob(ctx, digest, payload):
                    raise
        return digest

    def _holds_blob(self, ctx: HistoryContext, digest: str, payload: bytes) -> bool:
        try:
            return self._read_blob(ctx, digest) == payload
        except BackupContractError:
            return False

    def _read_blob(self, ctx: HistoryContext, digest: str) -> bytes:
        path = self._blob_path(ctx, digest)
        _assert_contained(ctx.root, path)
        try:
            payload = zlib.decompress(path.read_bytes())
        except (OSError, zlib.error) as exc:
            raise _damaged_content() from exc
        if len(payload) > MAX_BLOB_BYTES or hashlib.sha256(payload).hexdigest() != digest:
            raise _damaged_content()
        return payload

    def _held_blob(self, ctx: HistoryContext, record: ManifestFile) -> bytes | None:
        """A file of a version from the local history; None where it is missing or damaged."""
        try:
            return verify_blob(record, self._read_blob(ctx, record.digest))
        except BackupContractError:
            return None

    def _index_path(self, ctx: HistoryContext) -> Path:
        path = ctx.root / "index.jsonl"
        _assert_contained(ctx.root, path)
        return path

    def _labels_path(self, ctx: HistoryContext) -> Path:
        return ctx.root / LABELS_NAME

    def _append_label(
        self,
        ctx: BackupContext,
        snapshot_id: str,
        kind: SnapshotKind,
        *,
        entries: list[SnapshotManifest] | None = None,
        counted: bool = False,
    ) -> None:
        """Record who named a snapshot. Written after its index entry, by the same
        caller under the same lock: an interruption in between leaves the entry
        unlabelled, and reading falls back to its stored name."""
        _assert_contained(ctx.root, self._labels_path(ctx))
        # `counted`: `_append_entry` has just counted this version's blobs.
        if not counted and kind != "periodic" and (ctx.root / PERIODIC_BYTES_NAME).exists():
            known = self.entries(ctx) if entries is None else entries
            entry = self._find(known, snapshot_id)
            if entry is not None:
                self._count_less(ctx, entry, known)
        with _held(ctx.root) as root, root.open(LABELS_NAME, "a+b") as labels:
            labels.seek(0, os.SEEK_END)
            if labels.tell():
                labels.seek(-1, os.SEEK_END)
                if labels.read(1) not in {b"\n", b"\r"}:
                    labels.write(b"\n")
            labels.write((json.dumps({"id": snapshot_id, "kind": kind}) + "\n").encode("utf-8"))
            labels.flush()
            os.fsync(labels.fileno())

    def _labels(self, ctx: HistoryContext) -> dict[str, SnapshotKind]:
        """Kinds by snapshot id. The file only words the display, so a line that is
        torn, unknown or oversized is skipped rather than failing the history.

        "periodic" permits thinning out, so it is the answer only where no line says anything
        else: a kind this build does not know keeps the version (T-233 R2)."""
        path = self._labels_path(ctx)
        if not path.exists():
            return {}
        found: dict[str, SnapshotKind] = {}
        kept: set[str] = set()
        for line in path.read_bytes().splitlines():
            if not line.strip():
                continue
            try:
                parsed = json.loads(line)
            except ValueError:
                continue
            if not isinstance(parsed, dict):
                continue
            snapshot_id, kind = parsed.get("id"), parsed.get("kind")
            if isinstance(snapshot_id, str):
                if kind != "periodic":
                    kept.add(snapshot_id)
                if (
                    len(line) <= _MAX_LABEL_LINE_BYTES
                    and isinstance(kind, str)
                    and kind in SNAPSHOT_KINDS
                ):
                    found[snapshot_id] = cast(SnapshotKind, kind)
        for snapshot_id in kept:
            if found.get(snapshot_id) == "periodic":
                del found[snapshot_id]
        return found

    def _transfer_status_path(self, ctx: BackupContext) -> Path:
        path = ctx.root / "remote-transfer.json"
        _assert_contained(ctx.root, path)
        return path

    @staticmethod
    def _endpoint_fingerprint(endpoint: str) -> str:
        return hashlib.sha256(endpoint.encode("utf-8")).hexdigest()

    def _transfer_records(self, ctx: BackupContext) -> dict[str, dict[str, str]]:
        """What was sent where; nothing where the record is missing or cannot be read."""
        try:
            return self._read_transfer_records(ctx) or {}
        except (BackupContractError, OSError, UnicodeError, ValueError):
            return {}

    def _read_transfer_records(self, ctx: BackupContext) -> dict[str, dict[str, str]] | None:
        """{} without a record, None for one that is not as written; raises where it cannot
        be read."""
        path = self._transfer_status_path(ctx)
        try:
            if not path.exists():
                return {}
            payload = path.read_bytes()
            if len(payload) > _MAX_TRANSFER_STATUS_BYTES:
                return None
            value = strict_json_loads(payload, maximum_bytes=_MAX_TRANSFER_STATUS_BYTES)
            if (
                not isinstance(value, dict)
                or set(value) != {"format", "transfers"}
                or type(value["format"]) is not int
                or value["format"] != _TRANSFER_STATUS_FORMAT
                or not isinstance(value["transfers"], dict)
                or len(value["transfers"]) > _MAX_TRANSFER_ENDPOINTS
            ):
                return None
            records: dict[str, dict[str, str]] = {}
            for endpoint_hash, record in value["transfers"].items():
                if (
                    not isinstance(endpoint_hash, str)
                    or DIGEST_RE.fullmatch(endpoint_hash) is None
                    or not isinstance(record, dict)
                    or set(record) != {"lastSuccessfulTransfer", "transferredSnapshotId"}
                ):
                    return None
                transferred_at = record["lastSuccessfulTransfer"]
                snapshot_id = record["transferredSnapshotId"]
                if (
                    not isinstance(transferred_at, str)
                    or len(transferred_at) > 64
                    or not transferred_at.endswith("Z")
                    or not isinstance(snapshot_id, str)
                    or DIGEST_RE.fullmatch(snapshot_id) is None
                ):
                    return None
                parsed = datetime.fromisoformat(transferred_at.removesuffix("Z") + "+00:00")
                if parsed.tzinfo is None:
                    return None
                records[endpoint_hash] = record
            return records
        except (BackupContractError, UnicodeError, ValueError):
            return None

    def _transfer_status(self, ctx: BackupContext) -> dict[str, str] | None:
        if not isinstance(ctx.endpoint_url, str) or not ctx.endpoint_url:
            return None
        return self._transfer_records(ctx).get(self._endpoint_fingerprint(ctx.endpoint_url))

    def _record_successful_transfer(self, ctx: BackupContext, snapshot_id: str) -> None:
        if DIGEST_RE.fullmatch(snapshot_id) is None:
            raise BackupContractError(
                "invalid_backup_manifest", "Backup snapshot failed validation."
            )
        _make_root(ctx)
        target = self._transfer_status_path(ctx)
        records = self._transfer_records(ctx)
        endpoint_hash = self._endpoint_fingerprint(ctx.endpoint_url)
        records[endpoint_hash] = {
            "lastSuccessfulTransfer": datetime.now(UTC)
            .isoformat(timespec="seconds")
            .replace("+00:00", "Z"),
            "transferredSnapshotId": snapshot_id,
        }
        if len(records) > _MAX_TRANSFER_ENDPOINTS:
            oldest = min(
                records,
                key=lambda key: (records[key]["lastSuccessfulTransfer"], key),
            )
            del records[oldest]
        document = {
            "format": _TRANSFER_STATUS_FORMAT,
            "transfers": records,
        }
        payload = json.dumps(document, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        with _held(ctx.root) as root:
            root.put(target.name, payload, prefix=".remote-transfer-")

    def entries(self, ctx: HistoryContext) -> list[SnapshotManifest]:
        path = self._index_path(ctx)
        if not path.exists():
            return []
        found, _ = self._parse_index(ctx, path.read_bytes())
        return found

    def _entries_to_read(self, ctx: HistoryContext) -> list[SnapshotManifest]:
        """`entries` for a reader that changes none of them: parsed once while the file stays."""
        path = self._index_path(ctx)
        try:
            info = path.stat()
        except FileNotFoundError:
            return []
        stamp = (path, info.st_ino, info.st_size, info.st_mtime_ns)
        held = self._listed_index
        if held is not None and held[0] == stamp:
            return held[1]
        entries = self.entries(ctx)
        self._listed_index = (stamp, entries)
        return entries

    def pruned_parents(self, ctx: HistoryContext) -> dict[str, str]:
        """The parent of each version that was thinned out; a torn line says nothing."""
        path = ctx.root / PRUNED_NAME
        _assert_contained(ctx.root, path)
        if not path.exists():
            return {}
        found: dict[str, str] = {}
        for line in path.read_bytes().splitlines():
            try:
                parsed = json.loads(line)
            except ValueError:
                continue
            if isinstance(parsed, dict):
                gone, parent = parsed.get("id"), parsed.get("parent")
                if isinstance(gone, str) and isinstance(parent, str):
                    found[gone] = parent
        return found

    @contextlib.contextmanager
    def _while_kept(self, ctx: HistoryContext, operation: str, *versions: str) -> Iterator[None]:
        """A reader takes no lock: a blob missing because its version was thinned out meanwhile
        is a version that is gone, not a damaged one."""
        try:
            yield
        except BackupContractError:
            # Without an index the whole history is gone, which the caller answers itself.
            if not self._index_path(ctx).exists() or {
                entry["id"] for entry in self.entries(ctx)
            }.issuperset(filter(None, versions)):
                raise
            raise HistoryRevisionNotFound(params={"operation": operation}) from None

    def _parse_index(
        self, ctx: HistoryContext, payload: bytes
    ) -> tuple[list[SnapshotManifest], int]:
        """Return validated entries and the byte boundary before any torn tail."""

        lines = payload.splitlines(keepends=True)
        found: list[SnapshotManifest] = []
        retained_bytes = 0
        for position, line in enumerate(lines):
            if not line.strip():
                retained_bytes += len(line)
                continue
            try:
                parsed = strict_json_loads(line.rstrip(b"\r\n"), maximum_bytes=MAX_MANIFEST_BYTES)
            except BackupContractError:
                # Preserve the established append-crash recovery, but only for
                # syntactically torn JSON at the final physical line. A complete
                # duplicate-key or schema-invalid object remains a hard failure.
                try:
                    json.loads(line)
                except ValueError:
                    if position == len(lines) - 1:
                        return found, retained_bytes
                raise
            validated = validate_manifest(parsed, expected_world=ctx.root.name)
            found.append(validated.document)
            retained_bytes += len(line)
        return found, retained_bytes

    def _append_entry(
        self,
        ctx: BackupContext,
        entry: SnapshotManifest,
        parsed: tuple[bytes, int, list[SnapshotManifest]] | None = None,
    ) -> None:
        """Repair an interrupted final append before durably recording another entry."""

        path = self._index_path(ctx)
        with _held(ctx.root) as root, root.open(path.name, "r+b") as index:
            payload = index.read()
            # `parsed` spares parsing the index again, as long as nobody wrote to it since.
            if parsed is not None and parsed[0] == payload:
                _, retained_bytes, entries = parsed
            else:
                entries, retained_bytes = self._parse_index(ctx, payload)
            self._count_less(ctx, entry, entries)
            index.seek(retained_bytes)
            index.truncate()
            if retained_bytes and payload[retained_bytes - 1 : retained_bytes] not in {
                b"\n",
                b"\r",
            }:
                index.write(b"\n")
            index.write((json.dumps(entry, ensure_ascii=False) + "\n").encode("utf-8"))
            index.flush()
            os.fsync(index.fileno())

    # ----------------------------------------------------------------- thinning

    def automatic_versions(
        self, ctx: BackupContext
    ) -> tuple[list[SnapshotManifest], frozenset[str]] | None:
        """The versions that may be thinned out, oldest first, and those of them that must stay
        for this world's own sake (T-233 R5); the sync states name more. None where the labels
        or the record of transfers cannot be read: then nothing here is thinned out."""
        try:
            labels = self._labels(ctx)
            transfers = self._read_transfer_records(ctx)
        except (OSError, BackupContractError):
            return None
        if transfers is None:
            return None
        entries = self.entries(ctx)
        protected = {record["transferredSnapshotId"] for record in transfers.values()}
        protected.update(entry["id"] for entry in entries[-1:])
        periodic = [entry for entry in entries if labels.get(entry["id"]) == "periodic"]
        return periodic, frozenset(protected)

    # ----------------------------------------------------- bytes of automatic versions

    def periodic_holdings(
        self, ctx: HistoryContext, entries: list[SnapshotManifest]
    ) -> tuple[dict[str, frozenset[str]], dict[str, int]]:
        """The blobs only automatic versions name, by automatic version, and their stored bytes."""
        labels = self._labels(ctx)
        automatic, others = {}, set()
        for entry in entries:
            digests = set(_manifest_digests(entry, ctx.root.name).values())
            if labels.get(entry["id"]) == "periodic":
                automatic[entry["id"]] = digests
            else:
                others |= digests
        only = {version: frozenset(digests - others) for version, digests in automatic.items()}
        sizes = {}
        for digest in frozenset().union(*only.values()):
            with contextlib.suppress(FileNotFoundError):
                sizes[digest] = self._blob_path(ctx, digest).stat().st_size
        return only, sizes

    def _count_less(
        self,
        ctx: HistoryContext,
        entry: SnapshotManifest,
        entries: list[SnapshotManifest] | None = None,
    ) -> None:
        """Before `entry` is named as anything but an automatic version: its blobs that only such
        versions held count for the account again (R6b). Where that cannot be worked out or
        written, the write it belongs to fails, rather than leave the number too high."""
        path = ctx.root / PERIODIC_BYTES_NAME
        if not path.exists():
            return
        only, sizes = self.periodic_holdings(ctx, self.entries(ctx) if entries is None else entries)
        held = set().union(*only.values())
        named = held & set(_manifest_digests(entry, ctx.root.name).values())
        if not named:
            return
        _assert_contained(ctx.root, path)
        with _held(ctx.root) as root, root.open(PERIODIC_BYTES_NAME, "a+b") as number:
            number.write(f"-{sum(sizes.get(digest, 0) for digest in named)}\n".encode())
            number.flush()
            os.fsync(number.fileno())

    def _write_periodic_bytes(self, ctx: HistoryContext, total: int) -> None:
        """Only under the exclusive history lock: no writer appends meanwhile."""
        with _held(ctx.root) as root:
            root.put(PERIODIC_BYTES_NAME, f"{total}\n".encode(), prefix=HISTORY_STAGING_PREFIX)

    def recount_periodic_bytes(
        self, ctx: HistoryContext, entries: list[SnapshotManifest] | None = None
    ) -> int:
        only, sizes = self.periodic_holdings(ctx, self.entries(ctx) if entries is None else entries)
        total = sum(sizes.get(digest, 0) for digest in set().union(*only.values()))
        self._write_periodic_bytes(ctx, total)
        return total

    # ------------------------------------------------------ making an automatic version

    def mirror_files(self, ctx: BackupContext) -> dict[str, bytes]:
        """The mirrors a version of the world takes, without its database."""
        return self._collect(ctx, database=False)

    def newest_holds(self, ctx: HistoryContext, files: Mapping[str, str]) -> bool:
        """Whether the newest version holds exactly `files`, digests by path."""
        newest = self._resolve(ctx, "HEAD")
        return newest is not None and self._manifest_of(newest) == dict(files)

    def append_periodic(
        self, ctx: BackupContext, files: Mapping[str, bytes], staged: Path, made: datetime
    ) -> None:
        """Make `files` a version of its own, dated `made`, from blobs already compressed in
        `staged` under their digests. Only under the exclusive history lock."""
        index = self._index_path(ctx)
        payload_before = index.read_bytes() if index.exists() else b""
        earlier, retained_bytes = self._parse_index(ctx, payload_before)
        previous = earlier[-1] if earlier else None
        if previous is not None:
            made = max(made, datetime.fromisoformat(previous["created"]).replace(tzinfo=None))
        _make_root(ctx)
        manifest = build_manifest_files(sorted(files.items()))
        for payload in files.values():
            digest = hashlib.sha256(payload).hexdigest()
            target = self._blob_path(ctx, digest)
            _assert_contained(ctx.root, target)
            if target.exists() and self._holds_blob(ctx, digest, payload):
                continue
            if not (staged / digest).exists():
                raise _damaged_content()
            with _held(target.parent):
                os.replace(staged / digest, target)
        draft: dict[str, object] = {
            "format": FORMAT_VERSION,
            "encryption": ENCRYPTION_NONE,
            "created": made.isoformat(timespec="seconds"),
            "world": ctx.root.name,
            "title": ctx.title,
            "message": _automatic_message(made),
            "parent": previous["id"] if previous else "",
            "files": manifest,
        }
        draft["id"] = manifest_identifier(draft, FORMAT_VERSION)
        entry = validate_manifest(draft, expected_world=ctx.root.name).document
        self._append_entry(ctx, entry, (payload_before, retained_bytes, earlier))
        self._append_label(ctx, entry["id"], "periodic")
        self.recount_periodic_bytes(ctx, [*earlier, entry])

    def history_stamp(self, ctx: HistoryContext, referenced: Collection[str] = ()) -> str:
        """Changes with what a plan to thin out was made of: the index, the labels, the record
        of transfers and `referenced`, what the sync states name."""
        stamp = hashlib.sha256()
        transfers = ctx.root / "remote-transfer.json"
        for path in (self._index_path(ctx), self._labels_path(ctx), transfers):
            payload = path.read_bytes() if path.exists() else b""
            stamp.update(len(payload).to_bytes(8, "big") + payload)
        stamp.update("\n".join(sorted(referenced)).encode("utf-8"))
        return stamp.hexdigest()

    def apply_pruning(
        self, ctx: BackupContext, gone: set[str], stamp: str, referenced: Collection[str] = ()
    ) -> bool:
        """Remove the versions `gone` as planned from `stamp`, and finish what an earlier run
        left. False where no version went: the history changed since, or one of `gone` is not
        an automatic version or is protected now. The caller holds the history exclusively
        (`changing_history`) and gives what the sync states name at this moment.

        In this order, so that a stop at any step leaves no entry without its blobs: the note
        of each parent, the new index, the labels, the notes no version leads to any more, the
        blobs. A file the system will not give up now stays for the next run."""
        if self.history_stamp(ctx, referenced) != stamp:
            return False
        index = self._index_path(ctx)
        payload = index.read_bytes() if index.exists() else b""
        entries, retained = self._parse_index(ctx, payload)
        if gone:
            found = self.automatic_versions(ctx)
            if found is None:
                return False
            automatic, protected = found
            if not gone <= {entry["id"] for entry in automatic} - protected - set(referenced):
                return False
        removed = [entry for entry in entries if entry["id"] in gone]
        # A history nothing was ever removed from has nothing left over either.
        if not removed and not (ctx.root / PRUNED_NAME).exists():
            return False
        # Unreadable labels end this here: then what only automatic versions hold is unknown.
        self._labels(ctx)
        kept = [entry for entry in entries if entry["id"] not in gone]
        if removed:
            self._note_pruned(ctx, removed)
        # Never higher than the truth while the history changes: lowered first, counted after.
        if (ctx.root / PERIODIC_BYTES_NAME).exists():
            only, sizes = self.periodic_holdings(ctx, kept)
            after = sum(sizes.get(digest, 0) for digest in set().union(*only.values()))
            self._write_periodic_bytes(ctx, min(after, periodic_bytes(ctx.root)))
        with _held(ctx.root) as root:
            if removed:
                lines = [
                    line for line in payload[:retained].splitlines(keepends=True) if line.strip()
                ]
                remaining = b"".join(
                    line.rstrip(b"\r\n") + b"\n"
                    for line, entry in zip(lines, entries, strict=True)
                    if entry["id"] not in gone
                )
                root.put(index.name, remaining, prefix=HISTORY_STAGING_PREFIX)
            # On disk before anything goes that the old index names (T-233 R12).
            root.sync()
            self._tidy_notes(ctx, root, kept)
        self._remove_unnamed_blobs(ctx, kept)
        self.recount_periodic_bytes(ctx)
        return bool(removed)

    def _tidy_notes(
        self, ctx: BackupContext, root: HeldDirectory, kept: list[SnapshotManifest]
    ) -> None:
        """Drop the labels of versions that were removed, and the notes of pruned.jsonl that no
        remaining version leads to."""
        pruned = self.pruned_parents(ctx)
        held = {entry["id"] for entry in kept}
        labels = self._labels_path(ctx)
        if labels.exists():
            said = labels.read_bytes().splitlines(keepends=True)
            left = [
                line for line in said if (name := _labelled(line)) in held or name not in pruned
            ]
            if len(left) != len(said):
                root.put(LABELS_NAME, b"".join(left), prefix=HISTORY_STAGING_PREFIX)
        needed: dict[str, str] = {}
        for entry in kept:
            version = entry.get("parent", "")
            while version not in held and version in pruned and version not in needed:
                needed[version] = pruned[version]
                version = pruned[version]
        if len(needed) != len(pruned):
            notes = "".join(
                json.dumps({"id": gone, "parent": parent}) + "\n" for gone, parent in needed.items()
            )
            root.put(PRUNED_NAME, notes.encode("utf-8"), prefix=HISTORY_STAGING_PREFIX)

    def _note_pruned(self, ctx: BackupContext, removed: list[SnapshotManifest]) -> None:
        _assert_contained(ctx.root, ctx.root / PRUNED_NAME)
        with _held(ctx.root) as root, root.open(PRUNED_NAME, "a+b") as notes:
            notes.seek(0, os.SEEK_END)
            if notes.tell():
                notes.seek(-1, os.SEEK_END)
                if notes.read(1) != b"\n":
                    notes.write(b"\n")
            for entry in removed:
                line = {"id": entry["id"], "parent": entry.get("parent", "")}
                notes.write((json.dumps(line) + "\n").encode("utf-8"))
            notes.flush()
            os.fsync(notes.fileno())

    def _remove_unnamed_blobs(self, ctx: BackupContext, kept: list[SnapshotManifest]) -> None:
        """Also what an interrupted write left. Not a file younger than an hour: a writer that
        does not hold the history, as of an older Quiltor on the same folder, may be about to
        name it."""
        named = {
            digest for entry in kept for digest in _manifest_digests(entry, ctx.root.name).values()
        }
        for shard in (ctx.root / "blobs").glob("[0-9a-f][0-9a-f]"):
            _assert_contained(ctx.root, shard)
            with _held(shard) as folder:
                for name in folder.names():
                    if _BLOB_REST.fullmatch(name) and shard.name + name not in named:
                        with contextlib.suppress(OSError):
                            if time.time() - folder.modified(name) >= _YOUNG_BLOB_SECONDS:
                                folder.remove(name)

    def world_copy_staging(self) -> AbstractContextManager[str]:
        """A temp folder for a copy of a world; the next start removes one a hard end left."""
        return restore_staging(COPY_PREFIX)

    def _resolve(self, ctx: HistoryContext, ref: str) -> SnapshotManifest | None:
        return self._find(self.entries(ctx), ref)

    def _find(self, entries: list[SnapshotManifest], ref: str) -> SnapshotManifest | None:
        if not entries:
            return None
        if ref in ("", "WORK", "HEAD", None):
            return entries[-1]
        return next(
            (e for e in reversed(entries) if e["id"] == ref or e["id"].startswith(ref)), None
        )

    # ------------------------------------------------------------- world state

    def _damaged(self, ctx: HistoryContext, check: CopyCheck) -> WorldDamaged:
        if self._structured_logger is not None:
            self._structured_logger.event(
                "warning", "world.damaged", world_id=ctx.database.stem, **check.log_fields()
            )
        return WorldDamaged()

    def _collect(
        self,
        ctx: HistoryContext,
        *,
        verify: bool = False,
        database: bool = True,
        left_out: list[tuple[str, str]] | None = None,
    ) -> dict[str, bytes]:
        """The world exactly as it stands right now: the database plus the
        human-readable mirrors, read straight from where they live. There is no
        staging copy to keep in sync.

        A file a version cannot take never keeps the version from being made: it stays where
        it is, and `left_out` gets its folder and the reason (N3-F3, T-688). A mirror Quiltor
        wrote itself that cannot be read is an error all the same."""
        files: dict[str, bytes] = {}
        if database and ctx.database.exists():
            # sqlite3's backup API, not a file copy: the database may have
            # in-flight WAL content that a plain read would miss or tear.
            with self.world_copy_staging() as folder:
                target = Path(folder) / DATABASE_NAME
                # A sqlite connection's own context manager controls only the
                # transaction; ``closing`` also releases both file handles before
                # the staged database is read and its temporary directory removed.
                try:
                    with (
                        closing(sqlite3.connect(ctx.database)) as source,
                        closing(sqlite3.connect(target)) as destination,
                        source,
                        destination,
                    ):
                        source.backup(destination)
                except sqlite3.Error as error:
                    if verify and self._is_damage(error):
                        raise self._damaged(ctx, CopyCheck("damaged", "copy", error)) from error
                    raise
                if verify and self._check_copy is not None:
                    check = self._check_copy(target)
                    if check.health == "damaged":
                        raise self._damaged(ctx, check) from check.error
                files[DATABASE_NAME] = target.read_bytes()
        for directory, name in ((ctx.manuscripts, "manuscripts"), (ctx.profiles, "profiles")):
            if not directory.exists():
                continue
            skipped: list[str] = []
            names = []
            for path in directory.glob("*.md"):
                try:
                    if not path.is_file():
                        skipped.append("not_a_file")
                    elif path.stat().st_size > MAX_TEXT_FILE_BYTES:
                        skipped.append("too_large")
                    else:
                        names.append(path.name)
                except OSError:
                    if is_remembered(directory, path.name):
                        raise
                    skipped.append("unreadable")
            kept, refused = version_file_paths(name, names)
            skipped += ["name_refused"] * refused
            for version_path, filename in kept.items():
                try:
                    files[version_path] = (directory / filename).read_bytes()
                except OSError:
                    if is_remembered(directory, filename):
                        raise
                    skipped.append("unreadable")
            if left_out is not None:
                left_out.extend((name, reason) for reason in skipped)
        return files

    def _database_digests(self, ctx: HistoryContext) -> list[str]:
        """The world databases the versions hold, newest first; KeptCopyUnreadable when the list
        of versions is gone and their files are not: what they refer to is unknown then."""
        try:
            if not self._index_path(ctx).exists() and (ctx.root / "blobs").exists():
                raise KeptCopyUnreadable("The list of versions is missing.")
            entries = reversed(self.entries(ctx))
            return list(dict.fromkeys(self._manifest_of(entry)[DATABASE_NAME] for entry in entries))
        except (BackupContractError, OSError) as error:
            raise KeptCopyUnreadable("The list of versions cannot be read.") from error

    def _images_in(self, ctx: HistoryContext, digest: str) -> set[str]:
        if digest not in self._map_images:
            try:
                payload = self._read_blob(ctx, digest)
            except (BackupContractError, OSError) as error:
                raise KeptCopyUnreadable("A version of the world cannot be read.") from error
            # Outside the `try`: a full temp folder is not a damaged version.
            with self.world_copy_staging() as folder:
                copy = Path(folder) / DATABASE_NAME
                copy.write_bytes(payload)
                self._map_images[digest] = ids_in_copy(copy)
        return self._map_images[digest]

    def noted_images(self, ctx: HistoryContext, /) -> set[str]:
        """The map images an earlier `map_images` found in a version that is still there."""
        digests = set(self._database_digests(ctx))
        return set(map_image_keepers.noted(ctx.root, digests, self._structured_logger))

    def map_images(
        self, ctx: HistoryContext, wanted: set[str], stopped: Callable[[], bool], /
    ) -> set[str]:
        """Those of `wanted` any version of this world refers to, noted for the next start
        (D-781). KeptCopyUnreadable when a version that has to be asked cannot be read."""
        digests = self._database_digests(ctx)
        keepers: dict[str, str] = {}
        try:
            for digest in digests:
                if stopped() or wanted <= keepers.keys():
                    break
                keepers |= dict.fromkeys(
                    (wanted & self._images_in(ctx, digest)) - keepers.keys(), digest
                )
        finally:
            if keepers:
                earlier = map_image_keepers.noted(ctx.root, set(digests))
                map_image_keepers.note(ctx.root, earlier | keepers, self._structured_logger)
        return set(keepers)

    def _manifest_of(self, entry: SnapshotManifest | None) -> dict[str, str]:
        return _manifest_digests(entry, entry["world"]) if entry else {}

    def _changes(self, current: dict[str, bytes], previous: dict[str, str]) -> list[str]:
        digests = {path: hashlib.sha256(payload).hexdigest() for path, payload in current.items()}
        return _manifest_changes(digests, previous)

    # -------------------------------------------------------------- public API

    def status(
        self,
        ctx: BackupContext,
        *,
        known: tuple[dict[str, bytes], SnapshotManifest | None] | None = None,
    ) -> BackupStatus:
        """What changed since the last version. `known` is the world and the last version as the
        caller has just read them, so that neither is read twice."""
        if known is None:
            known = (self._collect(ctx), self._resolve(ctx, "HEAD"))
        current, head = known
        previous = self._manifest_of(head)
        changes = self._changes(current, previous)
        transfer = self._transfer_status(ctx)
        return {
            "ok": True,
            "endpoint": ctx.endpoint_url,
            "lastSuccessfulTransfer": (
                transfer["lastSuccessfulTransfer"] if transfer is not None else None
            ),
            "transferredSnapshotId": (
                transfer["transferredSnapshotId"] if transfer is not None else None
            ),
            "changes": changes[:60],
            "changeCount": len(changes),
            "suggestedMessage": _describe_changes(changes) or _automatic_message(datetime.now()),
        }

    def commit(
        self,
        ctx: BackupContext,
        message: str,
        push: bool,
        authorization: BackupAuthorization | None = None,
        *,
        kind: SnapshotKind = "manual",
    ) -> BackupResult:
        """Record the world. An empty message lets the server name the snapshot,
        labelled "changes" or "automatic"; a written one is labelled `kind`."""
        if kind not in SNAPSHOT_KINDS:
            raise ValueError(f"Unknown snapshot kind: {kind!r}")
        left_out: list[tuple[str, str]] = []
        current = self._collect(ctx, verify=True, left_out=left_out)
        # After the check above, so that a damaged world is left as it is.
        if self._bring_over_mirrors(ctx):
            left_out.clear()
            current = self._collect(ctx, verify=True, left_out=left_out)
        # The index is parsed once for the whole version (F-549s4-1).
        index = self._index_path(ctx)
        payload_before = index.read_bytes() if index.exists() else b""
        earlier, retained_bytes = self._parse_index(ctx, payload_before)
        previous_entry = earlier[-1] if earlier else None
        changes = self._changes(current, self._manifest_of(previous_entry))
        log: list[str] = []
        # A protecting write that finds only an automatic version keeps that one, or, with a
        # typed name, writes the same content again under it (T-233 R7).
        again = False
        unchanged = not changes and previous_entry is not None and kind != "periodic"
        if (
            previous_entry is not None
            and unchanged
            and self._is_periodic(ctx, previous_entry["id"])
        ):
            again = kind == "manual" and bool(message)
            if not again:
                keeps: SnapshotKind = "automatic" if kind == "manual" else kind
                self._append_label(ctx, previous_entry["id"], keeps, entries=earlier)
        if not changes and not again:
            warning = None
            if push:
                if previous_entry is None:
                    raise BackupSnapshotNotFound(params={"operation": "upload"})
                warning = self._push(ctx, previous_entry, authorization, snapshot_created=False)
                log.append("Snapshot uploaded to the backup endpoint.")
            result: BackupResult = {
                "ok": True,
                # Whether this request wrote a version. A client cannot tell from the
                # history head: another tab may have moved it in between (T-167).
                "created": False,
                "log": log or ["Everything is already backed up."],
                "status": self.status(ctx, known=(current, previous_entry)),
            }
            if warning is not None:
                result["warnings"] = [warning]
            return result

        _make_root(ctx)
        manifest = build_manifest_files(sorted(current.items()))
        for payload in current.values():
            self._write_blob(ctx, payload)
        created = self._now()  # local and naive: preserves the released timestamp format
        if not message:
            described = _describe_changes(changes)
            kind = "changes" if described else "automatic"
            message = described or _automatic_message(created)
        draft: dict[str, object] = {
            "format": FORMAT_VERSION,
            "encryption": ENCRYPTION_NONE,
            "created": created.isoformat(timespec="seconds"),
            # Identity travels with the manifest so the endpoint is self-describing:
            # restoring onto an empty machine must be able to show world names, not
            # the hex ids the storage layout happens to use as directories.
            "world": ctx.root.name,
            "title": ctx.title,
            "message": message,
            "parent": previous_entry["id"] if previous_entry else "",
            "files": manifest,
        }
        # The id covers the manifest and the metadata, so two snapshots of
        # identical content taken at different times stay distinct entries.
        draft["id"] = manifest_identifier(draft, FORMAT_VERSION)
        entry = validate_manifest(draft, expected_world=ctx.root.name).document
        self._append_entry(ctx, entry, (payload_before, retained_bytes, earlier))
        self._log_left_out(ctx, left_out)
        try:
            self._append_label(ctx, entry["id"], kind, counted=True)
        except (BackupContractError, OSError) as error:
            # The snapshot exists once its index line is written. A missing label only
            # words the display, which then falls back to the stored name; a 500 here
            # would make a retry say "already backed up" and skip the upload (T-165).
            # A link in place of the label file is refused and counts the same (T-651).
            if self._structured_logger is not None:
                self._structured_logger.event(
                    "warning", "backup.label_failed", error_type=type(error).__name__
                )
        log.append("Snapshot created.")

        warning = None
        if push:
            warning = self._push(ctx, entry, authorization, snapshot_created=True)
            log.append("Snapshot uploaded to the backup endpoint.")
        result = {
            "ok": True,
            "created": True,
            "log": log,
            "status": self.status(ctx, known=(current, entry)),
        }
        if push and warning is not None:
            result["warnings"] = [warning]
        return result

    def _is_periodic(self, ctx: BackupContext, snapshot_id: str) -> bool:
        """Raises where the labels cannot be read: a write that keeps a version must not
        answer that it did (T-233 R7)."""
        return self._labels(ctx).get(snapshot_id) == "periodic"

    def _log_left_out(self, ctx: BackupContext, left_out: list[tuple[str, str]]) -> None:
        """One line per folder and reason; no file name, which is the author's."""
        if self._structured_logger is None:
            return
        for (folder, reason), count in sorted(Counter(left_out).items()):
            self._structured_logger.event(
                "warning",
                "backup.file_left_out",
                world_id=ctx.database.stem,
                folder=folder,
                reason=reason,
                count=count,
            )

    def _bring_over_mirrors(self, ctx: BackupContext) -> bool:
        try:
            return bring_over_refused(ctx.database, ctx.manuscripts, ctx.profiles)
        except Exception as error:  # noqa: BLE001 - derived files never keep a version from being made
            if self._structured_logger is not None:
                self._structured_logger.event(
                    "warning", "backup.mirror_rename_failed", error_type=type(error).__name__
                )
            return False

    def _push(
        self,
        ctx: BackupContext,
        entry: SnapshotManifest,
        authorization: BackupAuthorization | None,
        *,
        snapshot_created: bool,
    ) -> str | None:
        params = {"operation": "upload", "snapshotCreated": snapshot_created}
        if not ctx.endpoint_url:
            raise BackupEndpointNotConfigured(params=params)
        if self._remote_gateway is None or authorization is None:
            raise BackupAuthorizationUnavailable(params=params)
        try:
            self._remote_gateway.push(
                ctx,
                entry,
                lambda digest: self._read_blob(ctx, digest),
                authorization,
            )
        except Exception as exc:
            raise BackupGatewayError(params=params) from exc
        self._send_labels(ctx, entry["id"], authorization)
        try:
            self._record_successful_transfer(ctx, entry["id"])
        except (BackupContractError, OSError):
            return "backup.transfer_status_failed"
        return None

    def _send_labels(
        self, ctx: BackupContext, pushed: str, authorization: BackupAuthorization
    ) -> None:
        """Send the labels that say more than the stored name (D-814): "manual" over a name that
        reads like a generated one. Best effort, the versions are up without them. Every push of
        the world takes along those still outstanding, also of versions pushed by a Quiltor
        without labels: the one just pushed, and each other one until the endpoint has answered
        about it once in this process: stored, kept from before, or refused by name. Any other
        answer ends the round, except a 500 about the one label, so an endpoint from before
        labels or one that asks to wait is asked once per push. The gateway logs what does not
        travel.
        """
        if self._remote_gateway is None:
            return
        try:
            labels = self._labels(ctx)
            due = [
                entry["id"]
                for entry in self.entries(ctx)
                if labels.get(entry["id"]) == "manual" and _named_over(entry)
            ]
        except (OSError, BackupContractError):
            return
        for snapshot_id in reversed(due):
            key = (ctx.endpoint_url, ctx.root.name, snapshot_id)
            if snapshot_id != pushed and key in self._labels_answered:
                continue
            try:
                self._remote_gateway.put_label(ctx, snapshot_id, "manual", authorization)
            except SyncGatewayFailure as failure:
                if failure.code not in _LABEL_REFUSALS:
                    return  # not reached: no use in trying the others, each could wait 15 s
            except BackupServerRefusedSignIn:
                return
            except BackupServerFailed as failure:
                # A 500 is about this one version, such as its damaged stored label. Anything
                # else (no such route, too many requests) would meet the next label too.
                if failure.status != 500:
                    return
                continue  # that one label stays due, the others are asked about
            except (BackupServerAnswer, BackupContractError):
                continue  # no answer about this label: it stays due
            self._labels_answered.add(key)

    def takes_label(self, entry: SnapshotManifest) -> bool:
        """Whether an endpoint's label could say more about this version than its name."""
        return _named_over(entry)

    def adopt_label(self, ctx: BackupContext, entry: SnapshotManifest, kind: str) -> None:
        """Take over what another device recorded: only that a person typed a name which reads
        like a generated one (D-814). Every generated kind is read from the name itself, so no
        word from an endpoint can hide a typed name or let a version be pruned. This device's
        own label stays."""
        if kind != "manual" or not _named_over(entry):
            return
        # Words the display only, and the restore is done: nothing here may undo it.
        try:
            if entry["id"] not in self._labels(ctx):
                self._append_label(ctx, entry["id"], "manual")
        except (OSError, BackupContractError) as error:
            if self._structured_logger is not None:
                self._structured_logger.event(
                    "warning", "backup.label_failed", error_type=type(error).__name__
                )

    def upload(
        self,
        ctx: BackupContext,
        entry: SnapshotManifest,
        authorization: BackupAuthorization,
    ) -> str | None:
        """Upload an already durable local snapshot without holding a save lock."""

        return self._push(ctx, entry, authorization, snapshot_created=False)

    def kinds(self, ctx: HistoryContext, entries: list[SnapshotManifest]) -> list[VersionOrigin]:
        """ "automatic" for a writing backup Quiltor made on its own; every other version is
        "manual", also one Quiltor named for a restore or a sync."""
        try:
            labels = self._labels(ctx)
        except OSError:
            labels = {}  # the labels only word the list, which is the way back (F-N3s3-3)
        return [
            "automatic"
            if _said_kind(labels.get(entry["id"]) or message_kind(entry.get("message", "")))
            == "automatic"
            else "manual"
            for entry in entries
        ]

    def history(self, ctx: HistoryContext, limit: int = _LISTED_VERSIONS) -> list[HistoryEntry]:
        everything = self._entries_to_read(ctx)
        by_id = {entry["id"]: entry for entry in everything}
        labels = self._labels(ctx)
        pruned = self.pruned_parents(ctx)
        listed: list[HistoryEntry] = []
        # Automatic versions have a count of their own, so they never push a kept one out.
        left = {False: limit, True: _LISTED_PERIODIC}
        for entry in reversed(everything):
            periodic = labels.get(entry["id"]) == "periodic"
            if not left[periodic]:
                continue
            left[periodic] -= 1
            item: HistoryEntry = {**_version_line(entry, labels)}
            if item["kind"] == "changes":
                names = self._changed_titles(entry, by_id, pruned)
                if names is not None:
                    item["changes"] = names
            listed.append(item)
        return listed

    def _changed_titles(
        self,
        entry: SnapshotManifest,
        by_id: dict[str, SnapshotManifest],
        pruned: Mapping[str, str],
    ) -> ChangedTitles | None:
        """Chapter and profile titles a snapshot changed against its parent, taken
        from the file names both manifests record. None when the parent is missing
        or unreadable: the client then words the entry without names."""
        parent_id = entry.get("parent", "")
        parent = _surviving(parent_id, by_id, pruned) if parent_id else None
        if parent_id and parent is None:
            return None
        try:
            changes = _manifest_changes(self._manifest_of(entry), self._manifest_of(parent))
        except BackupContractError:
            return None
        chapters, profiles = _changed_names(changes)
        return {"chapters": chapters, "profiles": profiles}

    def diff_inputs(self, ctx: HistoryContext, ref: str, text_only: bool = True) -> DiffInputs:
        """What differs between a version and its parent, or the world as it stands and the last
        version. Only the world as it stands is read here; a blob never changes."""
        entries = self.entries(ctx)
        current: dict[str, bytes] = {}
        read: tuple[str, ...] = ()
        if ref in ("", "WORK", None):
            current = self._collect(ctx, database=not text_only)
            new = {path: hashlib.sha256(payload).hexdigest() for path, payload in current.items()}
            base = self._manifest_of(self._find(entries, "HEAD"))
        else:
            entry = self._find(entries, ref)
            if entry is None:
                raise HistoryRevisionNotFound(params={"operation": "diff"})
            new = _manifest_digests(entry, ctx.root.name)
            parent = None
            if parent_id := entry.get("parent", ""):
                pruned = self.pruned_parents(ctx)
                by_id = {each["id"]: each for each in entries}
                parent = _surviving(parent_id, by_id, pruned)
                # Thinned out with everything before it, or pulled from a device that never
                # sent it: nothing to compare with, and never "all of it is new".
                if parent is None:
                    raise HistoryComparisonUnavailable(params={"operation": "diff"})
            base = self._manifest_of(parent)
            read = tuple(each["id"] for each in (entry, parent) if each)

        return DiffInputs(
            tuple(
                DiffFile(path, base.get(path), new.get(path), current.get(path))
                for path in sorted(set(new) | set(base))
                if (not text_only or path.startswith(TEXT_DIRS)) and base.get(path) != new.get(path)
            ),
            read,
        )

    def render_diff(
        self, ctx: HistoryContext, inputs: DiffInputs, word_diff: bool = True
    ) -> HistoryDiff:
        """The comparison of `inputs`. Needs no lock: it reads blobs only. Texts too long to be
        compared by words are compared by lines, and `mode` says so (T-692). `rough` says that
        what did not change may stand there as changed: finding it took too long."""
        with self._while_kept(ctx, "diff", *inputs.versions):
            return self._compared_files(ctx, inputs, word_diff)

    def _compared_files(
        self, ctx: HistoryContext, inputs: DiffInputs, word_diff: bool
    ) -> HistoryDiff:
        diff, mode = None, "word"
        paths = [file.path for file in inputs.files]
        compare: _Compare = WordComparison(paths)
        if word_diff:
            with contextlib.suppress(TooMuchWork):
                diff = self._rendered(ctx, inputs, compare)
        if diff is None:
            mode, compare = "line", LineComparison(paths)
            diff = self._rendered(ctx, inputs, compare)
        return {"ok": True, "diff": diff, "newFiles": [], "mode": mode, "rough": compare.rough}

    def _rendered(self, ctx: HistoryContext, inputs: DiffInputs, compare: _Compare) -> str:
        files = {file.path: file for file in inputs.files}
        chunks = {path: self._rendered_file(ctx, file, compare) for path, file in files.items()}
        for path in compare.again():
            chunks[path] = self._rendered_file(ctx, files[path], compare) or chunks[path]
        return "\n".join(chunk for chunk in chunks.values() if chunk)

    def _rendered_file(self, ctx: HistoryContext, file: DiffFile, compare: _Compare) -> str:
        old_bytes = self._read_blob(ctx, file.old) if file.old else b""
        new_bytes = file.payload
        if new_bytes is None:
            new_bytes = self._read_blob(ctx, file.new) if file.new else b""
        if old_bytes == new_bytes:
            return ""
        return self._render(file.path, old_bytes, new_bytes, compare)

    def diff(
        self, ctx: HistoryContext, ref: str, text_only: bool = True, word_diff: bool = True
    ) -> HistoryDiff:
        return self.render_diff(ctx, self.diff_inputs(ctx, ref, text_only), word_diff)

    def _render(self, path: str, old_bytes: bytes, new_bytes: bytes, compare: _Compare) -> str:
        header = f"diff --git a/{path} b/{path}"
        try:
            old, new = old_bytes.decode("utf-8"), new_bytes.decode("utf-8")
        except UnicodeDecodeError:
            return f"{header}\nBinary files a/{path} and b/{path} differ"
        body = compare(path, old, new)
        return f"{header}\n{body}" if body else ""

    def gather(
        self,
        ctx: BackupContext,
        entry: Mapping[str, object],
        fetch: Callable[[str], bytes],
    ) -> dict[str, bytes]:
        """Fetch and verify now what `restore` would have to fetch, and write nothing (T-525).

        A file the local history holds with the right checksum is not fetched again. Every
        other one is fetched once and checked against the manifest. Any failure raises before
        anything is written, so a restore handed the result (`fetch=result.__getitem__`) needs
        no network: it reads and checks local and fetched files alike once more.
        """

        validated = validate_manifest(entry, expected_world=ctx.root.name)
        fetched: dict[str, bytes] = {}
        total = 0
        for record in sorted(validated.files, key=lambda item: item.logical_path):
            payload = fetched.get(record.digest)
            if payload is None:
                payload = self._held_blob(ctx, record)
            if payload is None:
                payload = fetched[record.digest] = _fetched_blob(record, fetch)
            total += len(payload)
            if total > MAX_TOTAL_BYTES:
                raise _damaged_content()
        return fetched

    def restore(
        self,
        ctx: BackupContext,
        entry: Mapping[str, object],
        fetch: Callable[[str], bytes] | None = None,
        *,
        prepare: Callable[[Path], None] | None = None,
        guard: Callable[[Path], None] | None = None,
    ) -> RestoreAnswer:
        """Validate an untrusted snapshot, stage its database and put it in place.

        `prepare(staged)` stamps the staged database (schema, revisions, owner) before it
        becomes the world, so both happen in one step. `guard(database)` runs before an existing
        world is written and again under its write lock, and raises to refuse.
        """

        validated = validate_manifest(entry, expected_world=ctx.root.name)
        payloads: dict[str, bytes] = {}
        total = 0
        for record in sorted(validated.files, key=lambda item: item.logical_path):
            payload = self._held_blob(ctx, record)
            if payload is None:
                if fetch is None:
                    raise _damaged_content()
                payload = _fetched_blob(record, fetch)
            total += len(payload)
            if total > MAX_TOTAL_BYTES:
                raise _damaged_content()
            payloads[record.logical_path] = payload

        # Cache only verified bytes, and only after every referenced blob passed.
        # A failed fetch therefore changes neither world state nor local history.
        _make_root(ctx)
        for payload in payloads.values():
            self._write_blob(ctx, payload)

        _install_world(ctx, payloads[DATABASE_NAME], prepare, guard)

        # Record it locally only after the world was written successfully.
        try:
            known = self.entries(ctx)
        except BackupContractError:
            # This machine's index cannot be read: the world is back all the same, and an
            # error now would blame the server for a restore that worked (F-49612601438-6).
            known = None
        if known is not None and not any(
            existing["id"] == validated.identifier for existing in known
        ):
            self._append_entry(ctx, validated.document)
        return {
            "ok": True,
            "restored": validated.identifier,
            "files": len(validated.files),
        }

    def chapter_text_inputs(
        self, ctx: HistoryContext, ref: str, chapter_index: int, filename: str
    ) -> ChapterTextInputs:
        entry = self._resolve(ctx, ref)
        if entry is None and ref not in ("", "WORK", "HEAD", None):
            raise HistoryRevisionNotFound(params={"operation": "chapter_text"})
        path = f"manuscripts/{chapter_index:02d} - {filename}.md"
        return ChapterTextInputs(
            _manifest_digests(entry, ctx.root.name).get(path) if entry else None,
            entry["id"] if entry else "",
        )

    def render_chapter_text(self, ctx: HistoryContext, inputs: ChapterTextInputs) -> ChapterText:
        if inputs.digest is None:
            return {"ok": True, "isNew": True, "text": ""}
        with self._while_kept(ctx, "chapter_text", inputs.version):
            payload = self._read_blob(ctx, inputs.digest)
        text = payload.decode("utf-8", errors="replace")
        text = text.replace("\r\n", "\n").replace("\r", "\n")
        body = text.split("\n\n", 1)[-1].split("\n---\n\n<!-- Notiz", 1)[0]
        return {"ok": True, "isNew": False, "text": body.rstrip("\n")}

    def chapter_version(
        self, ctx: HistoryContext, ref: str, chapter_index: int, filename: str
    ) -> ChapterText:
        return self.render_chapter_text(
            ctx, self.chapter_text_inputs(ctx, ref, chapter_index, filename)
        )

    def _chapter_record(
        self,
        ctx: HistoryContext,
        entry: SnapshotManifest | None,
        chapter_id: str,
    ) -> ChapterRecord:
        if entry is None:
            return _missing_chapter(available=False)
        digest = _manifest_digests(entry, ctx.root.name).get(DATABASE_NAME)
        if digest is None:
            return _missing_chapter(available=False)
        payload = self._read_blob(ctx, digest)
        try:
            with self.world_copy_staging() as folder:
                database_path = Path(folder) / DATABASE_NAME
                database_path.write_bytes(payload)
                database_uri = f"{database_path.resolve().as_uri()}?mode=ro&immutable=1"
                with closing(sqlite3.connect(database_uri, uri=True)) as database:
                    table = database.execute(
                        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='chapters'"
                    ).fetchone()
                    if table is None:
                        return _missing_chapter(available=False)
                    columns = {
                        column[1] for column in database.execute("PRAGMA table_info(chapters)")
                    }
                    has_extra_json = "extra_json" in columns
                    extra_metadata = (
                        ",typeof(extra_json),length(CAST(extra_json AS BLOB))"
                        if has_extra_json
                        else ""
                    )
                    metadata = database.execute(
                        "SELECT typeof(body),length(CAST(body AS BLOB))"  # noqa: S608 - only constant column fragments are joined in
                        + extra_metadata
                        + " FROM chapters WHERE id=?",
                        (chapter_id,),
                    ).fetchone()
                    if metadata is None:
                        return _missing_chapter(available=True)
                    if metadata[0] != "text" or metadata[1] > MAX_TEXT_FILE_BYTES:
                        return _missing_chapter(available=False)
                    if has_extra_json and (
                        metadata[2] != "text" or metadata[3] > _MAX_CHAPTER_EXTRA_BYTES
                    ):
                        return _missing_chapter(available=False)
                    row = database.execute(
                        "SELECT body"  # noqa: S608 - only constant column fragments are joined in
                        + (",extra_json" if has_extra_json else "")
                        + " FROM chapters WHERE id=?",
                        (chapter_id,),
                    ).fetchone()
        except sqlite3.DatabaseError:
            return _missing_chapter(available=False)
        if row is None:
            return _missing_chapter(available=False)
        marks = _historical_text_marks(row[1], row[0]) if has_extra_json else []
        if marks is None:
            return _missing_chapter(available=False)
        return {"available": True, "exists": True, "text": row[0], "marks": marks}

    def _chapter_state(
        self, ctx: HistoryContext, entry: SnapshotManifest, chapter_id: str
    ) -> _ChapterState:
        """{available, exists, digest} of a chapter in one snapshot, cached."""
        key = (entry["id"], chapter_id)
        with self._chapter_states_lock:
            cached = self._chapter_states.get(key)
            if cached is not None:
                self._chapter_states.move_to_end(key)
                return cached
        record = self._chapter_record(ctx, entry, chapter_id)
        state: _ChapterState = {
            "available": record["available"],
            "exists": record["exists"],
            "digest": _chapter_digest(record["text"], record["marks"]) if record["exists"] else "",
        }
        self._remember_chapter_state(key, state)
        return state

    def _remember_chapter_state(self, key: tuple[str, str], state: _ChapterState) -> None:
        with self._chapter_states_lock:
            self._chapter_states[key] = state
            self._chapter_states.move_to_end(key)
            while len(self._chapter_states) > _CHAPTER_STATE_CACHE_SIZE:
                self._chapter_states.popitem(last=False)

    def _parent_chapter_state(
        self,
        ctx: HistoryContext,
        entry: SnapshotManifest,
        entry_state: _ChapterState,
        parent: SnapshotManifest,
        chapter_id: str,
    ) -> _ChapterState:
        """The parent's state, without opening its database when it is the same database.

        Only in one direction: the same database blob means the same chapter. The
        Markdown mirrors are no such proof. They are numbered in tree order, not by
        `position`, so one path cannot stand for one chapter, and they are derived
        files whose failed write is only logged (persistence/adapters/worlds.py), so
        identical mirrors can sit on top of a changed chapter."""
        key = (parent["id"], chapter_id)
        with self._chapter_states_lock:
            cached = self._chapter_states.get(key)
        if cached is not None:
            return self._chapter_state(ctx, parent, chapter_id)
        if entry_state["available"]:
            try:
                database = self._manifest_of(entry).get(DATABASE_NAME)
                same = database is not None and database == self._manifest_of(parent).get(
                    DATABASE_NAME
                )
            except BackupContractError:
                same = False
            if same:
                self._remember_chapter_state(key, entry_state)
                return entry_state
        return self._chapter_state(ctx, parent, chapter_id)

    def chapter_timeline_inputs(
        self, ctx: HistoryContext, limit: int = 20, before: str = ""
    ) -> ChapterTimelineInputs:
        """One page of the index, newest first once rendered. `limit` counts the snapshots read,
        not the ones shown, so a page stays bounded however long the chapter stayed the same."""
        everything = self._entries_to_read(ctx)  # read once per request, not once per lookup
        by_id = {entry["id"]: entry for entry in everything}
        pruned = self.pruned_parents(ctx)
        if before:
            position = {entry["id"]: index for index, entry in enumerate(everything)}
            start = position.get(before)
            if start is None:
                if before not in pruned:
                    raise HistoryRevisionNotFound(params={"operation": "chapter_timeline"})
                # The page it was asked from was thinned out meanwhile: from the next one there.
                older = _surviving(before, by_id, pruned)
                start = position[older["id"]] + 1 if older else 0
        else:
            start = len(everything)
        page = tuple(everything[max(0, start - limit) : start])
        return ChapterTimelineInputs(
            page=page,
            by_id=by_id,
            labels=dict(self._labels(ctx)),
            next=page[0]["id"] if start - limit > 0 and page else None,
            pruned=pruned,
        )

    def render_chapter_timeline(
        self, ctx: HistoryContext, inputs: ChapterTimelineInputs, chapter_id: str
    ) -> ChapterTimeline:
        """The snapshots of the page that changed one chapter. The parent of a snapshot is the
        one it names, never simply the one before it in the index: a restored foreign snapshot
        may name a parent this machine never had. Needs no lock: it reads blobs only."""
        listed: list[ChapterTimelineEntry] = []
        skipped = 0
        for entry in reversed(inputs.page):
            with self._while_kept(ctx, "chapter_timeline", entry["id"], *_read_with(entry, inputs)):
                change = self._chapter_change(ctx, entry, inputs, chapter_id)
            if change == "unchanged":
                skipped += 1
                continue
            if change is None:
                continue
            listed.append({**_version_line(entry, inputs.labels), "change": change})
        return {"ok": True, "entries": listed, "skipped": skipped, "next": inputs.next}

    def chapter_timeline(
        self,
        ctx: HistoryContext,
        chapter_id: str,
        limit: int = 20,
        before: str = "",
    ) -> ChapterTimeline:
        inputs = self.chapter_timeline_inputs(ctx, limit, before)
        return self.render_chapter_timeline(ctx, inputs, chapter_id)

    def _chapter_change(
        self,
        ctx: HistoryContext,
        entry: SnapshotManifest,
        inputs: ChapterTimelineInputs,
        chapter_id: str,
    ) -> ChapterChange | Literal["unchanged"] | None:
        """created, edited, deleted, unknown, unchanged -- or None when the chapter is
        in neither the snapshot nor its parent."""
        state = self._chapter_state(ctx, entry, chapter_id)
        if not state["available"]:
            return "unknown"
        parent_id = entry.get("parent", "")
        if not parent_id:
            return "created" if state["exists"] else None
        parent = _surviving(parent_id, inputs.by_id, inputs.pruned)
        if parent is None:
            return "unknown"
        previous = self._parent_chapter_state(ctx, entry, state, parent, chapter_id)
        if not previous["available"]:
            return "unknown"
        if state["exists"] and previous["exists"]:
            return "edited" if state["digest"] != previous["digest"] else "unchanged"
        if state["exists"]:
            return "created"
        if previous["exists"]:
            return "deleted"
        return None

    def chapter_comparison_inputs(self, ctx: HistoryContext, ref: str) -> ChapterComparisonInputs:
        entries = self.entries(ctx)
        entry = self._find(entries, ref)
        if entry is None:
            raise HistoryRevisionNotFound(params={"operation": "chapter_comparison"})
        parent_ref = entry.get("parent", "")
        by_id = {each["id"]: each for each in entries}
        parent = _surviving(parent_ref, by_id, self.pruned_parents(ctx)) if parent_ref else None
        return ChapterComparisonInputs(entry, parent, has_parent=bool(parent_ref))

    def render_chapter_comparison(
        self, ctx: HistoryContext, inputs: ChapterComparisonInputs, chapter_id: str
    ) -> ChapterComparison:
        read = [each["id"] for each in (inputs.entry, inputs.parent) if each]
        with self._while_kept(ctx, "chapter_comparison", *read):
            selected = self._chapter_record(ctx, inputs.entry, chapter_id)
            if not inputs.has_parent:
                previous = _missing_chapter(available=True)
            else:
                previous = self._chapter_record(ctx, inputs.parent, chapter_id)
        return {"ok": True, "selected": selected, "previous": previous}

    def chapter_comparison(
        self,
        ctx: HistoryContext,
        ref: str,
        chapter_id: str,
    ) -> ChapterComparison:
        inputs = self.chapter_comparison_inputs(ctx, ref)
        return self.render_chapter_comparison(ctx, inputs, chapter_id)
