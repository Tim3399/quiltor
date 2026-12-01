"""Run the permanent removal of one world and let the process be ended hard at a named point.

Support for `test_world_purge_interrupted.py`, not a test: the parent starts this with
`subprocess.Popen`, reads "AT" when the point is reached and kills the process by its id, so
the end is a real one (no `finally`, no flush), not an exception.

    python purge_stop_child.py <data directory> <world id> <owner> <stop>
"""

from __future__ import annotations

import shutil
import sys
import time
from pathlib import Path

from quiltor.infrastructure.persistence.sqlite import config, world_catalog, world_purge

STOPS = (
    "start",
    "marker",
    "checkpoint",
    "folder-half",
    "folders",
    "copies",
    "wal",
    "shm",
    "database",
)


def hang(stop: str, name: str) -> None:
    if stop == name:
        print("AT", flush=True)
        time.sleep(120)


def main(data: str, world_id: str, owner: str, stop: str) -> None:
    paths = config.SQLitePaths.from_data_directory(Path(data))
    original_fold = world_purge._fold_log
    original_copies = world_catalog._purge_migration_copies
    original_check = world_purge._check_still_in_the_trash
    original_rmtree = shutil.rmtree
    original_unlink = Path.unlink
    halved = {"done": False}

    def fold(database):
        hang(stop, "marker")  # the mark is committed, the log is not folded yet
        busy = original_fold(database)
        hang(stop, "checkpoint")
        return busy

    def rmtree(path, *args, **kwargs):
        if stop == "folder-half" and not halved["done"]:
            halved["done"] = True
            first = next(item for item in sorted(Path(path).rglob("*")) if item.is_file())
            first.unlink()
            hang(stop, "folder-half")
        return original_rmtree(path, *args, **kwargs)

    def copies(*args, **kwargs):
        hang(stop, "folders")  # all folders are gone
        return original_copies(*args, **kwargs)

    def check(*args, **kwargs):
        hang(stop, "copies")  # the copies are gone too
        return original_check(*args, **kwargs)

    def unlink(self, missing_ok=False):
        original_unlink(self, missing_ok=missing_ok)
        if self.name == f"{world_id}.sqlite3-wal":
            hang(stop, "wal")
        elif self.name == f"{world_id}.sqlite3-shm":
            hang(stop, "shm")
        elif self.name == f"{world_id}.sqlite3":
            hang(stop, "database")

    world_purge._fold_log = fold
    world_catalog._purge_migration_copies = copies
    world_purge._check_still_in_the_trash = check
    world_catalog.shutil.rmtree = rmtree
    Path.unlink = unlink  # type: ignore[method-assign]
    hang(stop, "start")
    world_catalog.purge_world(world_id, owner, paths=paths)
    print("DONE", flush=True)


if __name__ == "__main__":
    main(*sys.argv[1:5])
