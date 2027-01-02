"""What a hosted server still takes: worlds, bytes and previews per account, and free disk.

`/api/worlds/create`, the example world, the manuscript import and the project import all
add a world, so all of them ask here before they do (S268-9). The routes that only grow an
existing world (saving a document, keeping a version, putting one back, uploading a map) ask
for the bytes (F-268-18), and for the number of worlds too when the write makes a preview a
world (T-551). Reading, deleting and the trash never ask, so an account over its limit can
always get back under it. The floor of free disk is the server's, not an account's (T-553).
"""

from __future__ import annotations

import os
import shutil
import threading
import time
from pathlib import Path
from types import SimpleNamespace

from quiltor.application.backups.periodic_bytes import periodic_bytes
from quiltor.application.errors import ServerStorageLow
from quiltor.delivery.http import errors as http_errors

# A hosted server shares one disk between all accounts, and every world is a SQLite file
# plus mirror and backup folders (S268-9). One account may hold this many worlds (trash
# included, it still takes space) and this many bytes in all of them. The values are an
# assumption about a writer's real use; an operator overrides them in the environment.
# A local server is not limited.
MAX_WORLDS_ENV = "QUILTOR_MAX_WORLDS_PER_ACCOUNT"
MAX_BYTES_ENV = "QUILTOR_MAX_WORLD_BYTES_PER_ACCOUNT"
DEFAULT_MAX_WORLDS = 50
DEFAULT_MAX_BYTES = 2 * 1024 * 1024 * 1024
# Previews of the example world are files like any other, but are no world yet: they have a
# small limit of their own and their bytes count with the worlds (T-551).
MAX_PREVIEWS_ENV = "QUILTOR_MAX_PREVIEWS_PER_ACCOUNT"
DEFAULT_MAX_PREVIEWS = 5
# Below this much free space a hosted server takes nothing new: no world, import, preview,
# assistant job, map or kept version. What authors have already written can still be saved
# (T-553).
MIN_FREE_ENV = "QUILTOR_MIN_FREE_BYTES"
DEFAULT_MIN_FREE = 512 * 1024 * 1024


# Counting the bytes walks every mirror, backup and history file of every world, which a save
# on every pause in typing must not pay. A "room left" answer is therefore remembered for a
# short while per account; an "over the limit" answer never is, so deleting something frees
# the account at once. A save may overshoot the limit by what fits into this window.
BYTES_CACHE_SECONDS = 15.0
_room_until: dict[tuple[str, str], float] = {}
_room_lock = threading.Lock()


def positive_env_int(name: str, default: int) -> int:
    """A limit the operator may set in the environment; anything but a positive number is not one."""
    try:
        value = int(os.environ.get(name, "") or default)
    except ValueError:
        return default
    return value if value > 0 else default


def storage_low(syncable: bool, worlds) -> bool:
    """Whether the disk of a hosted server is nearly full. One that cannot be asked is not.

    `syncable` says that the server is a local one: one user, their own disk, no floor.
    """
    if syncable:
        return False
    try:
        free = shutil.disk_usage(worlds.data_directory).free
    except OSError:
        return False
    return free < positive_env_int(MIN_FREE_ENV, DEFAULT_MIN_FREE)


def storage_low_error() -> ServerStorageLow:
    """The refusal of anything new on a nearly full disk, a 503 `server.storage_low`."""
    return ServerStorageLow("The server's disk is nearly full.")


def _tree_bytes(root: Path, leave_out: Path | None = None) -> int:
    total = 0
    for entry in root.rglob("*") if root.is_dir() else ():
        if leave_out is not None and leave_out in entry.parents:
            continue
        try:
            if entry.is_file():
                total += entry.stat().st_size
        except OSError:
            continue
    return total


def _world_bytes(app, world_id: str) -> int:
    documents = app.worlds.paths_for(world_id).documents
    database = documents.database
    total = 0
    for sibling in database.parent.glob(database.name + "*"):  # the -wal and -shm files too
        try:
            total += sibling.stat().st_size
        except OSError:
            continue
    # Copies of a damaged world are the server's: the first and the latest damaged state, and
    # one set-aside file for every restore of a damaged world (T-439-2). Counted, they could
    # refuse the save the author needs most (T-439).
    total += _tree_bytes(documents.backups, leave_out=documents.backups / "damaged")
    for folder in (documents.manuscript_mirrors, documents.story_world_mirrors):
        total += _tree_bytes(folder)
    # "Keep version" writes its blobs here, outside the three folders above (F-268-18).
    history = app.worlds.data_directory / "history" / world_id
    kept = _tree_bytes(history)
    # Automatic versions have an allowance of their own: nobody asked for them, so what only they
    # hold never refuses a save (T-233 R6b).
    return total + kept - min(kept, periodic_bytes(history))


def _over_bytes(app, owner: str, worlds: list) -> bool:
    owned = [*worlds, *app.worlds.list_previews(owner)]
    limit = positive_env_int(MAX_BYTES_ENV, DEFAULT_MAX_BYTES)
    return sum(_world_bytes(app, world["id"]) for world in owned) >= limit


def _count_full(owned: list) -> bool:
    return len(owned) >= positive_env_int(MAX_WORLDS_ENV, DEFAULT_MAX_WORLDS)


def _worlds_full(app, owner: str) -> bool:
    return _count_full([*app.worlds.list(owner), *app.worlds.list_trash(owner)])


def over_quota(app, owner: str) -> bool:
    """Whether a hosted account has no room for another world. Call under `app.lock`."""
    if app.syncable:  # not hosted: one user, their own disk
        return False
    owned = [*app.worlds.list(owner), *app.worlds.list_trash(owner)]
    if _count_full(owned):
        return True
    return _over_bytes(app, owner, owned)


def over_bytes(app, owner: str) -> bool:
    """Whether a hosted account has no room for more bytes in the worlds it has.

    Call under `app.lock`. Only a "room left" answer is remembered (see BYTES_CACHE_SECONDS).
    """
    if app.syncable:
        return False
    key = (str(app.worlds.data_directory), owner)
    now = time.monotonic()
    with _room_lock:
        if _room_until.get(key, 0.0) > now:
            return False
    owned = [*app.worlds.list(owner), *app.worlds.list_trash(owner)]
    if _over_bytes(app, owner, owned):
        with _room_lock:
            _room_until.pop(key, None)
        return True
    with _room_lock:
        _room_until[key] = now + BYTES_CACHE_SECONDS
    return False


def refuse_over_quota(handler, app, owner: str) -> bool:
    """Answer 403 `world.quota` and return True when `owner` may not add a world.

    Call under `app.lock`, before anything is created. `app` needs `worlds` and `syncable`.
    A nearly full disk refuses it too, as `server.storage_low`.
    """
    if storage_low(app.syncable, app.worlds):
        _send_storage_low(handler)
        return True
    if not over_quota(app, owner):
        return False
    _send_refusal(handler, "world.quota")
    return True


def refuse_over_preview_quota(handler, app, owner: str) -> bool:
    """Answer 403 `world.preview_quota` when `owner` has its full number of previews open.

    Call under `app.lock`, before anything is created, so parallel requests are counted one
    after the other.
    """
    if app.syncable:
        return False
    limit = positive_env_int(MAX_PREVIEWS_ENV, DEFAULT_MAX_PREVIEWS)
    if len(app.worlds.list_previews(owner)) < limit:
        return False
    _send_refusal(handler, "world.preview_quota")
    return True


def refuse_on_full_disk(handler) -> bool:
    """Answer 503 `server.storage_low` when a hosted server's disk is nearly full.

    For what grows a world but is no save of its text: a map upload, a kept version. Saving
    stays open.
    """
    web = getattr(handler, "application", None)
    if web is None or not storage_low(web.syncable, web.application.worlds):
        return False
    _send_storage_low(handler)
    return True


def _send_storage_low(handler) -> None:
    error = http_errors.from_exception(storage_low_error())
    handler.send_json(error.payload(), error.status)


def _send_refusal(handler, code: str) -> None:
    error = http_errors.for_status(403, code=code, retryable=False)
    handler.send_json(error.payload(), error.status)


def refuse_growth_over_quota(handler, request) -> bool:
    """Answer 403 `world.quota` and return True when the caller may not add bytes to a world.

    For the write routes whose services do not carry the world store (documents, history,
    maps, versions): they reach the same facts through the handler's application. Whether the
    server is hosted is asked first and the session only after that: a local server has no
    session and is never limited. A request without a session is not limited either.
    Call under `app.lock`, before anything is written.
    """
    web = getattr(handler, "application", None)
    if web is None or web.syncable:  # no server behind the handler, or not hosted
        return False
    session = getattr(request, "session", None)
    owner = getattr(session, "sub", None)
    if not owner:
        return False
    view = SimpleNamespace(syncable=web.syncable, worlds=web.application.worlds)
    # The first saved change makes a preview a world, in the write itself: the number of
    # worlds is asked before it, or previews would add worlds past the limit (T-551).
    world = getattr(request, "world", None)
    # Read anew: another request may have made this preview a world since it was resolved.
    becomes_a_world = (
        world is not None
        and bool(getattr(world, "preview", False))
        and any(preview["id"] == world.id for preview in view.worlds.list_previews(owner))
        and _worlds_full(view, owner)
    )
    if not becomes_a_world and not over_bytes(view, owner):
        return False
    _send_refusal(handler, "world.quota")
    return True


__all__ = [
    "over_bytes",
    "over_quota",
    "positive_env_int",
    "refuse_growth_over_quota",
    "refuse_on_full_disk",
    "refuse_over_preview_quota",
    "refuse_over_quota",
    "storage_low",
    "storage_low_error",
]
