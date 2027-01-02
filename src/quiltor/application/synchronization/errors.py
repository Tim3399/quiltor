"""Stable failures for manual cloud synchronization."""

from __future__ import annotations

from quiltor.application.errors import (
    ApplicationConflict,
    InvalidApplicationInput,
    SyncGatewayFailure,
)


class SyncRequestInvalid(InvalidApplicationInput):
    code = "sync.request_invalid"


class SyncTargetInvalid(InvalidApplicationInput):
    """The sync target address is not an HTTPS (or loopback HTTP) endpoint."""

    code = "sync.target_invalid"


class SyncConflict(ApplicationConflict):
    code = "sync.conflict"


__all__ = ["SyncConflict", "SyncGatewayFailure", "SyncRequestInvalid", "SyncTargetInvalid"]
