"""The structured log schema: which events exist and which fields each may carry.

A log line is read by an operator looking for a cause, and it must never carry what
an author wrote. Both are decided here, once: an event registered in EVENTS writes
only its listed fields, and every field passes the rule in FIELD_RULES on the way
out. A request value reaches the log only through one of those rules.

Events that predate the schema are listed in LEGACY_EVENTS and keep their old
lines. A new event must be registered here; tests/python/test_server_logging.py
fails for any `logger.event(` literal under src/ that is in neither table.
"""

from __future__ import annotations

import base64
import re
import secrets
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Any

from quiltor.infrastructure.persistence.sqlite.world_catalog import WORLD_ID_RE

INVALID = "<invalid>"
MAX_STRING = 256
MAX_TRACEBACK = 8 * 1024

_REQUEST_ID_RE = re.compile(r"[A-Za-z0-9._-]{8,64}")
# Same pattern as the `code` of contracts/application-api/structured-error/v1.
_CODE_RE = re.compile(r"[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*")
_SUB_RE = re.compile(r"[A-Za-z0-9._:@-]+")
_ROUTE_RE = re.compile(r"[A-Za-z0-9/_.-]+")
_IDENTIFIER_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_.]*")
_METHODS = frozenset({"GET", "PUT", "POST", "HEAD", "other"})
_LEVELS = frozenset({"debug", "info", "warning", "error"})


def _integer(value: Any) -> int | None:
    return value if type(value) is int else None


def _boolean(value: Any) -> bool | None:
    return value if type(value) is bool else None


def _text(limit: int = MAX_STRING) -> Callable[[Any], str | None]:
    def rule(value: Any) -> str | None:
        return value[:limit] if type(value) is str else None

    return rule


def _matching(pattern: re.Pattern[str], limit: int) -> Callable[[Any], str | None]:
    def rule(value: Any) -> str | None:
        if type(value) is not str or len(value) > limit or not pattern.fullmatch(value):
            return None
        return value

    return rule


def _code(value: Any) -> str:
    if type(value) is str and len(value) <= 128 and _CODE_RE.fullmatch(value):
        return value
    return "invalid_code"


def _sub(value: Any) -> str | None:
    if type(value) is not str:
        return None
    shortened = value[:64]
    return shortened if _SUB_RE.fullmatch(shortened) else None


def _world_id(value: Any) -> str | None:
    return value if type(value) is str and WORLD_ID_RE.fullmatch(value) else None


def _method(value: Any) -> str | None:
    return value if value in _METHODS else None


def _level(value: Any) -> str | None:
    return value if value in _LEVELS else None


FIELD_RULES: dict[str, Callable[[Any], Any | None]] = {
    "request_id": _matching(_REQUEST_ID_RE, 64),
    "request_id_rejected": _boolean,
    "method": _method,
    "route": _matching(_ROUTE_RE, 128),
    "status": _integer,
    "code": _code,
    "duration_ms": _integer,
    "bytes_in": _integer,
    "bytes_out": _integer,
    "sub": _sub,
    "world_id": _world_id,
    "world_id_invalid": _boolean,
    "message": _text(),
    "reason": _matching(_IDENTIFIER_RE, 128),
    "field": _matching(re.compile(r"(/[A-Za-z0-9_]+)+"), 128),
    "document": _matching(_IDENTIFIER_RE, 128),
    "expected": _integer,
    "actual": _integer,
    "error_type": _matching(_IDENTIFIER_RE, 128),
    # A name the code chose (push, worlds, fetch_blob, ...), never an endpoint or a world.
    "operation": _matching(_IDENTIFIER_RE, 64),
    # A folder of a world's text mirrors, and how many of its files a line is about.
    "folder": _matching(_IDENTIFIER_RE, 64),
    "count": _integer,
    "traceback": _text(MAX_TRACEBACK),
    "sqlite_code": _integer,
    "sqlite_name": _matching(_IDENTIFIER_RE, 128),
    "errno": _integer,
    "errno_name": _matching(_IDENTIFIER_RE, 128),
    "category": _matching(_IDENTIFIER_RE, 64),
    "exit_code": _integer,
    "log_level": _level,
    "file": _text(),
    "transfer_encoding_present": _boolean,
    "roles_claim_present": _boolean,
    # An assistant job's id, a random hex string (T-453).
    "job_id": _matching(_REQUEST_ID_RE, 64),
    "removed": _integer,
    "failed": _integer,
    # The name of an environment variable, never its value (T-584).
    "variable": _matching(re.compile(r"[A-Z][A-Z0-9_]*"), 64),
}

_REQUEST = frozenset({"request_id", "method", "route"})
_WHO = frozenset({"sub", "world_id"})

EVENTS: dict[str, frozenset[str]] = {
    "http.access": _REQUEST
    | _WHO
    | {"status", "duration_ms", "bytes_in", "bytes_out", "request_id_rejected"},
    "http.error": _REQUEST | _WHO | {"status", "code", "message"},
    "http.unhandled": _REQUEST
    | {
        "status",
        "error_type",
        "message",
        "traceback",
        "reason",
        "transfer_encoding_present",
    },
    "document.save_rejected": frozenset(
        {"request_id", "document", "code", "reason", "field", "expected", "actual"}
    ),
    "document.save_conflict": frozenset({"request_id", "document", "expected", "actual"}),
    "world.resolve_failed": frozenset({"request_id", "world_id", "world_id_invalid", "reason"}),
    # A check or a read that found a world's file broken: the step that found it and the
    # error's type, never what the world holds (T-439).
    # A command on a world whose file another program holds; answered 503 (T-522).
    "world.command_held": frozenset({"request_id", "world_id", "operation"}),
    "world.damaged": frozenset({"request_id", "world_id", "reason", "error_type", "sqlite_code"}),
    # A damaged world's history could not be listed and was left out of its recovery list;
    # its backups stay listed (D-CI-49612601438-1).
    "backup.damaged_history_skipped": frozenset({"request_id", "world_id", "reason"}),
    # The copies of a world cannot be checked, so damage would go unseen. Once per start.
    "backup.check_failed": frozenset(
        {"request_id", "world_id", "reason", "error_type", "sqlite_code"}
    ),
    # An old backup could not be removed and stays for the next rotation; one line per backup
    # made, however many stayed (T-518). Never which file.
    "backup.rotation_failed": frozenset(
        {"request_id", "world_id", "error_type", "errno", "errno_name"}
    ),
    # The file of the backup logins could not be understood and was put aside for a new login
    # (D-639). Nothing about the file or the servers in it.
    "backup.login_store_set_aside": frozenset({"request_id"}),
    # Another Quiltor process held the backup logins for longer than a renewal or a sign-out
    # waits; the person is told to try again, nobody is signed out (T-529). Nothing else.
    "backup.login_busy": frozenset({"request_id"}),
    # A login succeeded but could not be stored yet for that reason; this process keeps it and
    # stores it with its next renewal or when it ends (T-529). Never the server or the token.
    "backup.login_not_stored_yet": frozenset({"request_id"}),
    "storage.failed": frozenset(
        {"request_id", "code", "sqlite_code", "sqlite_name", "errno", "errno_name"}
    ),
    # routes/documents.py, when the PDF renderer fails: a category the renderer chose and
    # its exit code. Never its stderr, which can carry the render URL and its token.
    "pdf.render_failed": frozenset({"request_id", "category", "exit_code"}),
    # Every host, at every start with QUILTOR_PDF_SANDBOX=off.
    "pdf.sandbox_disabled": frozenset(),
    "logging.configured": frozenset({"log_level", "file"}),
    "install.forbidden_hosted": frozenset({"request_id", "route"}),
    "sync.forbidden_hosted": frozenset({"request_id", "route"}),
    # routes/backup.py reports these through _observe_failure: the exception's type only,
    # never its text, which can carry a path, an endpoint's answer or a world's name (T-122).
    **dict.fromkeys(
        (
            "backup.preview_failed",
            "backup.remote_worlds_failed",
            "backup.snapshot_failed",
            "backup.local_restore_request_invalid",
            "backup.login_start_failed",
            "backup.logout_failed",
            "backup.login_callback_rejected",
            "backup.login_callback_failed",
            "backup.damaged_sources_failed",
            "backup.damaged_restore_request_invalid",
            "backup.damaged_restore_failed",
        ),
        frozenset({"request_id", "error_type"}),
    ),
    # The local restore adds its cause by number: errno or SQLite code, never text (F-538-13).
    "backup.local_restore_failed": frozenset({"request_id", "error_type", "errno", "sqlite_code"}),
    # infrastructure/backup/adapters.py, when a call to the backup endpoint fails: which
    # call and the exception's type. The endpoint, the credentials and the exception's
    # text stay out (T-123).
    "backup.remote_request_failed": frozenset({"request_id", "operation", "error_type"}),
    # infrastructure/backup/snapshots.py, when the kind of a snapshot that was written
    # could not be recorded: the exception's type only, never its text or path (T-165).
    "backup.label_failed": frozenset({"request_id", "error_type"}),
    # bootstrap/periodic_versions.py, when an automatic version could not be made: the world and
    # the exception's type only; and the file of a synchronization state that cannot be read.
    "history.periodic_failed": frozenset({"request_id", "world_id", "error_type"}),
    "history.sync_state_unreadable": frozenset({"request_id", "file"}),
    "backup.mirror_rename_failed": frozenset({"request_id", "error_type"}),
    "backup.file_left_out": frozenset({"request_id", "world_id", "folder", "reason", "count"}),
    # Never email or name: `sub` is the one identifier an operator needs (D-49).
    # hosts/web/server.py, when /login finds the identity provider away: the exception's
    # type only (T-253).
    "identity.login_unavailable": frozenset({"request_id", "error_type"}),
    "identity.login_without_roles": frozenset({"request_id", "sub", "roles_claim_present"}),
    # modules/assistant/jobs.py, when the job queue itself fails under a worker: which
    # worker (server or client) and the exception's type; the worker keeps running (T-61).
    "assistant.claim_failed": frozenset({"operation", "error_type"}),
    # modules/assistant/jobs.py and routes/worlds.py, when a world was removed for good and its
    # assistant jobs or their progress could not be: the exception's type only (T-705).
    "assistant.world_jobs_kept": frozenset({"request_id", "world_id", "error_type"}),
    # modules/assistant/jobs.py, when the daily prune fails: which file (jobs or progress) and
    # the exception's type; the worker keeps running (T-705).
    "assistant.prune_failed": frozenset({"operation", "error_type"}),
    "assistant.client_job_not_started": frozenset({"error_type"}),
    # bootstrap/web.py, when another start on the same data folder holds the start lock too
    # long: which of the two places waited (build or run); the start goes on (T-437).
    "startup.lock_timeout": frozenset({"operation"}),
    # bootstrap/application.py, once per lock file and process, when locks across processes do
    # not work on the data folder (a network share, a read-only disk): Quiltor goes on without
    # them. The errno's name only, never the path (T-536).
    "process_lock.unavailable": frozenset({"errno_name"}),
    # modules/assistant/jobs.py, when a job was released while this process computed it
    # (an orderly end, or a start that took it for an ended neighbour's): its result is not
    # written (T-453).
    "assistant.result_discarded": frozenset({"job_id"}),
    # bootstrap/web.py, after a start has removed staging files a killed process left, or
    # could not: counts and the exception's type, never a name or a path (T-435).
    "storage.staging_swept": frozenset({"removed", "failed", "error_type"}),
    # bootstrap/map_image_sweeps.py, when opening a world removed map images nothing had used
    # for 30 days, or could not tell and kept them all: a count, the exception's type (D-781).
    # The look for candidates runs in the request that opens the world, the rest behind it.
    "storage.map_images_removed": frozenset({"world_id", "removed"}),
    "storage.map_images_kept": frozenset({"request_id", "world_id", "error_type"}),
    # map_image_keepers.py, when the note of what keeps an image cannot be read or written: the
    # versions and backups are read instead, and nothing is removed because of it (T-631).
    "storage.map_image_note_failed": frozenset({"world_id", "error_type"}),
    # map_image_sweeps.py again, when the images are gone but the synchronization could not take note of it: the
    # world then counts as changed on this device (T-631).
    "sync.baseline_not_saved": frozenset({"world_id", "error_type"}),
    # The limits file of the server engine (T-584): the variable is unset (once at start); the
    # file is missing or invalid at start, or after a change (once per change), with the
    # operator's path, a reason (missing, unreadable, too_large, invalid), the JSON pointer of
    # the first error and the number of errors; or it was read. Never a value of the file.
    "assistant.limits_unset": frozenset({"variable"}),
    "assistant.limits_unavailable": frozenset({"file", "reason", "field", "failed"}),
    "assistant.limits_invalid": frozenset({"file", "reason", "field", "failed"}),
    "assistant.limits_loaded": frozenset({"file"}),
    # modules/assistant/jobs.py, when folding old usage ledger rows fails at the runner's start
    # or at a claim: the exception's type only; the next claim tries again (T-584).
    "assistant.usage_fold_failed": frozenset({"error_type"}),
    # bootstrap/web.py, once, when the usage ledger cannot be used: the operator's path and the
    # reason (newer_version, unreadable). The server engine is refused, the server runs (T-584).
    "assistant.usage_ledger_unavailable": frozenset({"file", "reason"}),
    # infrastructure/inference/anthropic_engine.py (T-712). The first says which variable
    # refuses the engine; the status carries the sentence. The others say once what the
    # provider refused: the access (status, variable) or the money (status).
    "assistant.engine_refused": frozenset({"variable"}),
    "assistant.provider_access_refused": frozenset({"status", "variable"}),
    "assistant.provider_out_of_credit": frozenset({"status"}),
}

# Events written before the schema existed. Their fields are not filtered, so their
# lines stay what they were. Moving one into EVENTS is welcome; adding one here is not.
LEGACY_EVENTS: frozenset[str] = frozenset(
    {
        "identity.token_exchange_failed",
        "place_map.upload_rejected",
        "assistant.worker_failed",
        "assistant.job_completed",
        "assistant.interaction_log_failed",
        "assistant.job_failed",
    }
)

# Routes a client polls. Their successful access lines are DEBUG, so the INFO log is
# not a list of polls; their errors are logged like any other. /api/capabilities is
# re-read on every focus of the window (T-102, F-102-7; D-722).
QUIET_ROUTES: frozenset[str] = frozenset(
    {
        "/api/assistant/progress",
        "/api/assistant/status",
        "/api/assistant/usage",
        "/api/capabilities",
    }
)

for _event, _fields in EVENTS.items():
    _unknown = _fields - FIELD_RULES.keys()
    if _unknown:
        raise RuntimeError(f"{_event} names fields without a rule: {sorted(_unknown)}")


# ------------------------------------------------------------- Request context


@dataclass(slots=True)
class RequestContext:
    """What every line written during one request may say about that request.

    `sub` and `world_id` stay empty until they are resolved: a world id that is
    only claimed by the query string is not yet the world this request acts on.
    """

    request_id: str
    method: str
    route: str
    sub: str | None = None
    world_id: str | None = None


current_request: ContextVar[RequestContext | None] = ContextVar("current_request", default=None)


@contextmanager
def request_scope(context: RequestContext) -> Iterator[RequestContext]:
    """Install `context` for one request. A keep-alive connection serves several
    requests on one thread, so the scope is reset after each, never left behind."""
    token = current_request.set(context)
    try:
        yield context
    finally:
        current_request.reset(token)


def new_request_id() -> str:
    """16 characters from [a-z2-7]: short enough to read out over the phone."""
    return base64.b32encode(secrets.token_bytes(10)).decode("ascii").lower()


def accept_request_id(header: str | None) -> tuple[str, bool]:
    """The id this request runs under, and whether a supplied one was refused.

    A proxy's id is kept when it is plausible -- UUIDs and 32 hex characters both
    are -- so one id follows the request through every log. Anything else is
    replaced, and the refused value is never written anywhere.
    """
    if header is None:
        return new_request_id(), False
    if _REQUEST_ID_RE.fullmatch(header):
        return header, False
    return new_request_id(), True


def method_bucket(command: str | None) -> str:
    return command if command in _METHODS else "other"


__all__ = [
    "EVENTS",
    "FIELD_RULES",
    "INVALID",
    "LEGACY_EVENTS",
    "MAX_STRING",
    "MAX_TRACEBACK",
    "QUIET_ROUTES",
    "RequestContext",
    "accept_request_id",
    "current_request",
    "method_bucket",
    "new_request_id",
    "request_scope",
]
