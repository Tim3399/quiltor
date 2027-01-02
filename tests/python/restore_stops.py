"""A process that stops at a named point of a restore, for test_restore_crash (T-436).

Run as a program: it builds the real services on a data directory and restores a world the way
the named caller does. At the named point it prints STOPPED and waits to be killed. The points
are put in from outside; the product has no switch for them.
"""

from __future__ import annotations

import json
import runpy
import sys
import time
from collections.abc import Callable
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock

from quiltor.application.backups import BackupAuthorization
from quiltor.application.backups.use_cases import BackupUseCases
from quiltor.application.synchronization.use_cases import SynchronizationUseCases
from quiltor.application.telemetry import UseCaseObserver
from quiltor.infrastructure.backup import SnapshotStore
from quiltor.infrastructure.backup import snapshots as snapshots_module
from quiltor.infrastructure.backup.adapters import HttpRemoteBackupGateway
from quiltor.infrastructure.backup.sync_state import JsonSyncStateStore
from quiltor.infrastructure.persistence import installing
from quiltor.infrastructure.persistence.adapters.documents import SQLiteDocumentRepository
from quiltor.infrastructure.persistence.adapters.worlds import SQLiteWorldRepository
from quiltor.infrastructure.persistence.sqlite import config, copying

OWNER = "alice"
#: In the order a restore reaches them.
BEFORE_WRITING = ("versioned", "blobs", "prepared", "guarded", "copying")
AFTER_WRITING = ("copied", "appending", "appended", "mirroring", "mirrored")


def install_stops(point: str, which: str = "world", turn: int = 1) -> None:
    """Stop at `point` of the `turn`-th restore of the world (or of a temporary copy)."""

    state: dict[str, Any] = {"turns": 0, "here": False, "looks": 0, "copied": False}

    def stop(name: str) -> None:
        if state["here"] and name == point:
            print("STOPPED", flush=True)
            time.sleep(300)

    real_restore = SnapshotStore.restore

    def restore(self: Any, ctx: Any, entry: Any, fetch: Any = None, **options: Any) -> Any:
        kind = "world" if ctx.database.parent.name == "worlds" else "temporary"
        if kind == which:
            state["turns"] += 1
        state["here"] = kind == which and state["turns"] == turn
        try:
            return real_restore(self, ctx, entry, fetch, **options)
        finally:
            # The mirrors are written after the store has returned.
            state["here"] = kind == which and state["turns"] == turn

    real_commit = SnapshotStore.commit

    def commit(self: Any, *args: Any, **options: Any) -> Any:
        result = real_commit(self, *args, **options)
        state["here"] = which == "world"
        stop("versioned")
        return result

    real_install = snapshots_module._install_world

    def install(ctx: Any, database: bytes, prepare: Any, guard: Any) -> None:
        stop("blobs")

        def prepared(staged: Path) -> None:
            if prepare is not None:
                prepare(staged)
            stop("prepared")

        real_install(ctx, database, prepared, guard)

    def wrap(name: str, before: str = "", after: str = "") -> Callable[..., Any]:
        real = getattr(installing, name)

        def wrapped(*args: Any, **options: Any) -> Any:
            if before:
                stop(before)
            result = real(*args, **options)
            if after:
                stop(after)
            return result

        return wrapped

    real_copy = installing.copy_database

    def copy(source: Any, destination: Any, **options: Any) -> None:
        stop("guarded")

        def clock() -> float:
            state["looks"] += 1
            if state["looks"] == 10:
                stop("copying")
            # At the point "locked" time flies, so a writer is given up on at once.
            return 4.0 * state["looks"] if point == "locked" else 0.0

        state["looks"] = 0
        real_copy(source, destination, **{**options, "clock": clock})
        stop("copied")

    real_append = SnapshotStore._append_entry

    def append(self: Any, ctx: Any, entry: Any, parsed: Any = None) -> None:
        stop("appending")
        real_append(self, ctx, entry, parsed)
        stop("appended")

    real_refresh = SQLiteWorldRepository.refresh_mirrors

    def refresh(self: Any, world_id: str) -> bool:
        stop("mirroring")
        result = real_refresh(self, world_id)
        stop("mirrored")
        return result

    patches: list[tuple[Any, str, Any]] = [
        (copying, "_PAGES_PER_STEP", 2),
        (SnapshotStore, "restore", restore),
        (SnapshotStore, "commit", commit),
        (SnapshotStore, "_append_entry", append),
        (SQLiteWorldRepository, "refresh_mirrors", refresh),
        (snapshots_module, "_install_world", install),
        (installing, "copy_database", copy),
        (
            installing,
            "publish_exclusively",
            wrap("publish_exclusively", "publishing", "published"),
        ),
    ]
    for target, name, value in patches:
        setattr(target, name, value)


def services(home: Path, endpoint: str) -> SimpleNamespace:
    worlds = SQLiteWorldRepository(config.SQLitePaths.from_data_directory(home))
    worlds.prepare()
    documents = SQLiteDocumentRepository()
    capabilities = MagicMock()
    capabilities.is_available.return_value = True
    remote = HttpRemoteBackupGateway(endpoint, capabilities)
    history = SnapshotStore(home / "history", remote)
    backups = BackupUseCases(
        worlds,
        documents,
        MagicMock(),
        history,
        remote,
        MagicMock(),
        UseCaseObserver(MagicMock(), MagicMock()),
    )
    sync = SynchronizationUseCases(
        worlds, documents, history, remote, JsonSyncStateStore(home / "synchronization")
    )
    return SimpleNamespace(
        worlds=worlds, documents=documents, history=history, backups=backups, sync=sync
    )


def context_of(app: SimpleNamespace, world_id: str, endpoint: str) -> Any:
    location = app.worlds.paths_for(world_id).documents
    return app.backups.context(world_id, endpoint, location, title="Welt")


def main() -> None:
    job = json.loads(sys.argv[1])
    install_stops(job["point"], job.get("which", "world"), job.get("turn", 1))
    if job["caller"] == "http":
        sys.argv = ["server.py", str(job["port"]), "--no-open"]
        root = Path(__file__).resolve().parents[2]
        runpy.run_path(str(root / "apps" / "web" / "server.py"), run_name="__main__")
        return
    home, endpoint, world_id = Path(job["home"]), job["endpoint"], job["world"]
    app = services(home, endpoint)
    authorization = BackupAuthorization(endpoint, job["token"])
    context = context_of(app, world_id, endpoint)
    location = app.worlds.paths_for(world_id).documents
    if job["caller"] == "version":
        app.backups.restore_version(context, location, world_id, OWNER, job["entry"])
    elif job["caller"] == "server":
        app.backups.restore_remote(world_id, OWNER, job["entry"], endpoint, authorization)
    else:
        if job["caller"] == "way-back":
            real = SnapshotStore._append_entry

            def append(self: Any, ctx: Any, entry: Any, parsed: Any = None) -> None:
                if ctx.root == context.root and entry["id"] == job["entry"]:
                    raise OSError("the pull fails after the world was written")
                real(self, ctx, entry, parsed)

            SnapshotStore._append_entry = append  # type: ignore[method-assign]
        app.sync.synchronize(
            context,
            OWNER,
            authorization,
            "use-remote",
            expected_generation=job["generation"],
            expected_local_fingerprint=app.sync.fingerprint(context),
        )
    print("FINISHED", flush=True)


if __name__ == "__main__":
    main()
