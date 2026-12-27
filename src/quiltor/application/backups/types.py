"""Values crossing backup application boundaries."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Literal, NotRequired, TypedDict

#: "automatic" for a backup Quiltor made on its own while the author wrote.
VersionOrigin = Literal["automatic", "manual"]


@dataclass(frozen=True)
class WorldBackupContext:
    root: Path
    database: Path
    manuscripts: Path
    profiles: Path
    endpoint_url: str = ""
    title: str = ""


@dataclass(frozen=True)
class BackupAuthorization:
    """A bearer capability bound to one configured endpoint identity."""

    endpoint: str
    bearer_token: str = ""


@dataclass(frozen=True, slots=True)
class CopyCheck:
    """How a copy of a world is. `reason` names the step that failed, never any content."""

    health: Literal["ok", "damaged", "unknown"]
    reason: str = ""
    error: BaseException | None = None

    def log_fields(self) -> dict[str, object]:
        if self.error is None:
            return {"reason": self.reason}
        return {
            "reason": self.reason,
            "error_type": type(self.error).__name__,
            "sqlite_code": getattr(self.error, "sqlite_errorcode", None),
        }


class RestoreAnswer(TypedDict):
    """What a restore answers, in every way of restoring. A local backup answers `ok` alone, a
    version adds `restored` and `files` (contracts/application-api/history), and the server
    `created` and `title` as well."""

    ok: Literal[True]
    restored: NotRequired[str]
    files: NotRequired[int]
    created: NotRequired[str]
    title: NotRequired[str]
    warnings: NotRequired[list[Literal["backup.mirror_failed"]]]


@dataclass(frozen=True)
class RestoreRequest:
    """A restore asked for with the client's key (T-446). `answer` carries no text or title."""

    key: str
    what: str
    answer: RestoreAnswer
    # The world was a preview, and becoming a real one is part of this request.
    promote: bool = False


@dataclass(frozen=True)
class RestoreReceipt:
    what: str
    answer: RestoreAnswer
    promote: bool = False


@dataclass(frozen=True)
class RestoreLookup:
    """A receipt and the revisions beside it, of one moment; None where nothing is readable."""

    receipt: RestoreReceipt | None
    revisions: dict[str, int] | None


class LocalBackup(TypedDict):
    """An automatic backup file of a world."""

    name: str
    created: str
    size: int


class StorageLocation(TypedDict):
    databasePath: str
    backupDirectory: str
    lastSuccessfulBackup: str | None
    scope: Literal["application-host"]
    canOpenFolder: Literal[False]
    intervalSeconds: int
    keep: int


class BackupStatus(TypedDict):
    """What changed since the last version, and when one last reached the server."""

    ok: Literal[True]
    endpoint: str
    lastSuccessfulTransfer: str | None
    transferredSnapshotId: str | None
    changes: list[str]
    changeCount: int
    suggestedMessage: str


class BackupResult(TypedDict):
    """The answer to a backup. `created` is whether this request wrote a version."""

    ok: Literal[True]
    created: bool
    log: list[str]
    status: BackupStatus
    warnings: NotRequired[list[str]]


class RemoteWorld(TypedDict):
    """A world the backup server holds versions of, passed on as the server sent it."""

    id: str
    title: str
    updated: str
    snapshots: int


class LoginStatus(TypedDict):
    endpoint: str
    signedIn: bool
    account: str
    email: str
    name: str
    issuer: str
    scope: str
    # None while the issuer has not been asked yet.
    issuerReachable: bool | None


class VersionSource(TypedDict):
    id: str
    created: str
    message: str
    kind: VersionOrigin


class ServerVersion(TypedDict):
    id: str
    created: str
    title: str


class ServerSource(TypedDict):
    endpoint: str
    available: bool
    snapshots: list[ServerVersion]


class DamagedWorldSources(TypedDict):
    """What a damaged world can be restored from
    (contracts/application-api/damaged-world-sources)."""

    ok: Literal[True]
    title: str
    versions: list[VersionSource]
    historyAvailable: bool
    local: list[LocalBackup]
    remote: NotRequired[ServerSource]


class RemoteAccount(TypedDict):
    """The account at the backup server, which may send more fields than these."""

    accountId: str
    access: Literal["read-write", "read-only"]
    usedBytes: int
    limitBytes: int | None
    deleteAfter: str | None


__all__ = [
    "BackupAuthorization",
    "BackupResult",
    "BackupStatus",
    "CopyCheck",
    "DamagedWorldSources",
    "LocalBackup",
    "LoginStatus",
    "RemoteAccount",
    "RemoteWorld",
    "RestoreAnswer",
    "RestoreLookup",
    "RestoreReceipt",
    "RestoreRequest",
    "ServerSource",
    "ServerVersion",
    "StorageLocation",
    "VersionOrigin",
    "VersionSource",
    "WorldBackupContext",
]
