"""The independently revisioned documents a world holds, plus book export.

Manuscript, canonical story-world state, and non-canon Storyboards all pass
through the same strict document boundary without sharing persistence state.
"""

from __future__ import annotations

import re
from collections.abc import Callable
from functools import partial

from quiltor.application import (
    MAX_SAFE_REVISION,
    InvalidDocumentState,
    InvalidDocumentWireV1,
    PdfRendererError,
    RevisionConflict,
    decode_document_v1,
    encode_document_v1,
)
from quiltor.application.documents import DocumentKind, DocumentWriter
from quiltor.application.errors import PdfExportUnavailable, PdfRenderBusy
from quiltor.delivery.http import errors as http_errors
from quiltor.delivery.http.routes import Request, get, save
from quiltor.delivery.http.world_quota import positive_env_int, refuse_growth_over_quota
from quiltor.domain.white_space import word_count

# Book PDFs a hosted server renders at once, one per account (T-550): the server's memory is
# small and every render is a browser. An operator with more memory raises it.
MAX_PDF_RENDERS_ENV = "QUILTOR_MAX_PDF_RENDERS"
DEFAULT_MAX_PDF_RENDERS = 1
PDF_RETRY_AFTER_SECONDS = 30
SAVE_MARK = re.compile(r"([A-Za-z0-9-]{8,64}):([1-9][0-9]{0,15})")
MAX_CONTINUED_MARKS = 4


def _save_mark(text: str) -> tuple[str, int] | None:
    match = SAVE_MARK.fullmatch(text.strip(" "))
    if match is None or int(match[2]) > MAX_SAFE_REVISION:
        return None
    return match[1], int(match[2])


def _writer(headers) -> DocumentWriter | None:
    """Who sends this save (T-428). An unusable header never prevents it: it reads as absent.

    The values stay out of the log.
    """

    own = _save_mark(headers.get("Quiltor-Save", ""))
    if own is None:
        return None
    entries = headers.get("Quiltor-Save-Continues", "").split(",")
    marks = [_save_mark(entry) for entry in entries] if len(entries) <= MAX_CONTINUED_MARKS else []
    continues = tuple(mark for mark in marks if mark is not None)
    return DocumentWriter(*own, continues)


@get("/api/state", world=True)
def read_figures(handler, request: Request, app) -> None:
    _read(handler, request, app, kind="figures")


@get("/api/manuscript", world=True)
def read_manuscript(handler, request: Request, app) -> None:
    _read(handler, request, app, kind="manuscript")


@get("/api/storyboards", world=True)
def read_storyboards(handler, request: Request, app) -> None:
    _read(handler, request, app, kind="storyboards")


@get("/api/revisions", world=True)
def read_revisions(handler, request: Request, app) -> None:
    """What is stored now, as three numbers read under one lock (T-447, D-370).

    After a restore or sync whose answer was lost, the page compares them with its own.
    """

    try:
        with app.lock:
            revisions = app.documents.revisions(request.db_path)
    except FileNotFoundError as exc:
        return handler.send_exception(exc)
    handler.send_json({"ok": True, "revisions": revisions})


def _read(handler, request: Request, app, *, kind: DocumentKind) -> None:
    try:
        with app.lock:
            document = app.documents.load(kind, request.db_path)
    except FileNotFoundError as exc:
        # Left as a preview between finding the world and reading it (T-501).
        return handler.send_exception(exc)
    try:
        envelope = encode_document_v1(kind, document.state, document.revision)
    except InvalidDocumentWireV1:
        return handler.send_api_error(
            500,
            error_code="document.invalid_persisted_state",
            retryable=False,
        )
    handler.send_json(envelope, headers={"ETag": f'"{document.revision}"'})


@save("/api/state", world=True)
def write_figures(handler, request: Request, app) -> None:
    _write(handler, request, app, kind="figures")


@save("/api/manuscript", world=True)
def write_manuscript(handler, request: Request, app) -> None:
    _write(handler, request, app, kind="manuscript")


@save("/api/storyboards", world=True)
def write_storyboards(handler, request: Request, app) -> None:
    _write(handler, request, app, kind="storyboards")


def _write(handler, request: Request, app, *, kind: DocumentKind) -> None:
    from datetime import datetime

    # A save adds bytes (the mirrors, the document itself); over the byte limit of a hosted
    # account it is refused before the body is read (F-268-18).
    with app.lock:
        if refuse_growth_over_quota(handler, request):
            return
    try:
        wire = decode_document_v1(kind, handler._read_json_body())
    except (InvalidDocumentWireV1, TypeError, ValueError, RecursionError) as error:
        # RecursionError: nested deeper than the copy goes, not than the parser (S268-101).
        _log_rejected(handler, kind, "document.invalid_wire", **_wire_rejection(error))
        return handler.send_api_error(400, error_code="document.invalid_wire")

    match = handler.headers.get("If-Match", "").strip('"')
    try:
        header_revision = int(match) if match and match.isdecimal() else None
    except (ValueError, OverflowError):
        header_revision = None
    if match and (header_revision is None or not 0 <= header_revision <= MAX_SAFE_REVISION):
        # The header itself stays out of the log: it is whatever the client sent.
        _log_rejected(handler, kind, "document.invalid_revision", reason="if_match_invalid")
        return handler.send_api_error(400, error_code="document.invalid_revision")
    if (
        header_revision is not None
        and wire.revision is not None
        and header_revision != wire.revision
    ):
        _log_rejected(
            handler,
            kind,
            "document.revision_mismatch",
            reason="revision_mismatch",
            expected=header_revision,
            actual=wire.revision,
        )
        return handler.send_api_error(400, error_code="document.revision_mismatch")
    expected = header_revision if header_revision is not None else wire.revision
    if expected is None:
        # Nobody could say what this save would overwrite (T-556). The envelope may leave the
        # revision out, a save over HTTP may not; saves from inside the server do not come here.
        _log_rejected(handler, kind, "document.revision_required", reason="revision_missing")
        return handler.send_api_error(428, error_code="document.revision_required")
    payload = wire.payload

    with app.lock:
        # Asked again at the write: the body took its time, and another preview of the
        # account may have become a world meanwhile (T-551).
        if getattr(request.world, "preview", False) and refuse_growth_over_quota(handler, request):
            return
        try:
            saved = app.documents.save_with_status(
                kind,
                payload,
                expected,
                request.world.document_location,
                writer=_writer(handler.headers),
            )
        except RevisionConflict as conflict:
            handler.log_rejection(
                "document.save_conflict",
                document=kind,
                expected=conflict.params.get("expected"),
                actual=conflict.params.get("actual"),
            )
            raise
        except InvalidDocumentState:
            # Expected application failures are serialized exactly once by the
            # host's central exception mapper.
            raise

    updated_revision = saved.revision
    # The write above already made a preview of the example world real, in its own
    # transaction; this gives it its title "(2)" if needed and tells the client (T-214-5a).
    promoted = None
    if getattr(request.world, "preview", False):
        with app.lock:
            promoted = app.finish_promotion(request.world.id)
    elif saved.outcome != "stored":
        # The lost answer may have been the one that made a preview real. Its title is set
        # already; promoting again here could rename an ordinary world, so only tell it.
        promoted = getattr(request.world, "summary", None)
    now = datetime.now().strftime("%H:%M:%S")
    if kind == "manuscript":
        chapters = payload["chapters"]
        words = sum(word_count(c.get("body") or "") for c in chapters)
        print(f"  · {now}  Manuscript saved — {len(chapters)} chapters, {words} words")
    elif kind == "figures":
        print(
            f"  · {now}  Story world saved — "
            f"{len(payload['nodes'])} elements, {len(payload['edges'])} relationships"
        )
    else:
        boards = payload["boards"]
        print(f"  · {now}  Storyboards saved — {len(boards)} boards, {len(payload['nodes'])} cards")
    handler.send_json(
        {
            "ok": True,
            "zeit": now,
            "revision": updated_revision,
            **({"warnings": list(saved.warnings)} if saved.warnings else {}),
            **({"world": promoted} if promoted is not None else {}),
            **({"health": saved.health} if saved.health in {"ok", "damaged"} else {}),
        },
        headers={"ETag": f'"{updated_revision}"'},
    )


def _wire_rejection(error: Exception) -> dict[str, str]:
    """Why the body was refused, in words the log may carry.

    Both the wire decoder and the body reader name a fixed reason; anything else
    gets a fixed bucket, never ``str(error)``.
    """

    if isinstance(error, InvalidDocumentWireV1):
        fields = {"reason": error.reason}
        if error.field:
            fields["field"] = error.field
        return fields
    reason = getattr(error, "reason", None)
    return {"reason": reason if isinstance(reason, str) else "body_invalid"}


def _log_rejected(handler, kind: DocumentKind, code: str, **fields) -> None:
    handler.log_rejection("document.save_rejected", document=kind, code=code, **fields)


@save("/api/book.pdf")
def book_pdf(handler, request: Request, app) -> None:
    port = handler.server.server_address[1]
    try:
        payload = handler._read_json_body()
    except Exception:
        payload = {}
    world = handler.world_from_body(request.session, payload)
    if world is None:
        return
    # The headless render can't log in for itself -- not interactively at
    # Keycloak, and not by borrowing a loopback session it has no cookie for
    # -- so it gets a short-lived token that redeems into a real session cookie
    # on its first request (see redeem_render_token).
    if not app.render_available:
        # Asked before a token is issued: a host without a renderer fills no store (N2).
        return handler.send_exception(
            PdfExportUnavailable("PDF export is unavailable on this server.")
        )
    if not app.hosted:  # one user, their own machine: nobody to keep the place from
        return _render_book(handler, request, app, port, world)()
    limit = positive_env_int(MAX_PDF_RENDERS_ENV, DEFAULT_MAX_PDF_RENDERS)
    with app.render_slots.taking(request.session.sub, limit) as taken:
        if not taken:
            # No token and no process for a render that may not start (T-550).
            busy = http_errors.from_exception(PdfRenderBusy("A PDF is being rendered."))
            return handler.send_json(
                busy.payload(), busy.status, headers={"Retry-After": PDF_RETRY_AFTER_SECONDS}
            )
        answer = _render_book(handler, request, app, port, world)
    # Sent with the place free again: a client that does not read holds nobody up.
    answer()


def _render_book(handler, request: Request, app, port: int, world) -> Callable[[], None]:
    """Render the book; returns what sends the answer."""
    try:
        token = app.issue_render_token(request.session.sub, world.id)
    except PdfRenderBusy as busy:
        # Busy, not broken: answered with its own code and no unhandled line (F-538-6).
        return partial(handler.send_exception, busy)
    target = f"http://127.0.0.1:{port}/?world={world.id}&renderToken={token}&bookRender=1"
    failed: PdfRendererError | PdfExportUnavailable | None = None
    body = b""
    try:
        body = app.render_pdf(target)
    except PdfRendererError as error:
        # Category and exit code only: the renderer's stderr can carry the render URL and
        # its token, and PdfRendererError never holds it.
        if app.observability is not None:
            app.observability.logger.event(
                "error",
                "pdf.render_failed",
                category=error.category,
                exit_code=error.exit_code,
            )
        app.release_render_token(token)
        failed = error
    except PdfExportUnavailable as error:
        # The system forbids the helper process (F-538-11): expected, answered 501 without
        # an unhandled line.
        app.release_render_token(token)
        failed = error
    except BaseException:
        # A failed render keeps no token for its 90 s (N2); the renderer may not have used it.
        app.release_render_token(token)
        raise
    finally:
        # On a failure's answer too: the print window was open either way.
        app.keep_signed_in(handler)
    if failed is not None:
        # Expected, not a defect: pdf.render_failed above is its one line, no unhandled one.
        # The same for a forbidden helper process, answered 501 pdf.unavailable.
        # Sent after keep_signed_in, so the answer carries the window's cookie (T-458).
        return partial(handler.send_exception, failed)
    return partial(handler.send_pdf, body)
