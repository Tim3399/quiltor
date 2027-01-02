"""Stable application failures for backup operations."""

from quiltor.application.backups.types import RestoreReceipt
from quiltor.application.errors import (
    ApplicationConflict,
    ApplicationForbidden,
    ApplicationGatewayError,
    ApplicationNotFound,
    ApplicationUnavailable,
    InvalidApplicationInput,
)


class BackupRequestInvalid(InvalidApplicationInput):
    code = "backup.request_invalid"


class BackupEndpointNotConfigured(ApplicationConflict):
    code = "backup.endpoint_not_configured"
    retryable = False


class BackupAuthorizationUnavailable(ApplicationForbidden):
    code = "backup.authorization_unavailable"


class BackupGatewayError(ApplicationGatewayError):
    code = "backup.gateway_failed"


class BackupServerFailed(BackupGatewayError):
    """A gateway failure the backup server's own answer caused, as the gateway saw it. A sync
    route answers it with sync.unavailable; other gateway failures keep their code (F-537-4).
    `status` is the HTTP status of a refusal."""

    status: int | None = None


class BackupServerAnswer(RuntimeError):
    """The backup server answered, but not with something usable: a refusal without its own
    code, an answer too large, or one of the wrong shape. Its fault, not a defect here: the
    gateway turns it into a BackupGatewayError (T-537). `status` is that of a refusal."""

    status: int | None = None


class BackupServerRefusedSignIn(BackupServerAnswer):
    """The backup server answered 401 or 403 without a code of its own: the sign-in it holds
    is not accepted. Not a gateway failure: the routes ask the author to sign in again."""


class BackupSignOutFailed(ApplicationUnavailable):
    """The stored login could not be removed, so it still counts."""

    code = "backup.sign_out_failed"


class BackupSnapshotNotFound(ApplicationNotFound):
    code = "backup.snapshot_not_found"


class BackupRestoreFailed(InvalidApplicationInput):
    code = "backup.restore_failed"


class BackupFileUnusable(BackupRestoreFailed, ValueError):
    """The chosen local backup cannot be restored: a name that is none, a file that is no
    database, fails its check, or holds no world. The author's choice, not a defect (N1)."""


class RestoreTargetChanged(ApplicationConflict):
    """The world changed, or appeared, between being kept as a version and being restored."""

    code = "backup.restore_target_changed"


class ConflictingRestoreRequest(ApplicationConflict):
    """The same request key was used to restore something else."""

    code = "backup.conflicting_request"
    retryable = False


class RestoreAlreadyDone(Exception):
    """Another process has just answered this very request. Never leaves the use case."""

    def __init__(self, receipt: RestoreReceipt) -> None:
        super().__init__("This restore has been done already.")
        self.receipt = receipt


__all__ = [
    "BackupAuthorizationUnavailable",
    "BackupEndpointNotConfigured",
    "BackupGatewayError",
    "BackupRequestInvalid",
    "BackupRestoreFailed",
    "BackupSignOutFailed",
    "BackupSnapshotNotFound",
    "ConflictingRestoreRequest",
    "RestoreAlreadyDone",
    "RestoreTargetChanged",
]
