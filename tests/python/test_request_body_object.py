"""A JSON body that is no object is the caller's mistake, never a failure of the server (T-516)."""

from __future__ import annotations

import http.client
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.delivery.http import routes as api_routes
from quiltor.delivery.http.request_bodies import BodyNotAnObject, json_object
from tests.python.request_timeout import REQUEST_TIMEOUT
from tests.python.test_example_world_preview import _Server

BODIES = {"list": [], "filled list": [{"id": "x"}], "null": None, "text": "id", "number": 5}

# These answer `request.invalid`; before, they failed with a 5xx.
REFUSING = (
    "/api/worlds/create",
    "/api/worlds/open",
    "/api/worlds/delete",
    "/api/worlds/restore",
    "/api/worlds/purge",
    "/api/worlds/purge-damaged",
    "/api/backups/damaged/restore",
    "/api/writing-assistance/lookup",
    "/api/writing-assistance/check",
    "/api/writing-assistance/style",
)

# Read no body, or no JSON; an installation is not started by a test.
WITHOUT_JSON = {
    "/api/assistant/install",
    "/api/writing-assistance/install",
    "/api/writing-assistance/grammar/install",
    "/api/backup/login",
    "/api/backup/logout",
    "/api/project-transfer/preview",
    "/api/project-transfer/import",
    "/logout",
}


class JsonObjectTests(unittest.TestCase):
    def test_an_object_passes_and_is_the_same_one(self) -> None:
        payload = {"id": "x"}
        self.assertIs(json_object(payload), payload)
        self.assertEqual(json_object({}), {})

    def test_anything_else_is_refused(self) -> None:
        for name, body in BODIES.items():
            with self.subTest(body=name), self.assertRaises(BodyNotAnObject):
                json_object(body)


class BodyThatIsNoObjectTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        environment = patch.dict(
            os.environ,
            {
                "QUILTOR_HOST": "127.0.0.1",
                "QUILTOR_PUBLIC_URL": "",
                # Nobody listens there; without an address the restore stops before the body matters.
                "QUILTOR_BACKUP_URL": "http://127.0.0.1:9",
            },
        )
        environment.start()
        self.addCleanup(environment.stop)
        self.server = _Server(Path(self.temp.name))
        self.addCleanup(self.server.close)
        _, answer, _ = self.server.json(
            "POST", "/api/worlds/create", {"title": "Welt", "backupUrl": ""}
        )
        self.world = answer["world"]["id"]

    def _worlds(self) -> tuple[object, object]:
        return (
            self.server.json("GET", "/api/worlds")[1],
            self.server.json("GET", "/api/worlds/trash")[1],
        )

    def _send(self, path: str, body: object) -> tuple[int, str | None]:
        # Not through `_Server.json`: there None means "no body", here it is the JSON null.
        connection = http.client.HTTPConnection(
            "127.0.0.1", self.server.port, timeout=REQUEST_TIMEOUT
        )
        connection.request(
            "POST", path, json.dumps(body).encode(), {"Content-Type": "application/json"}
        )
        response = connection.getresponse()
        answer = json.loads(response.read())
        connection.close()
        return response.status, (answer.get("error") or {}).get("code")

    def test_is_refused_as_an_invalid_request_and_changes_nothing(self) -> None:
        before = self._worlds()
        for path in REFUSING:
            for name, body in BODIES.items():
                with self.subTest(path=path, body=name):
                    self.assertEqual(self._send(path, body), (400, "request.invalid"))
        self.assertEqual(self._worlds(), before)

    def test_the_restore_from_the_backup_server_refuses_it_like_an_unreadable_one(self) -> None:
        for name, body in BODIES.items():
            with self.subTest(body=name):
                self.assertEqual(
                    self._send("/api/backup/restore", body), (400, "backup.request_invalid")
                )

    def test_no_route_that_reads_json_fails_over_it(self) -> None:
        unknown = WITHOUT_JSON - set(api_routes.SAVE)
        self.assertEqual(unknown, set(), "a route named here no longer exists")
        before = self._worlds()
        for path, registration in sorted(api_routes.SAVE.items()):
            if path in WITHOUT_JSON:
                continue
            target = f"{path}?world={self.world}" if registration.world else path
            for name, body in BODIES.items():
                with self.subTest(path=path, body=name):
                    status, code = self._send(target, body)
                    self.assertLess(status, 500, code)
        self.assertEqual(self._worlds(), before)


if __name__ == "__main__":
    unittest.main()
