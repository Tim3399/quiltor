"""Stable JSON error envelopes for the HTTP delivery boundary."""

from __future__ import annotations

import errno
import sqlite3
from collections.abc import Mapping
from dataclasses import dataclass, field, replace
from typing import Any

from quiltor.application import (
    ApplicationConflict,
    ApplicationError,
    ApplicationForbidden,
    ApplicationGatewayError,
    ApplicationNotFound,
    ApplicationNotSupported,
    ApplicationUnavailable,
    PdfExportUnavailable,
    RevisionConflict,
    WorldDamaged,
)
from quiltor.application.errors import is_drive_gone
from quiltor.modules.assistant.usage_meter import UsageRefused

_STATUS_CODES = {
    400: "request.invalid",
    401: "auth.unauthenticated",
    403: "request.forbidden",
    404: "request.not_found",
    405: "request.method_not_allowed",
    409: "application.conflict",
    413: "request.payload_too_large",
    428: "request.precondition_required",
    429: "request.rate_limited",
    500: "application.internal_error",
    501: "application.not_supported",
    502: "application.gateway_failed",
    503: "application.unavailable",
    504: "application.gateway_timeout",
}


@dataclass(frozen=True, slots=True)
class HttpError:
    status: int
    code: str
    params: Mapping[str, Any]
    retryable: bool
    # Facts for the operator's log line only -- raw sqlite and errno codes. They never
    # reach the response body, which payload() builds without them.
    log_fields: Mapping[str, Any] = field(default_factory=dict, compare=False)

    def payload(self) -> dict[str, Any]:
        error: dict[str, Any] = {
            "code": self.code,
            "retryable": self.retryable,
        }
        if self.params:
            error["params"] = dict(self.params)
        return {"ok": False, "error": error}


def for_status(
    status: int,
    *,
    code: str = "",
    params: Mapping[str, Any] | None = None,
    retryable: bool | None = None,
) -> HttpError:
    selected_status = int(status)
    return HttpError(
        selected_status,
        code or _STATUS_CODES.get(selected_status, "application.failed"),
        dict(params or {}),
        selected_status in {409, 429, 500, 502, 503, 504} if retryable is None else retryable,
    )


def _storage_log_fields(error: Exception) -> dict[str, Any]:
    """The raw sqlite and errno codes behind a storage failure, for the log line."""

    fields: dict[str, Any] = {}
    if isinstance(error, sqlite3.Error):
        code = getattr(error, "sqlite_errorcode", None)
        name = getattr(error, "sqlite_errorname", None)
        if isinstance(code, int):
            fields["sqlite_code"] = code
        if isinstance(name, str):
            fields["sqlite_name"] = name
    if isinstance(error, OSError) and isinstance(error.errno, int):
        fields["errno"] = error.errno
        name = errno.errorcode.get(error.errno)
        if name:
            fields["errno_name"] = name
    return fields


def is_own_refusal(error: Exception) -> bool:
    """Whether Quiltor itself said "you may not", rather than the operating system (T-518).

    Both are a PermissionError. Quiltor raises its own with a text only; what the system
    refuses carries an errno and says nothing about the person's rights in Quiltor.
    """

    return isinstance(error, PermissionError) and error.errno is None


# A disk that failed a read or write, a network file whose handle went stale, and a process
# out of file handles: states of the machine a retry can outlast, no defect (D-674).
_UNAVAILABLE_ERRNOS = frozenset({errno.EIO, errno.ESTALE, errno.EMFILE, errno.ENFILE})


def is_storage_state(error: Exception, response: HttpError) -> bool:
    """A 503 storage answer whose cause is no defect, so no `http.unhandled` line (T-547).

    A refusal of the system (T-545) and a file SQLite could not open, which may be a wrong
    path, keep their line.
    """

    if response.status != 503 or not response.code.startswith("storage."):
        return False
    if is_drive_gone(error):
        # Windows hands some of these on as a PermissionError (21 maps to EACCES).
        return True
    if isinstance(error, PermissionError):
        return False
    return not (
        isinstance(error, sqlite3.Error)
        and getattr(error, "sqlite_errorcode", 0) & 0xFF == sqlite3.SQLITE_CANTOPEN
    )


def _is_socket_code(error: OSError) -> bool:
    """A Winsock code, which says nothing about a disk (F-547-7).

    CPython turns WSAEMFILE (10024) into EMFILE through `winerror`, and on Windows
    errno.ESTALE itself is WSAESTALE (10070).
    """

    number = error.errno
    return _is_network_failure(error) or (isinstance(number, int) and 10000 <= number < 12000)


def _is_network_failure(error: Exception) -> bool:
    # The Winsock codes. 10013 (a firewall) has the errno and the type of a refused file.
    winerror = getattr(error, "winerror", None)
    return isinstance(winerror, int) and 10000 <= winerror < 12000


def from_exception(error: Exception, *, held: bool = False) -> HttpError:
    """`held`: the host found another program holding the file the system refused."""

    response = for_status(503, code="storage.locked") if held else _from_exception(error)
    socket = isinstance(error, OSError) and _is_socket_code(error)
    if response.status in {500, 503} and not socket:
        fields = _storage_log_fields(error)
        if fields:
            return replace(response, log_fields={"code": response.code, **fields})
    return response


def _from_exception(error: Exception) -> HttpError:
    if isinstance(error, UsageRefused):
        # A usage limit (T-584): 429 quota or budget, 403 blocked, 503 limits unavailable.
        # Waiting does not help before resetAt, so none of them is retryable.
        return for_status(error.http_status, code=error.code, params=error.params, retryable=False)
    if isinstance(error, ApplicationError):
        status = 400
        if isinstance(error, WorldDamaged):
            status = 500
        elif isinstance(error, (RevisionConflict, ApplicationConflict)):
            status = 409
        elif isinstance(error, ApplicationGatewayError):
            status = 502
        elif isinstance(error, (PdfExportUnavailable, ApplicationNotSupported)):
            status = 501
        elif isinstance(error, ApplicationNotFound):
            status = 404
        elif isinstance(error, ApplicationForbidden):
            status = 403
        elif isinstance(error, ApplicationUnavailable):
            status = 503
        return for_status(
            status,
            code=error.code,
            params=error.params,
            retryable=error.retryable,
        )
    if isinstance(error, sqlite3.Error):
        primary_code = getattr(error, "sqlite_errorcode", 0) & 0xFF
        if primary_code == sqlite3.SQLITE_READONLY:
            return for_status(503, code="storage.read_only")
        if primary_code == sqlite3.SQLITE_FULL:
            return for_status(503, code="storage.full")
        if primary_code in {sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED}:
            return for_status(503, code="storage.locked")
        # The disk could not be read or written, or a file not opened: a drive that is gone
        # for now (D-674). A short read is a file cut off, its own fault: no storage code.
        full_code = getattr(error, "sqlite_errorcode", 0)
        if (
            primary_code in {sqlite3.SQLITE_IOERR, sqlite3.SQLITE_CANTOPEN}
            and full_code != sqlite3.SQLITE_IOERR_SHORT_READ
        ):
            return for_status(503, code="storage.unavailable")
    if is_drive_gone(error):
        # Before the errno: Windows hands a lost drive on as EINVAL, ENOENT or EACCES (T-547).
        return for_status(503, code="storage.unavailable")
    if isinstance(error, OSError):
        if error.errno in _UNAVAILABLE_ERRNOS and not _is_socket_code(error):
            return for_status(503, code="storage.unavailable")
        if error.errno == errno.ENOSPC:
            return for_status(503, code="storage.full")
        if error.errno == errno.EROFS:
            return for_status(503, code="storage.read_only")
        if error.errno == errno.EBUSY:
            return for_status(503, code="storage.locked")
    if is_own_refusal(error):
        return for_status(403)
    if isinstance(error, PermissionError):
        if _is_network_failure(error):
            return for_status(500)
        # The system refused a file. Never a 403: the client keeps no draft then (T-518).
        # 32 and 33: another program holds the file open, so a retry can help.
        held = getattr(error, "winerror", None) in {32, 33}
        return for_status(503, code="storage.locked" if held else "storage.read_only")
    if isinstance(error, FileNotFoundError):
        return for_status(404)
    if isinstance(error, TimeoutError):
        return for_status(504)
    if isinstance(error, NotImplementedError):
        return for_status(501)
    return for_status(500)


def normalize_payload(payload: Any, status: int) -> Any:
    """Normalize every failed HTTP payload to structured-error v1.

    Domain response data may remain beside ``error`` (for example a capability
    status), but legacy translated prose and duplicate code fields are removed.
    """

    if not isinstance(payload, Mapping) or payload.get("ok") is not False:
        return payload
    current = payload.get("error")
    if (
        isinstance(current, Mapping)
        and isinstance(current.get("code"), str)
        and isinstance(current.get("retryable"), bool)
    ):
        error = {
            "code": current["code"],
            "retryable": current["retryable"],
        }
        if isinstance(current.get("params"), Mapping):
            error["params"] = dict(current["params"])
        retained = {
            key: value
            for key, value in payload.items()
            if key not in {"fehler", "grund", "code", "errorType", "error"}
        }
        return {**retained, "error": error}
    fallback = for_status(status)
    code = payload.get("code") or payload.get("errorType") or fallback.code
    retained = {
        key: value
        for key, value in payload.items()
        if key not in {"fehler", "grund", "code", "errorType", "error"}
    }
    return {
        **retained,
        "error": {
            "code": str(code),
            "retryable": fallback.retryable,
        },
    }


def normalize_response(payload: Any, status: int) -> tuple[Any, int]:
    """Normalize an envelope and fail closed when an error claims HTTP success."""

    selected_status = int(status)
    if isinstance(payload, Mapping) and payload.get("ok") is False and selected_status < 400:
        invalid = for_status(
            500,
            code="application.invalid_error_status",
            retryable=True,
        )
        return invalid.payload(), invalid.status
    return normalize_payload(payload, selected_status), selected_status


__all__ = [
    "HttpError",
    "for_status",
    "from_exception",
    "is_own_refusal",
    "is_storage_state",
    "normalize_payload",
    "normalize_response",
]
