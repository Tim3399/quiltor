"""The world lifecycle lock (T-501): its order against the application lock, and its width.

A world is looked up under `world_lifecycle`, and every route that removes, replaces or sets
aside a world's files runs under it. It is always taken before `application.lock`, never
while that is held; a lookup inside `with app.lock` would turn the order round.
"""

from __future__ import annotations

import ast
import contextlib
import os
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

from quiltor.delivery.http import routes as api_routes
from quiltor.infrastructure.persistence.adapters import worlds as worlds_adapter
from quiltor.infrastructure.persistence.assistant_interactions import (
    ApplicationAssistantWorldAccess,
    LockedAssistantInteractionLogger,
)
from quiltor.infrastructure.persistence.sqlite import config, world_catalog
from tests.python.request_timeout import REQUEST_TIMEOUT
from tests.python.test_example_world_preview import _Server

ROUTES = Path(api_routes.__file__).parent
LOOKUPS = {"world_from_body", "resolve_world", "_resolve_world_or_respond", "world_lifecycle"}

# Every route that removes or moves away a world's files (report D-T-501, fix2). Restores, sync and
# history write into the live database in place; it never goes missing under a lookup.
LIFECYCLE = {
    "/api/worlds/open-example",
    "/api/worlds/discard-preview",
    "/api/worlds/delete",
    "/api/worlds/purge",
    # T-439-2: setting a damaged world aside moves the live file away (os.replace).
    "/api/backups/damaged/restore",
    "/api/worlds/purge-damaged",
}


def _holds_application_lock(node: ast.With) -> bool:
    return any(
        isinstance(item.context_expr, ast.Attribute) and item.context_expr.attr == "lock"
        for item in node.items
    )


class LockOrderTests(unittest.TestCase):
    def test_no_route_looks_a_world_up_while_it_holds_the_application_lock(self):
        found = []
        for source in sorted(ROUTES.glob("*.py")):
            tree = ast.parse(source.read_text(encoding="utf-8"))
            for block in ast.walk(tree):
                if not (isinstance(block, ast.With) and _holds_application_lock(block)):
                    continue
                for node in ast.walk(block):
                    name = (
                        node.attr
                        if isinstance(node, ast.Attribute)
                        else node.id
                        if isinstance(node, ast.Name)
                        else None
                    )
                    if name in LOOKUPS:
                        found.append(f"{source.name}:{getattr(node, 'lineno', '?')} {name}")
        self.assertEqual(found, [], "the lifecycle lock comes before application.lock")

    def test_the_routes_that_remove_a_worlds_files_take_the_lifecycle_lock(self):
        marked = {
            path
            for table in (api_routes.GET, api_routes.SAVE)
            for path, registration in table.items()
            if registration.lifecycle
        }
        self.assertEqual(marked, LIFECYCLE)


class LockWidthTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        environment = patch.dict(
            os.environ, {"QUILTOR_HOST": "127.0.0.1", "QUILTOR_PUBLIC_URL": ""}
        )
        environment.start()
        self.addCleanup(environment.stop)
        self.server = _Server(Path(self.temp.name))
        self.addCleanup(self.temp.cleanup)
        self.addCleanup(self.server.close)

    def test_a_long_holder_of_the_application_lock_does_not_hold_up_polls_that_never_took_it(self):
        status, payload, _ = self.server.json(
            "POST", "/api/worlds/create", {"title": "Lange Sperre", "backupUrl": ""}
        )
        self.assertEqual(status, 200, payload)
        world_id = payload["world"]["id"]
        lock = self.server.application.lock
        for path in ("assistant/progress", "place-map"):
            with self.subTest(path=path):
                separator = "&" if "?" in path else "?"
                url = f"/api/{path}{separator}world={world_id}"
                answers: list[int] = []
                # A restore, simulated: it holds application.lock for as long as it runs.
                with lock:
                    reader = threading.Thread(
                        target=lambda url=url, answers=answers: answers.append(
                            self.server.json("GET", url)[0]
                        )
                    )
                    started = time.monotonic()
                    reader.start()
                    reader.join(min(5, REQUEST_TIMEOUT))
                    waited = time.monotonic() - started
                self.assertTrue(answers, f"{path} waited for application.lock ({waited:.1f} s)")


class WorkerLookupTests(unittest.TestCase):
    """F-501-3: the assistant worker looks worlds up outside HTTP, before and after a job."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        environment = patch.dict(
            os.environ, {"QUILTOR_HOST": "127.0.0.1", "QUILTOR_PUBLIC_URL": ""}
        )
        environment.start()
        self.addCleanup(environment.stop)
        self.root = Path(self.temp.name)
        self.server = _Server(self.root)
        self.addCleanup(self.temp.cleanup)
        self.addCleanup(self.server.close)
        self.paths = config.SQLitePaths.from_data_directory(self.root)

    def test_the_server_hands_its_lifecycle_lock_to_the_assistant(self):
        from quiltor.bootstrap import build_identity, build_web_application
        from quiltor.bootstrap.application import AssistantServices
        from tests.python.test_example_world_preview import _directories

        handed: dict = {}

        def capture(**kwargs):
            handed.update(kwargs)
            return AssistantServices(MagicMock(), MagicMock())

        with patch("quiltor.bootstrap.web.build_assistant_services", side_effect=capture):
            application = build_web_application(
                identity=build_identity(False),
                ensure_assistant_installed=False,
                app_directories=_directories(self.root / "other"),
            )
        self.addCleanup(application.close)
        self.assertIs(handed["lifecycle"], application.world_lifecycle)
        self.assertIs(handed["lock"], application.lock)

    def test_a_preview_left_while_the_worker_looks_it_up_stays_gone(self):
        application = self.server.application
        access = ApplicationAssistantWorldAccess(
            application.application.assistant, application.world_lifecycle
        )
        cases = (
            ("exists", worlds_adapter.schema, "initialize", lambda a, o, w: a.exists(o, w)),
            (
                "exists",
                worlds_adapter.SQLiteWorldRepository,
                "paths_for",
                lambda a, o, w: a.exists(o, w),
            ),
            ("revisions", worlds_adapter.schema, "initialize", lambda a, o, w: a.revisions(o, w)),
            ("revision", worlds_adapter.schema, "initialize", lambda a, o, w: a.revision(o, w)),
        )
        for name, target, attribute, call in cases:
            with self.subTest(call=name, pause=attribute):
                status, payload, _ = self.server.json(
                    "POST", "/api/worlds/open-example", {"lang": "de"}
                )
                self.assertEqual(status, 200, payload)
                world_id = payload["world"]["id"]
                owner = world_catalog.get_world_owner(world_id, paths=self.paths)
                reached, go = threading.Event(), threading.Event()
                original = getattr(target, attribute)

                def paused(*args, _original=original, _reached=reached, _go=go):
                    if threading.current_thread().name == "assistant-worker":
                        _reached.set()
                        _go.wait(REQUEST_TIMEOUT)
                    return _original(*args)

                left: list = []
                with patch.object(target, attribute, paused):
                    worker = threading.Thread(
                        name="assistant-worker",
                        target=lambda c=call, o=owner, w=world_id: _attempt(
                            lambda: c(access, o, w)
                        ),
                    )
                    worker.start()
                    self.assertTrue(reached.wait(REQUEST_TIMEOUT), "the lookup never paused")
                    leaving = threading.Thread(
                        target=lambda w=world_id, left=left: left.append(
                            self.server.json("POST", "/api/worlds/discard-preview", {"id": w})[1]
                        )
                    )
                    leaving.start()
                    leaving.join(0.5)  # it waits for the worker's lookup
                    go.set()
                    worker.join(REQUEST_TIMEOUT)
                    leaving.join(REQUEST_TIMEOUT)
                self.assertTrue(left and left[0]["discarded"], left)
                self.assertFalse((self.paths.worlds / f"{world_id}.sqlite3").exists())
                listed = self.server.json("GET", "/api/worlds")[1]["worlds"]
                self.assertNotIn(world_id, [world["id"] for world in listed])
                later = self.server.json("GET", f"/api/manuscript?world={world_id}")[0]
                self.assertEqual(later, 404)


class _RealServer(_Server):
    """The server as it ships: the real assistant services, no patch (F-501-5)."""

    def __init__(self, root: Path) -> None:  # the parent patches build_assistant_services
        from quiltor.bootstrap import build_identity, build_web_application
        from quiltor.hosts.web import server
        from tests.python.test_example_world_preview import _directories

        self.application = build_web_application(
            identity=build_identity(False),
            ensure_assistant_installed=False,
            app_directories=_directories(root / "data"),
        )
        self.application.prepare()
        self.httpd = server.Server(("127.0.0.1", 0), server.Handler, self.application)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()


class ProductWiringTests(unittest.TestCase):
    """F-501-5: the worker's lock and its order, on the objects the product builds."""

    TIMEOUT = 8.0

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        environment = patch.dict(
            os.environ, {"QUILTOR_HOST": "127.0.0.1", "QUILTOR_PUBLIC_URL": ""}
        )
        environment.start()
        self.addCleanup(environment.stop)
        self.root = Path(self.temp.name)
        self.server = _RealServer(self.root)
        self.hung = False
        self.addCleanup(self.temp.cleanup)
        # A deadlock leaves threads holding the locks; closing would hang behind them.
        self.addCleanup(lambda: None if self.hung else self.server.close())
        self.paths = config.SQLitePaths.from_data_directory(self.root / "data")

    def test_the_worker_and_its_log_use_the_servers_lifecycle_lock(self):
        application = self.server.application
        jobs = application.assistant_jobs
        access, log = jobs.world_access, jobs.interaction_logger
        assert isinstance(access, ApplicationAssistantWorldAccess)
        assert isinstance(log, LockedAssistantInteractionLogger)
        self.assertIs(access._lifecycle, application.world_lifecycle)
        self.assertIs(log._lifecycle, application.world_lifecycle)
        self.assertIs(log._lock, application.lock)

    def test_the_real_server_keeps_its_runtime_inside_the_test_folder(self):
        # F-501-6: with the data folder at the test root, the runtime lay beside it in %TEMP%
        # and a real start ran %TEMP%\runtime\llama-server.exe with the user's model.
        root = self.root.resolve()
        self.assertTrue(
            self.server.application.assistant_services.runtime.base.resolve().is_relative_to(root)
        )
        self.assertTrue(
            self.server.application.assistant_services.runtime.data.resolve().is_relative_to(root)
        )

    def test_recording_while_a_preview_is_being_left_does_not_deadlock(self):
        # Leaving holds world_lifecycle and is about to take app.lock; the worker records.
        # Taken as lifecycle, then app.lock, both go through; the other way round they wait
        # on each other for good.
        from quiltor.hosts.web import server

        application = self.server.application
        status, payload, _ = self.server.json("POST", "/api/worlds/open-example", {"lang": "de"})
        self.assertEqual(status, 200, payload)
        world_id = payload["world"]["id"]
        owner = world_catalog.get_world_owner(world_id, paths=self.paths)
        assert owner is not None
        inside, go = threading.Event(), threading.Event()
        read = server.Handler._read_json_body

        def paused_read(handler, *args, **kwargs):
            if handler.path.endswith("/api/worlds/discard-preview"):
                inside.set()  # the dispatch holds world_lifecycle; the route takes app.lock next
                go.wait(self.TIMEOUT)
            return read(handler, *args, **kwargs)

        left: list = []
        recorded: list = []
        with patch.object(server.Handler, "_read_json_body", paused_read):
            leaving = threading.Thread(
                target=lambda: left.append(
                    self.server.json("POST", "/api/worlds/discard-preview", {"id": world_id})[:2]
                ),
                daemon=True,
            )
            leaving.start()
            self.assertTrue(inside.wait(self.TIMEOUT), "leaving never paused")
            worker = threading.Thread(
                target=lambda: recorded.append(
                    _attempt_value(
                        lambda: application.assistant_jobs.interaction_logger.record(
                            "Frage", {"answer": "x"}, owner_sub=owner, world_id=world_id
                        )
                    )
                ),
                daemon=True,
            )
            worker.start()
            time.sleep(0.5)  # the worker reaches its locks
            go.set()
            leaving.join(self.TIMEOUT)
            worker.join(self.TIMEOUT)
        self.hung = leaving.is_alive() or worker.is_alive()
        self.assertFalse(self.hung, "leaving and recording wait on each other (lock order)")
        self.assertEqual(left[0][0], 200, left)


def _attempt(call):
    # A lookup of a world that is gone may raise; only what it leaves behind is asked.
    with contextlib.suppress(Exception):
        call()


def _attempt_value(call):
    try:
        return ("ok", call())
    except Exception as error:  # a record for a world that is gone may refuse
        return ("raised", type(error).__name__)


if __name__ == "__main__":
    unittest.main()
