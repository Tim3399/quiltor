"""Snapshot history, the local SQLite backups, the remote endpoint, and the
login that opens it.

The login half at the bottom of this file is four routes rather than one,
because signing in to a foreign service is three separate moments -- asking
where we stand, starting a browser flow, catching what the browser brings back
-- plus putting the credential down again.
"""

from __future__ import annotations

import html
import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime

from quiltor.application import ApplicationError, encode_document_v1
from quiltor.application.backup_manifest import BackupContractError
from quiltor.application.backups import (
    BackupAuthorizationUnavailable,
    BackupEndpointNotConfigured,
    BackupGatewayError,
    BackupRequestInvalid,
    BackupRestoreFailed,
    BackupServerRefusedSignIn,
)
from quiltor.application.backups.remote_stock import SERVER_CONTENT_CODES
from quiltor.application.errors import RequestInvalid, is_drive_gone
from quiltor.delivery.http import errors as http_errors
from quiltor.delivery.http.login_language import login_ui_locale
from quiltor.delivery.http.request_bodies import BodyNotAnObject, json_object
from quiltor.delivery.http.request_keys import parse_request_key
from quiltor.delivery.http.routes import Request, get, save
from quiltor.delivery.http.world_quota import refuse_growth_over_quota, refuse_on_full_disk

# Every route registered `world=True` has its world resolved by the dispatch, so
# `request.world` is never None below and its snapshot context is the only
# context there is -- no process-wide "currently open world" exists any more.


def _observe_failure(app, event: str, exc: Exception, *, cause: bool = False) -> None:
    """Record only bounded diagnostics; never return provider text or paths."""

    fields: dict[str, object] = {"error_type": type(exc).__name__}
    if cause:
        # The cause by its number, never its text: errno or SQLite code (F-538-13).
        origin = exc.__cause__ if exc.__cause__ is not None else exc
        number = getattr(origin, "errno", None)
        if isinstance(number, int):
            fields["errno"] = number
        code = getattr(origin, "sqlite_errorcode", None)
        if isinstance(code, int):
            fields["sqlite_code"] = code
    app.observability.logger.event("warning", event, **fields)


@get("/api/backup", world=True)
def status(handler, request: Request, app) -> None:
    with app.lock:
        handler.send_json(app.backups.status(request.world.backup))


@get("/api/backups", world=True)
def local_backups(handler, request: Request, app) -> None:
    with app.lock:
        handler.send_json(
            {
                "ok": True,
                "backups": app.backups.list_local(request.world.backups_dir),
            }
        )


@get("/api/backups/location", world=True)
def storage_location(handler, request: Request, app) -> None:
    with app.lock:
        storage = app.backups.storage_location(request.world.document_location)
    if app.hosted:
        # The server's own folders are its operator's business (S268-10). Empty rather than
        # absent: the client of an earlier version refuses an answer without the fields.
        storage = {**storage, "databasePath": "", "backupDirectory": ""}
    handler.send_json({"ok": True, "storage": storage})


@get("/api/backups/preview", world=True)
def preview_local_backup(handler, request: Request, app) -> None:
    try:
        with app.lock:
            documents = app.backups.preview_local(
                request.param("name"), request.world.document_location
            )
            preview = {
                kind: encode_document_v1(kind, documents[kind])
                for kind in ("manuscript", "figures", "storyboards")
            }
        handler.send_json({"ok": True, "documents": preview})
    except (OSError, ValueError, sqlite3.Error) as exc:
        _observe_failure(app, "backup.preview_failed", exc)
        if http_errors.from_exception(exc).code.startswith("storage."):
            # The disk, not the chosen backup: answered 503 with its own code (T-547).
            return handler.send_exception(exc)
        handler.send_api_error(400, error_code="backup.preview_failed", retryable=False)


def _refused_by_system(error: Exception) -> bool:
    """The system refused the file of the backup logins, rather than Quiltor (T-547)."""

    return isinstance(error, PermissionError) and not http_errors.is_own_refusal(error)


def _send_unauthorized(handler, error: Exception, operation: str) -> None:
    if _refused_by_system(error):
        # Like the sync routes: a refused file is the disk's state, a 503 of its own.
        return handler.send_exception(error)
    handler.send_exception(BackupAuthorizationUnavailable(params={"operation": operation}))


@contextmanager
def _server_failures_answered(handler, app, event: str, operation: str) -> Iterator[None]:
    """Answers what the backup server fails a request with: a refused sign-in asks for a new
    one; its other faults arrive as an ApplicationError. Anything else is a defect or local
    storage and goes to the server's own handler (T-537)."""
    try:
        yield
    except BackupServerRefusedSignIn:
        handler.send_exception(BackupAuthorizationUnavailable(params={"operation": operation}))
    except ApplicationError as exc:
        _observe_failure(app, event, exc)
        handler.send_exception(exc)


@get("/api/backup/remote", device_sync=True)
def remote_worlds(handler, request: Request, app) -> None:
    """Deliberately not world-scoped: this is what a fresh install calls before
    it has any world at all, to find out what can be restored."""
    endpoint = app.backups.default_endpoint()
    if not endpoint:
        return handler.send_exception(BackupEndpointNotConfigured())
    try:
        authorization = app.backup_authorization(endpoint, request.session)
    except (PermissionError, RuntimeError) as exc:
        return _send_unauthorized(handler, exc, "list_remote_worlds")
    with _server_failures_answered(
        handler, app, "backup.remote_worlds_failed", "list_remote_worlds"
    ):
        handler.send_json(
            {
                "ok": True,
                "endpoint": endpoint,
                "worlds": app.backups.list_remote_worlds(endpoint, authorization),
            }
        )


@save("/api/backup")
def snapshot(handler, request: Request, app) -> None:
    try:
        payload = handler._read_json_body()
    except Exception:
        payload = {}
    # Before reading the rest of the body: a payload that names no world of the
    # caller's is answered here and nothing else about it matters.
    world = handler.world_from_body(request.session, payload)
    if world is None:
        return
    if getattr(world, "preview", False):
        # A preview of the example world keeps no history until it is the author's (T-214-5a).
        return handler.send_api_error(409, error_code="world.preview", retryable=False)
    message = payload.get("message") or ""
    if not isinstance(message, str):
        # A number or a list failed with a 500 (F-538-3).
        return handler.send_exception(RequestInvalid(params={"field": "message"}))
    message = message.strip()
    push = bool(payload.get("push"))
    if push and not app.syncable:
        # Keeping a version stays open; uploading it to an endpoint is device sync,
        # refused on a hosted server like the routes marked `device_sync` (D-61).
        # Decided here because only the body says so.
        return handler.send_api_error(403, error_code="sync.forbidden_hosted", retryable=False)

    try:
        authorization = (
            app.backup_authorization(world.backup.endpoint_url, request.session, retry_now=True)
            if push
            else None
        )
    except (PermissionError, RuntimeError) as exc:
        return _send_unauthorized(handler, exc, "upload")
    if refuse_on_full_disk(handler):
        return
    try:
        with app.history_lock(world.id):
            # The blobs of a version are the bulk of what an account stores (F-268-18).
            if refuse_growth_over_quota(handler, request):
                return
            result = app.backups.commit(world.backup, message, push, authorization)
    except ApplicationError as exc:
        _observe_failure(app, "backup.snapshot_failed", exc)
        return handler.send_exception(exc)

    for line in result.get("log", []):
        print(f"  · {datetime.now():%H:%M:%S}  {line}")
    handler.send_json(result)


@save("/api/backup/restore", device_sync=True)
def restore_from_endpoint(handler, request: Request, app) -> None:
    try:
        payload = json_object(handler._read_json_body())
    except Exception:
        payload = {}
    world_id = str(payload.get("worldId", ""))
    snapshot_id = str(payload.get("snapshotId", ""))
    if not app.worlds.is_valid_id(world_id):
        return handler.send_exception(BackupRequestInvalid(params={"field": "worldId"}))
    endpoint = app.backups.default_endpoint()
    if not endpoint:
        return handler.send_exception(BackupEndpointNotConfigured())
    try:
        authorization = app.backup_authorization(endpoint, request.session, retry_now=True)
    except (PermissionError, RuntimeError) as exc:
        return _send_unauthorized(handler, exc, "restore_remote")
    restored = []
    with _server_failures_answered(handler, app, "backup.remote_restore_failed", "restore_remote"):
        with app.history_lock(world_id):
            result = app.backups.restore_remote(
                world_id,
                request.session.sub,
                snapshot_id,
                endpoint,
                authorization,
                parse_request_key(handler.headers.get("Idempotency-Key")),
                restored=restored,
            )
        for context, entry in restored:
            locked = app.history_lock(context.root.name)
            # The restore is done: a history that stays busy costs the label, not the answer.
            try:
                app.backups.adopt_remote_label(context, entry, authorization, locked)
            except OSError as exc:
                _observe_failure(app, "backup.label_failed", exc)
        app.forget_world_damage(world_id)
        handler.send_json(result)


@save("/api/backups/restore")
def restore_local(handler, request: Request, app) -> None:
    try:
        payload = handler._read_json_body()
    except Exception as exc:
        _observe_failure(app, "backup.local_restore_request_invalid", exc)
        return handler.send_exception(BackupRequestInvalid(params={"operation": "restore_local"}))
    world = handler.world_from_body(request.session, payload)
    if world is None:
        return
    try:
        with app.history_lock(world.id):
            result = app.backups.restore_local(
                str(payload.get("name", "")),
                world.document_location,
                parse_request_key(handler.headers.get("Idempotency-Key")),
            )
        app.forget_world_damage(world.id)
        handler.send_json(result)
    except ApplicationError as exc:
        # A backup that cannot be restored (BackupFileUnusable) answers 400 as before.
        _observe_failure(app, "backup.local_restore_failed", exc, cause=True)
        handler.send_exception(exc)
    except FileNotFoundError as exc:
        # A backup that is not there (any more): the author's choice, 400 as before. A drive
        # that is gone says so too, by its Win32 code: the disk, 503 (F-538-15).
        _observe_failure(app, "backup.local_restore_failed", exc, cause=True)
        handler.send_exception(exc if is_drive_gone(exc) else BackupRestoreFailed())
    except OSError as exc:
        # The disk: full, read-only or a file another program holds, with its own code. A
        # defect goes to the server's own handler, with its line (N1).
        _observe_failure(app, "backup.local_restore_failed", exc, cause=True)
        handler.send_exception(exc)


# --------------------------------------------------- A world that cannot be opened
#
# Neither route is `world=True`: resolving the world opens it, and a damaged one does not open
# (T-439-2). The use case finds the owner by the world's id and answers 404 for any world that
# is not a damaged one of this account. The backup server is device sync: where the deployment
# refuses that (hosted, D-61) the list has no server section and a restore from it is refused,
# decided here because only the body names the source (F-439-17).


def _damaged_authorization(app, request: Request, endpoint: str):
    return lambda: app.backup_authorization(endpoint, request.session)


@get("/api/backups/damaged")
def damaged_sources(handler, request: Request, app) -> None:
    world_id = request.param("world")
    endpoint = (
        app.damaged_worlds.endpoint(world_id, app.backups.default_endpoint())
        if (app.syncable and app.worlds.is_valid_id(world_id))
        else ""
    )
    try:
        # Only this machine's part under the lock; the server is asked after it (T-525).
        result = app.damaged_worlds.sources(
            world_id,
            request.session.sub,
            endpoint,
            _damaged_authorization(app, request, endpoint) if app.syncable else None,
            locked=lambda: app.lock,
        )
    except (OSError, RequestInvalid) as exc:
        return handler.send_exception(exc)
    except ApplicationError as exc:
        _observe_failure(app, "backup.damaged_sources_failed", exc)
        return handler.send_exception(exc)
    if result.get("historyAvailable") is False:
        # Skipped, not failed: the rest of the list stays usable, so no error answer.
        app.observability.logger.event(
            "warning",
            "backup.damaged_history_skipped",
            world_id=world_id,
            reason="index_invalid",
        )
    handler.send_json(result)


@contextmanager
def _world_locks(app, world_id: str) -> Iterator[None]:
    # Locks in this order only: _sync_lock(world) -> world_lifecycle.holding(world) ->
    # the world's history -> app.lock, never an earlier one under a later one. None of those
    # taken here is held over the network (T-525): a slow backup server would stop every save.
    with app.world_lifecycle.holding(world_id), app.history_lock(world_id):
        yield


@save("/api/backups/damaged/restore", lifecycle=True)
def restore_damaged(handler, request: Request, app) -> None:
    try:
        payload = json_object(handler._read_json_body())
    except BodyNotAnObject as exc:
        return handler.send_exception(exc)
    except Exception as exc:
        _observe_failure(app, "backup.damaged_restore_request_invalid", exc)
        return handler.send_exception(BackupRequestInvalid(params={"operation": "restore_damaged"}))
    world_id = str(payload.get("worldId", ""))
    source = str(payload.get("source", ""))
    if not app.worlds.is_valid_id(world_id):
        return handler.send_exception(BackupRequestInvalid(params={"field": "worldId"}))
    if source == "server" and not app.syncable:
        return handler.send_api_error(403, error_code="sync.forbidden_hosted", retryable=False)
    endpoint = (
        app.damaged_worlds.endpoint(world_id, app.backups.default_endpoint())
        if source == "server"
        else ""
    )
    if source == "server" and not endpoint:
        return handler.send_exception(BackupEndpointNotConfigured())

    def authorization():
        try:
            return app.backup_authorization(endpoint, request.session, retry_now=True)
        except (PermissionError, RuntimeError) as error:
            if _refused_by_system(error):
                raise  # the disk, answered 503 below; signing in again cannot help (T-547)
            raise BackupAuthorizationUnavailable(params={"operation": "restore"}) from error

    ref = str(payload.get("ref", ""))
    request_key = parse_request_key(handler.headers.get("Idempotency-Key"))
    try:
        if source == "server":
            # The restore takes these locks for each step and lets them go while it asks the
            # server (T-525), so a slow backup server holds up no other request.
            result = app.damaged_worlds.restore(
                world_id,
                request.session.sub,
                source,
                ref,
                request_key,
                endpoint=endpoint,
                authorization=authorization,
                locked=lambda: _world_locks(app, world_id),
            )
        else:
            # From this machine: no network, one step under both locks.
            with _world_locks(app, world_id):
                result = app.damaged_worlds.restore(
                    world_id, request.session.sub, source, ref, request_key
                )
        app.forget_world_damage(world_id)
        handler.send_json(result)
    except (FileNotFoundError, PermissionError) as exc:
        handler.send_exception(exc)
    except (ApplicationError, OSError) as exc:
        _observe_failure(app, "backup.damaged_restore_failed", exc)
        handler.send_exception(exc)
    except BackupServerRefusedSignIn:
        # As on the other backup routes: the author signs in again (F-537-7).
        handler.send_exception(
            BackupAuthorizationUnavailable(params={"operation": "restore_remote"})
        )
    except BackupContractError as exc:
        # A version that fails its check: the server's fault if it sent it wrong, else this
        # machine's. Anything else is a defect and goes to the server's own handler (F-537-7).
        _observe_failure(app, "backup.damaged_restore_failed", exc)
        handler.send_exception(
            BackupGatewayError(params={"operation": "restore_remote"})
            if source == "server" and exc.code in SERVER_CONTENT_CODES
            else BackupRestoreFailed()
        )


# --------------------------------------------------- Signing in to the endpoint
#
# The registration metadata of the four routes below, and why each is what it is:
#
#   - none is `world=True`. A login belongs to the *endpoint* and to the person
#     at this machine, not to a world: one credential opens every world's
#     backups, and demanding a `?world=` here would invent a scope the stored
#     token does not have (src/quiltor/infrastructure/backup/login.py files tokens by endpoint).
#     They do read an *optional* `?world=`, which is a different question: not
#     "whose login is this" but "which endpoint are we talking about", since a
#     world may name one of its own. See _endpoint_for. Optional matters -- a
#     machine with no worlds at all is exactly who calls this first.
#   - only the callback is `anonymous=True` (D-203, S269-4), and that reverses
#     an earlier rule worth keeping in view: "none is anonymous". Starting the
#     flow stays the local user's business. The callback changed because the
#     desktop login runs in the *system* browser, which holds no cookie of the
#     desktop window, and since S269-4 a loopback request no longer resolves to
#     the owner on its own. What binds the callback now is the `state` of a login
#     this process itself began: compared in constant time, single-use because
#     consuming it removes it, and valid for PENDING_TTL. PKCE still binds the
#     code to the verifier only this process holds. The callback creates no
#     session; it only completes that login. See login_callback.
#   - none is `auth_only=True`, and that one is worth saying plainly because the
#     word invites the opposite guess. `auth_only` means "exists only where
#     there is more than one user". These are the reverse: the browser flow is
#     precisely what the *single*-user build needs, while a hosted instance
#     offers no device sync and refuses all four (`device_sync`, D-61).


def _redirect_uri(handler) -> str:
    """The loopback URL the issuer sends the browser back to (RFC 8252).

    Read off the listening socket rather than configured: the port is chosen at
    startup (and is "whatever was free" in the tests), so anything written down
    would be wrong the first time somebody runs `python3 apps/web/server.py 8080`.
    Literal 127.0.0.1 rather than the request's Host, because this string is
    also what the login is bound to and what the token exchange must repeat --
    it has to mean one address, not whatever name the browser used.
    """
    return f"http://127.0.0.1:{handler.server.server_address[1]}/backup/callback"


_DONE_TITLE = "Anmeldung abgeschlossen"
_DONE_TEXT = "Du kannst dieses Fenster schließen und zu Quiltor zurückkehren."
_FAILED_TITLE = "Die Anmeldung ist nicht angekommen"
# One sentence for every failure: no state, a wrong one, a used one, an expired one,
# a refusal by the provider. The callback is anonymous now, so its answer must not tell
# a caller which of those it hit (D-203).
_FAILED_TEXT = "Bitte starte die Anmeldung in Quiltor noch einmal."


def _page(handler, title: str, message: str, code: int) -> None:
    """The page the browser lands on after the provider.

    This is the one route a *browser* lands on directly, so a JSON body would
    show the user a line of punctuation and an exception would show them our
    file names. The system browser of a desktop login has no session here, so
    the page links nowhere it could not open.
    """
    body = (
        '<!doctype html><meta charset="utf-8">'
        f"<title>Quiltor — {html.escape(title)}</title>"
        '<body style="font:16px system-ui;margin:3rem;max-width:34rem">'
        f"<h1>{html.escape(title)}</h1>"
        f"<p>{html.escape(message)}</p>"
    ).encode()
    handler.send_response(code)
    handler.send_header("Content-Type", "text/html; charset=utf-8")
    handler.send_header("Content-Length", str(len(body)))
    handler.send_header("Cache-Control", "no-store")
    handler.end_headers()
    handler.wfile.write(body)


def _endpoint_for(request: Request, app) -> str:
    """The endpoint this request is about.

    A world may carry its own `backupUrl` instead of the account-wide one, and
    the snapshot dialog shows that world's target and asks about the login in the
    same breath. Reading the account-wide setting here regardless would let it
    answer "signed in" about a different server than the one the upload goes to
    -- true and useless at the same time. So the world decides when it names one,
    and only otherwise does the account-wide setting.

    Resolution failures fall through to the default on purpose: this route is
    also the one a machine with no worlds at all calls, and refusing to answer
    because a world id was unusable would break the very case that needs it.
    """
    world_id = request.param("world")
    if world_id:
        # Asking opens the world, and a world removed meanwhile came back empty (F-502-1).
        # Outside the `try`, so a lock refused to this thread is not mistaken for a bad id.
        # Shared: it only looks the world up (F-536-10).
        with app.world_lifecycle.holding(world_id, shared=True):
            try:
                # BackupContext already falls back to the account-wide endpoint when
                # the world names none (SnapshotStore.context), so this is resolved.
                return app.backups.endpoint_for_world(world_id, request.session.sub)
            except Exception:  # noqa: S110 - falls through to the default on purpose, see above
                pass
    return app.backups.default_endpoint()


@get("/api/backup/login", device_sync=True)
def login_status(handler, request: Request, app) -> None:
    """Where this instance stands with the backup endpoint's login.

    Only reachable outside the `hosted` profile (`device_sync`), so the answer
    comes from the stored login, where `issuerReachable` separates "you are not
    signed in" from "nobody could sign in right now".
    """
    endpoint = _endpoint_for(request, app)
    if not endpoint:
        # Not an error: a Quiltor that backs up nowhere is a normal Quiltor, and
        # the dialog has to say so rather than show a login that leads nowhere.
        return handler.send_json(
            {
                "ok": True,
                "configured": False,
                "endpoint": "",
                "signedIn": False,
            }
        )
    handler.send_json(
        {
            "ok": True,
            "configured": True,
            **app.backups.login_status(endpoint),
        }
    )


@save("/api/backup/login", device_sync=True)
def login_begin(handler, request: Request, app) -> None:
    """Start the browser flow and hand back the URL to open.

    Deliberately not a 302: the caller is a `fetch` from the backup dialog, not
    a page navigation, so a redirect would be followed by the fetch itself and
    the issuer's login form would arrive as a response body nobody ever sees.
    The dialog opens the returned URL in a real browser window, which is the
    only place a login form belongs. `ui_locales` is the interface language, for
    the issuer's pages and the mails of an account registered there (T-227).
    """
    endpoint = _endpoint_for(request, app)
    if not endpoint:
        return handler.send_exception(BackupEndpointNotConfigured())
    try:
        authorize_url = app.backups.begin_login(
            endpoint, _redirect_uri(handler), login_ui_locale(request.param("ui_locales"))
        )
    except Exception as exc:
        # An unreachable endpoint, or one that publishes no issuer: both are the
        # user's to fix, and both read better as one sentence than as a 500.
        _observe_failure(app, "backup.login_start_failed", exc)
        return handler.send_exception(BackupGatewayError(params={"operation": "login"}))
    handler.send_json(
        {
            "ok": True,
            "endpoint": endpoint,
            "authorizeUrl": authorize_url,
            "redirectUri": _redirect_uri(handler),
        }
    )


@save("/api/backup/logout", device_sync=True)
def login_end(handler, request: Request, app) -> None:
    """Drop the stored credential. Local: the token stays valid at the issuer
    until it expires or is revoked there."""
    endpoint = _endpoint_for(request, app)
    if endpoint:
        try:
            app.backups.end_login(endpoint)
        except ApplicationError as exc:
            _observe_failure(app, "backup.logout_failed", exc)
            return handler.send_exception(exc)
    handler.send_json({"ok": True, "signedIn": False})


@get("/backup/callback", device_sync=True, anonymous=True)
def login_callback(handler, request: Request, app) -> None:
    """Where the issuer sends the browser back with the authorization code.

    Anonymous (D-203): the desktop login returns in the system browser, which has
    no session here. The `state` is the whole binding, so checking it stays
    `backup_login.complete`'s first act: the pending record is single-use *by
    being popped* (in constant time, within PENDING_TTL), and consuming it here
    and completing afterwards would either pop it twice or open a window between
    the two checks. `complete` also compares the redirect this login was started
    on -- rebuilt from the port we are listening on. No session is created.

    Every failure answers with the same page and status, whatever the reason; the
    log keeps the reason for whoever runs the machine.
    """
    code, state = request.param("code"), request.param("state")
    if request.param("error") or not code or not state:
        _observe_failure(app, "backup.login_callback_rejected", ValueError("Incomplete callback."))
        return _page(handler, _FAILED_TITLE, _FAILED_TEXT, 400)
    try:
        app.backups.complete_login(code, state, _redirect_uri(handler))
    except ValueError as exc:
        # An unknown state is the interesting one: somebody else's login being
        # pushed onto this machine arrives looking exactly like this.
        _observe_failure(app, "backup.login_callback_rejected", exc)
        return _page(handler, _FAILED_TITLE, _FAILED_TEXT, 400)
    except Exception as exc:
        _observe_failure(app, "backup.login_callback_failed", exc)
        return _page(handler, _FAILED_TITLE, _FAILED_TEXT, 400)
    # The dialog that started this is still open in Quiltor's own window, and its
    # next status poll shows the account. This browser has no session to go back
    # to, so it gets a page instead of a redirect into the app.
    _page(handler, _DONE_TITLE, _DONE_TEXT, 200)
