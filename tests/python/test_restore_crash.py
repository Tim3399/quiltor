"""A restore that ends hard, at every step, in all five places that restore (T-436, D-331).

The services, the databases and the backup server are real; the process is killed by its own
handle at a named point (`restore_stops.py`). Whatever the point: the world is listed, sound,
and holds exactly the old or exactly the new text, and the old one can be brought back.
"""

from __future__ import annotations

import contextlib
import hashlib
import http.client
import json
import os
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from contextlib import closing
from pathlib import Path
from typing import Any
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.application.backups import BackupAuthorization
from quiltor.infrastructure.persistence.sqlite import config
from tests.python import restore_stops
from tests.python.fake_issuer import FakeIssuer
from tests.python.module_loader import load_module_from_path
from tests.python.request_timeout import REQUEST_TIMEOUT
from tests.python.restore_stops import AFTER_WRITING, BEFORE_WRITING, OWNER, context_of, services

ROOT = Path(__file__).resolve().parents[2]
REFERENCE_SERVER = ROOT / "services" / "backup-server" / "server.py"
TOKEN = "crash-token"
OLD, NEW, NEWEST = "alter Stand", "neuer Stand", "noch nicht gesicherter Stand"


class CrashMatrixTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.temp.cleanup)
        cls.root = Path(cls.temp.name).resolve()
        issuer = FakeIssuer().start()
        cls.addClassCleanup(issuer.stop)
        issuer.issue(TOKEN, sub="crash-account")
        environment = patch.dict(os.environ, {"QUILTOR_BACKUP_ROOT": str(cls.root / "served")})
        environment.start()
        cls.addClassCleanup(environment.stop)
        reference = load_module_from_path("crash_reference_server", REFERENCE_SERVER)
        reference.ROOT = cls.root / "served"
        reference.ISSUER = issuer.url
        reference.CLIENT_ID = "quiltor-backup"
        reference.CLIENT_SECRET = "secret"
        reference.PUBLIC_URL = "https://backup.example.test"
        reference.ALLOW_INSECURE_LOOPBACK = True
        reference.Handler.log_message = lambda *_: None
        httpd = reference.Server(("127.0.0.1", 0), reference.Handler)
        thread = threading.Thread(
            target=httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
        )
        thread.start()
        cls.addClassCleanup(thread.join, 5)
        cls.addClassCleanup(httpd.server_close)
        cls.addClassCleanup(httpd.shutdown)
        cls.endpoint = f"http://127.0.0.1:{httpd.server_address[1]}"
        cls.authorization = BackupAuthorization(cls.endpoint, TOKEN)
        cls._prepare()

    @classmethod
    def _prepare(cls) -> None:
        """One device whose world goes to the server, then has newer text of its own."""
        cls.template = cls.root / "template"
        app = services(cls.template, cls.endpoint)
        cls.world = app.worlds.create("Welt", cls.endpoint, OWNER).id
        context = context_of(app, cls.world, cls.endpoint)
        cls.write(app, cls.world, OLD)
        app.worlds.refresh_mirrors(cls.world)
        app.sync.synchronize(context, OWNER, cls.authorization, "sync")
        status = app.sync.status(context, OWNER, cls.authorization)
        cls.generation = status["remote"]["generation"]
        cls.entry = status["remote"]["snapshotId"]
        cls.write(app, cls.world, NEWEST)
        app.worlds.refresh_mirrors(cls.world)

    @staticmethod
    def write(app: Any, world: str, text: str) -> None:
        database = app.worlds.paths_for(world).documents.database
        state = app.documents.load("manuscript", database)
        state.pop("structure", None)
        # Long enough that the copy takes many steps.
        state["chapters"] = [
            {"id": f"c{n}", "title": f"Kapitel {n}", "body": f"{text}|" + "x" * 80000, "note": ""}
            for n in range(3)
        ]
        app.documents.save("manuscript", state, None, database)

    @staticmethod
    def text(app: Any, world: str) -> str:
        database = app.worlds.paths_for(world).documents.database
        with closing(sqlite3.connect(database)) as opened:
            assert opened.execute("PRAGMA quick_check").fetchall() == [("ok",)]
        chapters = app.documents.load("manuscript", database)["chapters"]
        texts = {chapter["body"].split("|")[0] for chapter in chapters}
        assert len(texts) == 1 and len(chapters) == 3, (texts, len(chapters))
        return texts.pop()

    def device(self, name: str, *, knows: bool = False) -> Path:
        """A copy of the device; unless it `knows` the server's snapshot, that one is new to it."""
        home = self.root / "runs" / name
        shutil.rmtree(home, ignore_errors=True)
        shutil.copytree(self.template, home)
        if not knows:
            shutil.rmtree(home / "history")
        self.addCleanup(shutil.rmtree, home, True)
        return home

    def _start(
        self, home: Path, caller: str, point: str, log: Any, **job: Any
    ) -> subprocess.Popen[str]:
        scratch = home / "tmp"
        scratch.mkdir(parents=True, exist_ok=True)
        return subprocess.Popen(
            [
                sys.executable,
                "-m",
                "tests.python.restore_stops",
                json.dumps(
                    {
                        "home": str(home),
                        "endpoint": self.endpoint,
                        "world": self.world,
                        "token": TOKEN,
                        "entry": self.entry,
                        "generation": self.generation,
                        "caller": caller,
                        "point": point,
                        **job,
                    }
                ),
            ],
            stdout=subprocess.PIPE,
            stderr=log,
            text=True,
            cwd=ROOT,
            env={
                **os.environ,
                "PYTHONPATH": str(ROOT / "src"),
                "QUILTOR_HOME": str(home),
                "QUILTOR_DATA_DIR": str(home),
                # Restore folders and the start's sweep stay in this run's temp (F-473-2).
                "TMP": str(scratch),
                "TEMP": str(scratch),
                "TMPDIR": str(scratch),
            },
        )

    def ended(self, home: Path, caller: str, point: str, **job: Any) -> None:
        """Restore in a process of its own and kill it at the point."""
        log = tempfile.TemporaryFile("w+")  # noqa: SIM115 - closed by the clean-up
        self.addCleanup(log.close)
        process = self._start(home, caller, point, log, **job)
        if caller == "http":
            threading.Thread(
                target=self._restore_over_http, args=(job["port"],), daemon=True
            ).start()
        try:
            assert process.stdout is not None
            # The server writes its log to the same stream.
            line = next((text.strip() for text in process.stdout if text[0] in "SF"), "")
            if line != "STOPPED":
                process.kill()
                self.fail(f"{caller} never reached {point}: {line!r} {log.seek(0) or log.read()}")
        finally:
            if process.poll() is None:
                process.kill()
            process.wait(timeout=30)
            if process.stdout is not None:
                process.stdout.close()

    def sound(self, home: Path, expected: str, *, kept: str | None, floor: dict[str, int]) -> None:
        app = services(home, self.endpoint)
        self.assertEqual([world.id for world in app.worlds.list(OWNER)], [self.world])
        self.assertEqual(self.text(app, self.world), expected)
        database = app.worlds.paths_for(self.world).documents.database
        for kind, value in app.documents.revision_checkpoint(database).items():
            self.assertGreaterEqual(value, floor[kind])
        if kept is None:
            return
        # The state from before the restore was kept as a version, and that brings it back.
        context = context_of(app, self.world, self.endpoint)
        location = app.worlds.paths_for(self.world).documents
        for entry in reversed(app.history.entries(context)):
            app.backups.restore_version(context, location, self.world, OWNER, entry["id"])
            if self.text(app, self.world) == kept:
                return
        self.fail("no version brings the old state back")

    def floor(self, home: Path) -> dict[str, int]:
        app = services(home, self.endpoint)
        return app.documents.revision_checkpoint(
            app.worlds.paths_for(self.world).documents.database
        )

    def matrix(self, caller: str, *, turn: int = 1) -> None:
        # A version is in the history already, so nothing is appended for it.
        version = caller == "version"
        for point in (*BEFORE_WRITING, *AFTER_WRITING):
            if version and point in ("appending", "appended"):
                continue
            with self.subTest(caller=caller, point=point):
                home = self.device(f"{caller}-{point}", knows=version)
                floor = self.floor(home)
                self.ended(home, caller, point, turn=turn)
                expected = NEWEST if point in BEFORE_WRITING else OLD
                self.sound(home, expected, kept=NEWEST, floor=floor)

    def test_a_version_from_the_history(self):
        self.matrix("version")

    def test_the_backup_server(self):
        self.matrix("server")

    def test_the_cloud_pull(self):
        self.matrix("pull")

    def test_the_way_back_of_a_pull_that_failed_after_it_had_written(self):
        # The pulled state (OLD) is the world until the way back has written the local one.
        for point in ("blobs", "prepared", "guarded", "copying", "copied", "mirrored"):
            with self.subTest(point=point):
                home = self.device(f"way-back-{point}")
                floor = self.floor(home)
                self.ended(home, "way-back", point, turn=2)
                written = point in ("copied", "mirrored")
                self.sound(home, NEWEST if written else OLD, kept=NEWEST, floor=floor)

    def test_the_check_in_a_temporary_place_never_touches_the_world(self):
        for point in ("blobs", "prepared", "publishing", "published", "appending", "appended"):
            with self.subTest(point=point):
                home = self.device(f"check-{point}")
                before = self._digest(home)
                self.ended(home, "pull", point, which="temporary")
                self.assertEqual(self._digest(home), before)
                self.sound(home, NEWEST, kept=None, floor=self.floor(home))

    def test_a_pull_that_ended_is_taken_up_again(self):
        for point in ("guarded", "copied", "mirrored"):
            with self.subTest(point=point):
                home = self.device(f"again-{point}")
                self.ended(home, "pull", point)
                app = services(home, self.endpoint)
                context = context_of(app, self.world, self.endpoint)
                revisions = app.documents.revision_checkpoint(context.database)
                status = app.sync.status(context, OWNER, self.authorization)
                if point == "guarded":
                    self.assertNotEqual(status["state"], "synced")
                else:
                    self.assertEqual(status["state"], "synced")
                self.assertEqual(app.documents.revision_checkpoint(context.database), revisions)

    def test_a_machine_that_does_not_have_the_world(self):
        for point in ("blobs", "prepared", "publishing", "published", "appending", "mirrored"):
            with self.subTest(point=point):
                home = self.device(f"missing-{point}")
                for path in (home / "worlds").glob(f"{self.world}.sqlite3*"):
                    path.unlink()
                self.ended(home, "server", point)
                app = services(home, self.endpoint)
                listed = [world.id for world in app.worlds.list(OWNER)]
                if point in ("blobs", "prepared", "publishing"):
                    self.assertEqual(listed, [])
                    # Nothing in the way of the next try.
                    app.backups.restore_remote(
                        self.world, OWNER, self.entry, self.endpoint, self.authorization
                    )
                    app = services(home, self.endpoint)
                self.assertEqual([world.id for world in app.worlds.list(OWNER)], [self.world])
                self.assertEqual(self.text(app, self.world), OLD)

    def test_the_mirrors_follow_when_the_world_is_opened_again(self):
        home = self.device("mirrors", knows=True)
        self.ended(home, "version", "mirroring")
        app = services(home, self.endpoint)
        folder = app.worlds.paths_for(self.world).documents.manuscript_mirrors
        self.assertIn(NEWEST, (folder / "01 - Kapitel 0.md").read_text(encoding="utf-8"))
        app.worlds.open(self.world, OWNER)
        self.assertIn(OLD, (folder / "01 - Kapitel 0.md").read_text(encoding="utf-8"))

    def test_the_real_server_is_killed_in_the_middle_of_the_request(self):
        for point in ("guarded", "copying", "copied", "mirrored"):
            with self.subTest(point=point):
                home = self.device(f"http-{point}", knows=True)
                app = services(home, self.endpoint)
                # The local server's one person.
                app.worlds.assign_owner(self.world, config.LOCAL_OWNER)
                floor = self.floor(home)
                with socket.socket() as probe:
                    probe.bind(("127.0.0.1", 0))
                    port = probe.getsockname()[1]
                self.ended(home, "http", point, port=port)
                app = services(home, self.endpoint)
                app.worlds.assign_owner(self.world, OWNER)
                expected = NEWEST if point in BEFORE_WRITING else OLD
                self.sound(home, expected, kept=NEWEST, floor=floor)

    def test_a_writer_that_never_ends_is_answered_with_storage_locked(self):
        home = self.device("http-locked", knows=True)
        app = services(home, self.endpoint)
        app.worlds.assign_owner(self.world, config.LOCAL_OWNER)
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        process = self._start(home, "http", "locked", subprocess.DEVNULL, port=port)
        try:
            self._wait_for(port)
            database = home / "worlds" / f"{self.world}.sqlite3"
            with closing(sqlite3.connect(database, isolation_level=None)) as writer:
                writer.execute("BEGIN IMMEDIATE")
                with self.assertRaises(urllib.error.HTTPError) as refused:
                    urllib.request.urlopen(self._request(port), timeout=REQUEST_TIMEOUT)
                writer.execute("ROLLBACK")
            with refused.exception as answer:
                self.assertEqual(answer.code, 503)
                self.assertEqual(json.load(answer)["error"]["code"], "storage.locked")
        finally:
            process.kill()
            process.wait(timeout=30)
            if process.stdout is not None:
                process.stdout.close()
        self.assertEqual(self.text(app, self.world), NEWEST)

    def _wait_for(self, port: int) -> None:
        for _ in range(240):
            with contextlib.suppress(OSError):
                urllib.request.urlopen(f"http://127.0.0.1:{port}/api/version", timeout=2).close()
                return
            time.sleep(0.25)

    def _request(self, port: int) -> urllib.request.Request:
        return urllib.request.Request(
            f"http://127.0.0.1:{port}/api/history/restore?world={self.world}",
            data=json.dumps({"id": self.entry}).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )

    def _restore_over_http(self, port: int) -> None:
        self._wait_for(port)
        # The server dies in the middle of it.
        with contextlib.suppress(OSError, http.client.HTTPException):
            urllib.request.urlopen(self._request(port), timeout=REQUEST_TIMEOUT).close()

    def test_the_points_are_reached_in_the_order_they_are_named(self):
        self.assertEqual(
            (restore_stops.BEFORE_WRITING, restore_stops.AFTER_WRITING),
            (BEFORE_WRITING, AFTER_WRITING),
        )

    def _digest(self, home: Path) -> str:
        path = home / "worlds" / f"{self.world}.sqlite3"
        return hashlib.sha256(path.read_bytes()).hexdigest()


if __name__ == "__main__":
    unittest.main()
