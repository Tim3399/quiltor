"""Values crossing backup application boundaries."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal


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


__all__ = ["BackupAuthorization", "CopyCheck", "WorldBackupContext"]
