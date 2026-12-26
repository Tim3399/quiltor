"""A slow backup server holds up nothing but its own request (T-525, ways A and B).

Listing the ways back of a damaged world (A) and restoring it from the server (B) ask the
server with neither the world's lifecycle lock nor `app.lock` held. The server is stood still
here: its gateway waits until the test lets it go, and records whether a lock was held on
every call. Meanwhile other requests must answer at once, and what happens to the world in
between is checked again before the damaged file is set aside.
"""

from __future__ import annotations

import os
import tempfile
import threading
import time
import unittest
from collections.abc import Callable
from pathlib import Path
from typing import Any
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.infrastructure.persistence.sqlite import config, damaged_worlds
from tests.python.test_audit268_backupserver_support import BackupServerCase
from tests.python.test_damaged_world_recovery import TEXT, _World
from tests.python.test_example_world_preview import _Server

QUICK = 1.0  # seconds another request may take while the server stands still
WAIT = 20.0


class _StillServer:
    """Stands the backup gateway still and records the locks held on each of its calls."""

    def __init__(self, app: Any, world_id: str) -> None:
        self.app = app
        self.world_id = world_id
        self.entered = threading.Event()
        self.go = threading.Event()
        self.calls: list[tuple[str, bool, bool]] = []
        self.fetched: list[str] = []
        self.remote = app.application.damaged_worlds._remote
        self._snapshots = type(self.remote).snapshots
        self._fetch = type(self.remote).fetch_blob
        self.break_blob: Callable[[str, bytes], bytes] | None = None

    def _locks(self) -> tuple[bool, bool]:
        entry = self.app.world_lifecycle._entries.get(self.world_id)
        return self.app.lock.locked(), bool(entry is not None and entry.users)

    def _call(self, name: str) -> None:
        self.calls.append((name, *self._locks()))
        self.entered.set()
        if not self.go.wait(WAIT):
            raise TimeoutError("the test never let the server go")

    def __enter__(self) -> _StillServer:
        still = self

        def snapshots(gateway, *args, **kwargs):
            still._call("snapshots")
            return still._snapshots(gateway, *args, **kwargs)

        def fetch_blob(gateway, context, digest, *args, **kwargs):
            still._call("fetch_blob")
            still.fetched.append(digest)
            payload = still._fetch(gateway, context, digest, *args, **kwargs)
            return still.break_blob(digest, payload) if still.break_blob else payload

        self._patches = [
            patch.object(type(self.remote), "snapshots", snapshots),
            patch.object(type(self.remote), "fetch_blob", fetch_blob),
        ]
        for one in self._patches:
            one.start()
        return self

    def __exit__(self, *exc: object) -> None:
        self.go.set()
        for one in reversed(self._patches):
            one.stop()


class _InBackground:
    def __init__(self, call: Callable[[], Any]) -> None:
        self.result: Any = None
        self.thread = threading.Thread(target=self._run, args=(call,), daemon=True)
        self.thread.start()

    def _run(self, call: Callable[[], Any]) -> None:
        self.result = call()

    def join(self) -> Any:
        self.thread.join(WAIT)
        assert not self.thread.is_alive(), "the request never answered"
        return self.result


class SlowBackupServerTests(_World, BackupServerCase):
    def setUp(self) -> None:
        super().setUp()
        self.issuer.grant("token-a")
        self.data = tempfile.TemporaryDirectory()
        self.addCleanup(self.data.cleanup)
        self.endpoint = f"http://127.0.0.1:{self.port}"
        environment = patch.dict(
            os.environ,
            {
                "QUILTOR_HOST": "127.0.0.1",
                "QUILTOR_PUBLIC_URL": "",
                "QUILTOR_BACKUP_URL": self.endpoint,
                "QUILTOR_BACKUP_TOKEN": "token-a",
            },
        )
        environment.start()
        self.addCleanup(environment.stop)
        self.server = _Server(Path(self.data.name))
        self.addCleanup(self.server.close)
        self.paths = config.SQLitePaths.from_data_directory(Path(self.data.name))
        self._make(self.endpoint)
        status, answer, _ = self.server.json(
            "POST", "/api/backup", {"worldId": self.world, "message": "Stand", "push": True}
        )
        assert status == 200, answer
        self.app = self.server.application

    # ----------------------------------------------------------------- helpers
    def _still(self) -> _StillServer:
        return _StillServer(self.app, self.world)

    def _in_background(self, call: Callable[[], Any]) -> _InBackground:
        return _InBackground(call)

    def _wait_for(self, still: _StillServer) -> None:
        self.assertTrue(still.entered.wait(WAIT), "the server was never asked")

    def _quick(self, method: str, path: str, payload=None, headers=None) -> tuple[int, Any]:
        start = time.monotonic()
        status, answer, _ = self.server.json(method, path, payload, headers)
        self.assertLess(time.monotonic() - start, QUICK, f"{method} {path} waited")
        return status, answer

    def _neighbour_saves_quickly(self) -> None:
        _, envelope = self._quick("GET", f"/api/manuscript?world={self.neighbour}")
        envelope["payload"]["chapters"] = [{"id": "n", "title": "N", "body": "Hier.", "note": ""}]
        envelope["payload"].pop("structure", None)
        revision = envelope["revision"]
        status, answer = self._quick(
            "PUT",
            f"/api/manuscript?world={self.neighbour}",
            {**envelope, "revision": revision},
            {"If-Match": f'"{revision}"'},
        )
        self.assertEqual(status, 200, answer)
        status, answer = self._quick("GET", "/api/worlds")
        self.assertEqual(status, 200, answer)

    def _no_lock_on_the_network(self, still: _StillServer) -> None:
        self.assertTrue(still.calls)
        for name, app_lock, lifecycle in still.calls:
            self.assertFalse(app_lock, f"{name} under app.lock")
            self.assertFalse(lifecycle, f"{name} under the world's lifecycle lock")

    def _untouched(self, damaged: bytes) -> None:
        self.assertEqual(self.database.read_bytes(), damaged)
        self.assertEqual(self._set_aside(), [])

    def _forget_local_files(self) -> None:
        """The history's files of this world, so the server has to send them (empty device)."""
        stores = [found for found in self.paths.data.rglob("blobs") if self.world in found.parts]
        self.assertTrue(stores, "the world's history holds no files")
        for store in stores:
            for blob in store.rglob("*"):
                if blob.is_file():
                    blob.unlink()

    # ------------------------------------------------------------------- A
    def test_listing_the_ways_back_holds_up_no_other_request(self) -> None:
        self._damage("meta")
        with self._still() as still:
            listing = self._in_background(
                lambda: self.server.json("GET", f"/api/backups/damaged?world={self.world}")
            )
            self._wait_for(still)
            self._neighbour_saves_quickly()
            still.go.set()
            status, sources, _ = listing.join()
        self.assertEqual(status, 200, sources)
        self.assertTrue(sources["remote"]["available"], sources)
        self.assertEqual(sources["title"], "Kaputte Welt")
        self._no_lock_on_the_network(still)

    # ------------------------------------------------------------------- B
    def test_restoring_from_the_server_holds_up_no_other_request(self) -> None:
        self._damage("meta")
        self._forget_local_files()
        with self._still() as still:
            restoring = self._in_background(lambda: self._restore("server", ""))
            self._wait_for(still)
            self._neighbour_saves_quickly()
            still.go.set()
            status, answer, _ = restoring.join()
        self.assertEqual(status, 200, answer)
        self.assertEqual(self._text(), TEXT)
        self.assertTrue(still.fetched, "an empty device fetches the files")
        self._no_lock_on_the_network(still)

    def test_files_the_history_holds_are_not_fetched_again(self) -> None:
        self._damage("meta")
        with self._still() as still:
            still.go.set()
            status, answer, _ = self._restore("server", "")
        self.assertEqual(status, 200, answer)
        self.assertEqual(still.fetched, [])
        self.assertEqual(self._text(), TEXT)

    def test_a_file_that_fails_its_checksum_leaves_the_world_in_place(self) -> None:
        damaged = self._damage("meta")
        self._forget_local_files()
        with self._still() as still:
            still.break_blob = lambda _digest, payload: payload + b"x"
            still.go.set()
            status, _, _ = self._restore("server", "")
        self.assertNotEqual(status, 200)
        self._untouched(damaged)

    def test_a_server_that_breaks_off_in_the_fetch_changes_nothing(self) -> None:
        damaged = self._damage("meta")
        self._forget_local_files()
        with self._still() as still:

            def broken(_digest: str, _payload: bytes) -> bytes:
                raise ConnectionResetError("gone")

            still.break_blob = broken
            still.go.set()
            status, _, _ = self._restore("server", "")
        self.assertNotEqual(status, 200)
        self._untouched(damaged)
        self.assertTrue(self._listed()[self.world]["damaged"])

    def _files(self) -> dict[Path, bytes]:
        """Every file of the data folder but the logs a database keeps beside itself."""
        return {
            path: path.read_bytes()
            for path in self.paths.data.rglob("*")
            if path.is_file() and not path.name.endswith(("-wal", "-shm", ".log"))
        }

    def _while_fetching(self, meanwhile: Callable[[], None], key: str | None = None):
        """The restore's answer, and the data folder as it was once `meanwhile` had run."""
        with self._still() as still:
            restoring = self._in_background(lambda: self._restore("server", "", key))
            self._wait_for(still)
            meanwhile()
            before = self._files()
            still.go.set()
            return (*restoring.join(), before)

    def test_a_world_restored_meanwhile_is_not_set_aside(self) -> None:
        backup = self._keep_backup()
        self._damage("meta")

        def restore_locally() -> None:
            status, answer, _ = self._restore("local", backup)
            self.assertEqual(status, 200, answer)

        status, answer, _, before = self._while_fetching(restore_locally)
        self.assertEqual((status, answer["error"]["code"]), (409, "world.not_damaged"))
        self.assertEqual(self._files(), before)  # checked again before the first change
        self.assertEqual(len(self._set_aside()), 1)  # the local restore's, and only that
        self.assertEqual(self._text(), TEXT)

    def test_two_restores_at_once_restore_once(self) -> None:
        self._damage("meta")
        self._forget_local_files()
        with self._still() as still:
            first = self._in_background(lambda: self._restore("server", ""))
            second = self._in_background(lambda: self._restore("server", ""))
            self._wait_for(still)
            time.sleep(0.2)
            still.go.set()
            one, two = first.join(), second.join()
        self.assertEqual(sorted((one[0], two[0])), [200, 409], (one[1], two[1]))
        self.assertEqual(len(self._set_aside()), 1)
        self.assertEqual(self._text(), TEXT)

    def test_the_same_request_twice_at_once_gets_one_answer(self) -> None:
        self._damage("meta")
        with self._still() as still:
            first = self._in_background(lambda: self._restore("server", "", "same-key"))
            second = self._in_background(lambda: self._restore("server", "", "same-key"))
            self._wait_for(still)
            time.sleep(0.2)
            still.go.set()
            one, two = first.join(), second.join()
        self.assertEqual((one[0], two[0]), (200, 200), (one[1], two[1]))
        self.assertEqual(one[1]["restored"], two[1]["restored"])
        self.assertEqual(len(self._set_aside()), 1)

    def test_a_world_removed_for_good_meanwhile_does_not_come_back(self) -> None:
        self._damage("meta")

        def purge() -> None:
            status, answer, _ = self.server.json(
                "POST", "/api/worlds/purge-damaged", {"id": self.world}
            )
            self.assertEqual(status, 200, answer)

        status, answer, _, before = self._while_fetching(purge)
        self.assertEqual(status, 404, answer)
        self.assertEqual(self._files(), before)
        self.assertFalse(self.database.exists())
        self.assertNotIn(self.world, self._listed())

    def test_a_world_that_cannot_be_read_meanwhile_is_busy(self) -> None:
        damaged = self._damage("meta")
        held = patch.object(damaged_worlds, "file_state", side_effect=OSError("held"))
        status, answer, _, before = self._while_fetching(held.start)
        held.stop()
        self.assertEqual(status, 503, answer)
        self.assertEqual(self._files(), before)
        self._untouched(damaged)

    def test_a_world_of_another_account_meanwhile_is_no_such_world(self) -> None:
        damaged = self._damage("meta")
        other = patch.object(damaged_worlds, "owner_of", return_value="someone-else")
        status, answer, _, before = self._while_fetching(other.start)
        other.stop()
        self.assertEqual(status, 404, answer)
        self.assertEqual(self._files(), before)
        self._untouched(damaged)

    def test_deleting_and_saving_another_world_meanwhile_answer_at_once(self) -> None:
        self._damage("meta")

        def other_worlds() -> None:
            self._neighbour_saves_quickly()
            status, answer = self._quick("POST", "/api/worlds/delete", {"id": self.neighbour})
            self.assertEqual(status, 200, answer)

        status, answer, _, _ = self._while_fetching(other_worlds)
        self.assertEqual(status, 200, answer)
        self.assertEqual(self._text(), TEXT)
        self.assertNotIn(self.neighbour, self._listed())


if __name__ == "__main__":
    unittest.main()
