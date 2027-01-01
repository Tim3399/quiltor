"""Routes for a world's local version history: reading it, and putting a version back."""

from __future__ import annotations

from quiltor.application.backup_manifest import BackupContractError
from quiltor.application.errors import ApplicationError
from quiltor.application.history import HistoryComparisonBusy, HistoryRequestInvalid
from quiltor.delivery.http.request_keys import parse_request_key
from quiltor.delivery.http.routes import Request, get, save
from quiltor.delivery.http.world_quota import refuse_growth_over_quota


@get("/api/history", world=True)
def entries(handler, request: Request, app) -> None:
    with app.lock:
        answer = {"ok": True, "commits": app.history.entries(request.world.backup)}
        stopped = app.automatic_stopped(request.world.id)
        if stopped is not None:
            answer["automaticStopped"] = stopped
        handler.send_json(answer)


@get("/api/history/diff", world=True)
def diff(handler, request: Request, app) -> None:
    mode = request.param("mode", "word")
    if mode not in {"word", "line"}:
        return handler.send_exception(HistoryRequestInvalid(params={"field": "mode"}))
    include_all = request.param("all", "0")
    if include_all not in {"0", "1"}:
        return handler.send_exception(HistoryRequestInvalid(params={"field": "all"}))
    context = request.world.backup
    _read_then_render(
        handler,
        request,
        app,
        lambda: app.history.diff_inputs(
            context, request.param("ref", "WORK"), all_files=include_all == "1"
        ),
        lambda inputs: app.history.render_diff(context, inputs, mode=mode),
    )


def _read_then_render(handler, request: Request, app, read, render) -> None:
    """Saves and versions wait for `read` only, never for `render` (T-549, T-682): the first
    reads the index under the application's lock, the second works on the blobs, which never
    change. Only so many of these run at once, and one of each account (T-692). The bytes of the
    answer are made in the same place, and counted until the last one is sent: a client that
    does not read keeps no more than its share of the memory."""
    account = request.session.sub
    with handler.answers_being_sent(account) as held:
        with app.history.comparison_slot(account):
            body = _rendered_body(handler, request, app, read, render)
            if body is not None and not held.add(len(body)):
                raise HistoryComparisonBusy
        if body is not None:
            handler.send_json_bytes(body)


def _rendered_body(handler, request: Request, app, read, render) -> bytes | None:
    """The answer as bytes; the texts it was made of are let go. None: answered already."""
    with app.lock:
        inputs = read()
    try:
        return handler.json_bytes(render(inputs))
    except BackupContractError:
        # A world deleted for good meanwhile has lost its blobs: it is gone, not damaged.
        # The lookup waits for that removal and answers 404 itself.
        if handler._resolve_world_or_respond(request.session, request.world.id) is None:
            return None
        raise


@get("/api/history/chapter-text", world=True)
def chapter_text(handler, request: Request, app) -> None:
    chapter = request.param("chapter")
    if not chapter.isdecimal():
        return handler.send_exception(HistoryRequestInvalid(params={"field": "chapter"}))
    title = request.param("title")
    if not title.strip():
        return handler.send_exception(HistoryRequestInvalid(params={"field": "title"}))
    context = request.world.backup
    _read_then_render(
        handler,
        request,
        app,
        lambda: app.history.chapter_text_inputs(
            context, request.param("ref", "WORK"), int(chapter), title
        ),
        lambda inputs: app.history.render_chapter_text(context, inputs),
    )


@get("/api/history/chapter-comparison", world=True)
def chapter_comparison(handler, request: Request, app) -> None:
    chapter_id = request.param("chapterId")
    if not chapter_id.strip() or len(chapter_id) > 200:
        return handler.send_exception(HistoryRequestInvalid(params={"field": "chapterId"}))
    context = request.world.backup
    _read_then_render(
        handler,
        request,
        app,
        lambda: app.history.chapter_comparison_inputs(context, request.param("ref", "HEAD")),
        lambda inputs: app.history.render_chapter_comparison(context, inputs, chapter_id),
    )


@get("/api/history/chapter-timeline", world=True)
def chapter_timeline(handler, request: Request, app) -> None:
    chapter_id = request.param("chapterId")
    if not chapter_id.strip() or len(chapter_id) > 200:
        return handler.send_exception(HistoryRequestInvalid(params={"field": "chapterId"}))
    limit = request.param("limit", "20")
    if not (limit.isdecimal() and 1 <= int(limit) <= 50):
        return handler.send_exception(HistoryRequestInvalid(params={"field": "limit"}))
    before = request.param("before", "")
    if len(before) > 200:
        return handler.send_exception(HistoryRequestInvalid(params={"field": "before"}))
    context = request.world.backup
    _read_then_render(
        handler,
        request,
        app,
        lambda: app.history.chapter_timeline_inputs(context, limit=int(limit), before=before),
        lambda inputs: app.history.render_chapter_timeline(context, inputs, chapter_id),
    )


@save("/api/history/restore", world=True)
def restore(handler, request: Request, app) -> None:
    """Put a version from the local history back (T-87 B). Local, so not device_sync:
    a hosted server restores its own history like any other."""
    try:
        payload = handler._read_json_body()
    except Exception:  # an unreadable body names no version
        payload = None
    revision_id = payload.get("id") if isinstance(payload, dict) else None
    if not isinstance(revision_id, str) or not revision_id.strip() or len(revision_id) > 200:
        return handler.send_exception(HistoryRequestInvalid(params={"field": "id"}))
    world = request.world
    request_key = parse_request_key(handler.headers.get("Idempotency-Key"))
    try:
        with app.history_lock(world.id):
            # A repeat whose answer was lost changes nothing any more, so it is not asked for
            # room; what came after the restore itself may still be owed (T-446).
            earlier = app.version_restored(world.document_location, revision_id, request_key)
            if earlier is not None:
                result = dict(earlier.answer)
                promote = earlier.promote
            else:
                if refuse_growth_over_quota(handler, request):
                    return
                promote = bool(getattr(world, "preview", False))
                result = app.restore_version(
                    world.backup,
                    world.document_location,
                    world.id,
                    request.session.sub,
                    revision_id,
                    request_key,
                    promote,
                )
            if promote:
                app.finish_promotion(world.id)
    except ApplicationError as exc:
        return handler.send_exception(exc)
    except BackupContractError as exc:
        # A blob of that version is missing or damaged; the world was not touched.
        return handler.send_api_error(409, error_code=exc.code, retryable=False)
    app.forget_world_damage(world.id)
    handler.send_json(result)


__all__ = ["chapter_comparison", "chapter_text", "diff", "entries", "restore"]
