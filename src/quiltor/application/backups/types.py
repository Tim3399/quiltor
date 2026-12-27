"""Values crossing backup application boundaries."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal, TypedDict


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

    def log_fields(self) -> dict[str, Any]:
        if self.error is None:
            return {"reason": self.reason}
        return {
            "reason": self.reason,
            "error_type": type(self.error).__name__,
            "sqlite_code": getattr(self.error, "sqlite_errorcode", None),
        }


@dataclass(frozen=True)
class RestoreRequest:
    """A restore asked for with the client's key (T-446). `answer` carries no text or title."""

    key: str
    what: str
    answer: Mapping[str, Any]
    # The world was a preview, and becoming a real one is part of this request.
    promote: bool = False


@dataclass(frozen=True)
class RestoreReceipt:
    what: str
    answer: Mapping[str, Any]
    promote: bool = False


@dataclass(frozen=True)
class RestoreLookup:
    """A receipt and the revisions beside it, of one moment; None where nothing is readable."""

    receipt: RestoreReceipt | None
    revisions: dict[str, int] | None


class RemoteAccount(TypedDict):
    """The account at the backup server, which may send more fields than these."""

    accountId: str
    access: Literal["read-write", "read-only"]
    usedBytes: int
    limitBytes: int | None
    deleteAfter: str | None


__all__ = [
    "BackupAuthorization",
    "CopyCheck",
    "RemoteAccount",
    "RestoreLookup",
    "RestoreReceipt",
    "RestoreRequest",
    "WorldBackupContext",
]
