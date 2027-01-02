"""Listing, opening, creating and deleting worlds.

Every world has an owner, in every deployment: under OIDC the account's sub,
locally the one local user's sub. So ownership is never
branched on here -- `request.session.sub` is simply the owner, and the checks
below are the same lines either way (trivially satisfied when there is one user).
"""

from __future__ import annotations

import contextlib
import errno

from quiltor.application.errors import RequestInvalid
from quiltor.application.worlds.example import ExampleWorldFailed
from quiltor.delivery.http.request_bodies import json_object
from quiltor.delivery.http.request_keys import parse_request_key
from quiltor.delivery.http.routes import Request, get, save
from quiltor.delivery.http.world_quota import refuse_over_preview_quota, refuse_over_quota


@get("/api/worlds")
def list_worlds(handler, request: Request, app) -> None:
    with app.lock:
        worlds = app.worlds.list(request.session.sub)
    only = handler.render_world
    if only is not None:  # a render session sees the world it renders, no other (T-555)
        worlds = [world for world in worlds if world["id"] == only]
    handler.send_json({"ok": True, "worlds": worlds})


@get("/api/worlds/trash")
def list_trash(handler, request: Request, app) -> None:
    with app.lock:
        handler.send_json({"ok": True, "worlds": app.worlds.list_trash(request.session.sub)})


@save("/api/worlds/create")
def create(handler, request: Request, app) -> None:
    _open_or_create(handler, request, app, creating=True)


@save("/api/worlds/open")
def open_world(handler, request: Request, app) -> None:
    _open_or_create(handler, request, app, creating=False)


@save("/api/worlds/rename")
def rename(handler, request: Request, app) -> None:
    """Give a world another title; only its owner may."""
    try:
        payload = json_object(handler._read_json_body())
        world_id, title = str(payload.get("id", "")), payload.get("title")
        if not isinstance(title, str):
            raise RequestInvalid("A title is required.", params={"field": "title"})
        handler.names_world(world_id)
        # The world stays where it is, so this is a lookup for the other processes (T-536).
        with app.world_lifecycle.looking_up(world_id), app.lock:
            world = app.worlds.rename(world_id, title, request.session.sub)
    except Exception as exc:
        return handler.send_exception(exc)
    handler.send_json({"ok": True, "world": world})


@save("/api/worlds/open-example", lifecycle=True)
def open_example(handler, request: Request, app) -> None:
    """A fresh preview of the example world in the given language (T-214-5a, D-127).

    It is not in the world list and becomes a real world with its first saved change. Every
    call makes a new one: two tabs, two previews.
    """
    try:
        payload = handler._read_json_body()
    except RequestInvalid as exc:
        return handler.send_exception(exc)
    lang = payload.get("lang") if isinstance(payload, dict) else None
    with app.lock:
        expired = app.example_worlds.expired_previews()
    for world_id in expired:
        # Each under its own lifecycle lock, one after the other, never two at once (T-502).
        with (
            app.world_lifecycle.holding(world_id),
            app.lock,
            app.active_writes.paused(world_id) as idle,
        ):
            # With a save on its way it stays for the next sweep, as in discard_preview.
            if idle:
                app.example_worlds.discard_expired(world_id)
    try:
        # Without a lifecycle lock: nobody knows the new world's id before the answer.
        with app.lock:
            owner = request.session.sub
            if refuse_over_preview_quota(handler, app, owner) or refuse_over_quota(
                handler, app, owner
            ):
                return
            world = app.example_worlds.open(request.session.sub, lang)
    except ExampleWorldFailed:
        return handler.send_api_error(500, error_code="world.example_failed", retryable=True)
    handler.send_json({"ok": True, "world": world})


@save("/api/worlds/discard-preview", lifecycle=True)
def discard_preview(handler, request: Request, app) -> None:
    """Remove the caller's preview when its tab leaves it unchanged.

    Sent as a beacon too, so it never fails loudly: a world that has become real meanwhile,
    or is already gone, answers `discarded: false` and stays as it is. So does one a save is
    still on its way to (T-430). Only another account's world is refused.
    """
    try:
        payload = handler._read_json_body()
    except RequestInvalid as exc:
        return handler.send_exception(exc)
    world_id = str(payload.get("id", "")) if isinstance(payload, dict) else ""
    if not app.worlds.is_valid_id(world_id):
        # Like any id of the wrong form, and before a file name is made of it: a long one
        # failed in the file system with a 500 (F-538-3).
        return handler.send_json({"ok": True, "discarded": False})
    discarded = False
    with (
        app.world_lifecycle.holding(world_id),
        app.lock,
        app.active_writes.paused(world_id) as idle,
    ):
        try:
            # Before anything else: whether a save is under way is not for a stranger.
            app.worlds.require_owner(world_id, request.session.sub)
            if idle:
                app.worlds.discard_preview(world_id, request.session.sub)
                discarded = True
        except PermissionError as exc:
            return handler.send_exception(exc)
        except (FileNotFoundError, RequestInvalid):
            discarded = False
        except OSError as exc:
            if exc.errno != errno.EBUSY:
                raise
            discarded = False  # another program holds it: the next sweep takes it (T-522)
    handler.send_json({"ok": True, "discarded": discarded})


@save("/api/worlds/delete", lifecycle=True)
def delete(handler, request: Request, app) -> None:
    _world_command(handler, request, app, "delete")


@save("/api/worlds/restore")
def restore(handler, request: Request, app) -> None:
    _world_command(handler, request, app, "restore")


@save("/api/worlds/purge", lifecycle=True)
def purge(handler, request: Request, app) -> None:
    _world_command(handler, request, app, "purge")


@save("/api/worlds/purge-damaged", lifecycle=True)
def purge_damaged(handler, request: Request, app) -> None:
    _world_command(handler, request, app, "purge_damaged")


def _world_command(handler, request: Request, app, command: str) -> None:
    try:
        payload = json_object(handler._read_json_body())
    except RequestInvalid as exc:
        return handler.send_exception(exc)
    world_id = str(payload.get("id", ""))
    handler.names_world(world_id)
    changed, refusal = None, None
    with app.world_lifecycle.holding(world_id):
        with app.lock:
            # A permanent removal names the trash entry it was asked for (D-410); "" is no entry.
            entry = payload.get("deletedAt") if command == "purge" else None
            extra = (entry,) if isinstance(entry, str) and entry else ()
            try:
                changed = getattr(app.worlds, command)(world_id, request.session.sub, *extra)
            except (FileNotFoundError, PermissionError, RequestInvalid) as exc:
                refusal = exc
            except OSError as exc:
                if exc.errno != errno.EBUSY:
                    raise
                # Another program holds its file: a state to wait out, not a failure (F-522-2).
                handler.log_rejection(
                    "world.command_held", operation=command, world_id=world_id or None
                )
                return handler.send_exception(exc)
            try:
                gone = command in {"purge", "purge_damaged"} and app.worlds.is_gone(world_id)
            except OSError as exc:
                # Not known to be gone; the question must not decide about the answer.
                gone = False
                handler.log_rejection(
                    "assistant.world_jobs_kept", world_id=world_id, error_type=type(exc).__name__
                )
        # Also when the world was gone before: an earlier call may have stopped in between.
        # Outside app.lock, which must not wait for the queue's database (T-705).
        if gone:
            app.forget_world_jobs(request.session.sub, world_id)
    if refusal is not None:
        return handler.send_exception(refusal)
    # The commands name a goal state, so a repeat whose first answer was lost finds the world
    # already there and says so instead of failing (T-431). `already` appears only then.
    if not changed:
        return handler.send_json({"ok": True, "already": True})
    # Only the call that took a begun permanent removal back says so, and only once (T-435).
    interrupted = getattr(changed, "purge_interrupted", False)
    handler.send_json({"ok": True, **({"purgeInterrupted": True} if interrupted else {})})


def _open_or_create(handler, request: Request, app, *, creating: bool) -> None:
    """Creating makes the world, opening looks it up and checks it is the
    caller's; both answer with the same world record.

    Opening activates nothing. There is no process-wide open world -- the
    frontend remembers the id and sends it with every request, and each request
    resolves its own paths (server.resolve_world). So this route only confirms
    that the world exists and belongs to the caller.
    """
    try:
        payload = json_object(handler._read_json_body())
        if creating and str(payload.get("backupUrl", "")).strip() and not app.syncable:
            # A sync target is device sync, which a hosted server refuses (D-61).
            return handler.send_api_error(403, error_code="sync.forbidden_hosted", retryable=False)
        owner = request.session.sub
        if not creating and handler.refuse_foreign_render_world(str(payload.get("id", ""))):
            return
        # Opening waits for another process before app.lock, like any request on a world: under
        # app.lock it could not wait at all (F-536-10).
        looking = (
            contextlib.nullcontext()
            if creating
            else app.world_lifecycle.looking_up(str(payload.get("id", "")))
        )
        with looking, app.lock:
            if creating:
                title = str(payload.get("title", ""))
                backup_url = str(payload.get("backupUrl", ""))
                request_key = parse_request_key(payload.get("requestKey"))
                # A repeat of a request whose answer was lost finds its world before the
                # quota is asked: the world is there already, it is not a new one (T-431).
                if request_key is not None:
                    earlier = app.worlds.find_requested(title, backup_url, owner, request_key)
                    if earlier is not None:
                        return handler.send_json({"ok": True, "world": earlier})
                if refuse_over_quota(handler, app, owner):
                    return
                world = app.worlds.create(title, backup_url, owner, request_key)
            else:
                world_id = str(payload.get("id", ""))
                try:
                    # The render only reads: it moves no file back and starts no sweep
                    # of the world's images, both of which a person's opening does.
                    rendering = handler.render_world is not None
                    if not rendering:
                        app.worlds.bring_back(world_id)
                    opened = app.worlds.open(world_id, owner)
                    world = opened.summary.public()
                except FileNotFoundError as exc:
                    return handler.send_exception(exc)
                except PermissionError as exc:
                    return handler.send_exception(exc)
                if not rendering:
                    app.world_opened(opened, owner)
        handler.send_json({"ok": True, "world": world})
    except Exception as exc:
        handler.send_exception(exc)
