"""The world lifecycle lock (T-501): its order against the application lock, and its width.

A world is looked up under `world_lifecycle`, and every route that removes, replaces or sets
aside a world's files runs under it. It is always taken before `application.lock`, never
while that is held; a lookup inside `with app.lock` would turn the order round.
"""

from __future__ import annotations

import ast
import os
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from quiltor.delivery.http import routes as api_routes
from tests.python.request_timeout import REQUEST_TIMEOUT
from tests.python.test_example_world_preview import _Server

ROUTES = Path(api_routes.__file__).parent
LOOKUPS = {"world_from_body", "resolve_world", "_resolve_world_or_respond", "world_lifecycle"}

# Every route that removes a world's files (report D-T-501, fix2). Restores, sync and
# history write into the live database in place; it never goes missing under a lookup.
LIFECYCLE = {
    "/api/worlds/open-example",
    "/api/worlds/discard-preview",
    "/api/worlds/delete",
    "/api/worlds/purge",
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
                        found.append(f"{source.name}:{getattr(node, "lineno", "?")} {name}")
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


if __name__ == "__main__":
    unittest.main()
