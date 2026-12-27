"""Object adapters for the remote-backup and login function modules."""

from __future__ import annotations

import http.client
import time
from collections.abc import Callable, Mapping
from typing import TypeVar

from quiltor.application.backup_manifest import BackupContractError, SnapshotManifest, SyncHead
from quiltor.application.backups import BackupAuthorization, WorldBackupContext
from quiltor.application.backups.errors import (
    BackupServerAnswer,
    BackupServerFailed,
    BackupServerRefusedSignIn,
    BackupSignOutFailed,
)
from quiltor.application.backups.types import LoginStatus, RemoteAccount, RemoteWorld
from quiltor.application.capabilities import Feature, FeatureAvailability
from quiltor.application.observability import Metrics, StructuredLogger
from quiltor.infrastructure.backup import remote
from quiltor.infrastructure.backup.login import BackupLoginRuntime
from quiltor.infrastructure.platform.ports import CredentialVaultError

T = TypeVar("T")


class HttpRemoteBackupGateway:
    def __init__(
        self,
        default_endpoint: str | Callable[[], str],
        capabilities: FeatureAvailability,
        *,
        structured_logger: StructuredLogger | None = None,
        metrics: Metrics | None = None,
    ) -> None:
        self._default_endpoint = default_endpoint
        self._capabilities = capabilities
        self._structured_logger = structured_logger
        self._metrics = metrics

    def _require_remote_backup(self) -> None:
        if not self._capabilities.is_available(Feature.REMOTE_BACKUP):
            raise PermissionError("Remote backup is unavailable in this runtime.")

    def default_endpoint(self) -> str:
        configured = (
            self._default_endpoint() if callable(self._default_endpoint) else self._default_endpoint
        )
        return remote.canonical_endpoint(configured) if configured else ""

    def _request(self, operation: str, call: Callable[[], T]) -> T:
        """Observe only bounded operation names, never endpoints or credentials."""

        started = time.monotonic()
        try:
            result = call()
        except Exception as exc:
            if self._metrics is not None:
                self._metrics.increment(
                    "backup_remote_requests_total",
                    operation=operation,
                    outcome="failure",
                    error_type=type(exc).__name__,
                )
            if self._structured_logger is not None:
                self._structured_logger.event(
                    "warning",
                    "backup.remote_request_failed",
                    operation=operation,
                    error_type=type(exc).__name__,
                )
            if isinstance(exc, BackupServerRefusedSignIn):
                raise
            if isinstance(
                exc, (BackupServerAnswer, BackupContractError, http.client.HTTPException)
            ):
                # The server refused, answered in a shape we do not accept, or broke off: its
                # fault, not a defect here, and the author may try again later (T-537). A defect
                # of ours (TypeError, RecursionError, ...) passes on untouched (F-537-5).
                failed = BackupServerFailed(params={"operation": operation})
                failed.status = getattr(exc, "status", None)
                raise failed from exc
            raise
        else:
            if self._metrics is not None:
                self._metrics.increment(
                    "backup_remote_requests_total",
                    operation=operation,
                    outcome="success",
                )
            return result
        finally:
            if self._metrics is not None:
                self._metrics.observe(
                    "backup_remote_request_duration_seconds",
                    time.monotonic() - started,
                    operation=operation,
                )

    def push(
        self,
        context: WorldBackupContext,
        entry: Mapping[str, object],
        read_blob,
        authorization: BackupAuthorization,
    ) -> None:
        self._require_remote_backup()
        self._request("push", lambda: remote.push(context, entry, read_blob, authorization))

    def put_label(
        self,
        context: WorldBackupContext,
        snapshot_id: str,
        kind: str,
        authorization: BackupAuthorization,
    ) -> None:
        self._require_remote_backup()
        self._request("label", lambda: remote.put_label(context, snapshot_id, kind, authorization))

    def label(
        self,
        context: WorldBackupContext,
        snapshot_id: str,
        authorization: BackupAuthorization,
    ) -> str:
        self._require_remote_backup()
        return self._request("label", lambda: remote.label(context, snapshot_id, authorization))

    def worlds(self, endpoint: str, authorization: BackupAuthorization) -> list[RemoteWorld]:
        self._require_remote_backup()
        return self._request("worlds", lambda: remote.worlds(endpoint, authorization))

    def snapshots(
        self, context: WorldBackupContext, authorization: BackupAuthorization
    ) -> list[SnapshotManifest]:
        self._require_remote_backup()
        return self._request("snapshots", lambda: remote.snapshots(context, authorization))

    def fetch_blob(
        self,
        context: WorldBackupContext,
        digest: str,
        authorization: BackupAuthorization,
    ) -> bytes:
        self._require_remote_backup()
        return self._request(
            "fetch_blob", lambda: remote.fetch_blob(context, digest, authorization)
        )

    def account(self, endpoint: str, authorization: BackupAuthorization) -> RemoteAccount:
        self._require_remote_backup()
        return self._request("account", lambda: remote.account(endpoint, authorization))

    def sync_head(
        self, context: WorldBackupContext, authorization: BackupAuthorization
    ) -> SyncHead:
        self._require_remote_backup()
        return self._request("sync_head", lambda: remote.sync_head(context, authorization))

    def compare_and_set_head(
        self,
        context: WorldBackupContext,
        expected_generation: int,
        snapshot_id: str,
        authorization: BackupAuthorization,
    ) -> SyncHead:
        self._require_remote_backup()
        return self._request(
            "compare_and_set_head",
            lambda: remote.compare_and_set_head(
                context, expected_generation, snapshot_id, authorization
            ),
        )


class OidcBackupLoginGateway:
    def __init__(self, runtime: BackupLoginRuntime) -> None:
        self._runtime = runtime

    def status(self, endpoint: str) -> LoginStatus:
        return self._runtime.status(endpoint)

    def begin(self, endpoint: str, redirect_uri: str, ui_locale: str | None = None) -> str:
        return self._runtime.begin(endpoint, redirect_uri, ui_locale)

    def sign_out(self, endpoint: str) -> None:
        try:
            self._runtime.sign_out(endpoint)
        except (OSError, CredentialVaultError) as error:
            raise BackupSignOutFailed() from error

    def complete(self, code: str, state: str, redirect_uri: str) -> None:
        self._runtime.complete(code, state, redirect_uri)

    def access_token(self, endpoint: str, *, retry_now: bool = False) -> str:
        return self._runtime.access_token(endpoint, retry_now=retry_now)


__all__ = ["HttpRemoteBackupGateway", "OidcBackupLoginGateway"]
