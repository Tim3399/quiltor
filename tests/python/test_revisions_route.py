"""`GET /api/revisions`: what is stored, as three numbers of one moment (T-447, D-370)."""

from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import _isolation  # noqa: F401

from tests.python.test_audit268_identity_support import SESSION_COOKIE, HostedHarness
from tests.python.test_example_world_preview import _Server

KINDS = {"manuscript": "manuscript", "state": "figures", "storyboards": "storyboards"}


class RevisionsRouteTests(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.root = Path(temp.name)
        environment = patch.dict(
            os.environ, {"QUILTOR_HOST": "127.0.0.1", "QUILTOR_PUBLIC_URL": ""}
        )
        environment.start()
        self.addCleanup(environment.stop)
        self.server = _Server(self.root)
        self.addCleanup(temp.cleanup)
        self.addCleanup(self.server.close)

    def _create(self) -> str:
        _, answer, _ = self.server.json(
            "POST", "/api/worlds/create", {"title": "Hafen", "backupUrl": ""}
        )
        return answer["world"]["id"]

    def _revisions(self, world: str):
        return self.server.json("GET", f"/api/revisions?world={world}")

    def _read_all(self, world: str) -> dict[str, int]:
        return {
            kind: self.server.json("GET", f"/api/{path}?world={world}")[1]["revision"]
            for path, kind in KINDS.items()
        }

    def test_it_names_the_revision_of_every_document_and_nothing_else(self) -> None:
        world = self._create()
        _, envelope, headers = self.server.json("GET", f"/api/manuscript?world={world}")
        status, _, _ = self.server.json(
            "PUT", f"/api/manuscript?world={world}", envelope, {"If-Match": headers["ETag"]}
        )
        self.assertEqual(status, 200)
        status, answer, headers = self._revisions(world)
        self.assertEqual(status, 200, answer)
        self.assertEqual(answer, {"ok": True, "revisions": self._read_all(world)})
        self.assertNotEqual(answer["revisions"]["manuscript"], answer["revisions"]["figures"])
        self.assertEqual(headers["Cache-Control"], "no-store")

    def test_the_three_are_read_under_one_hold_of_the_application_lock(self) -> None:
        world = self._create()
        application = self.server.application
        repository = application.application.documents._documents
        held: list[bool] = []
        read = repository.revision_checkpoint

        def checkpoint(database):
            free = application.lock.acquire(blocking=False)
            if free:
                application.lock.release()
            held.append(not free)
            return read(database)

        with patch.object(repository, "revision_checkpoint", checkpoint):
            self.assertEqual(self._revisions(world)[0], 200)
        self.assertEqual(held, [True])

    def test_asking_leaves_a_preview_a_preview(self) -> None:
        _, opened, _ = self.server.json("POST", "/api/worlds/open-example", {"lang": "de"})
        world = opened["world"]["id"]
        before = self._read_all(world)
        for _ in range(2):
            self.assertEqual(self._revisions(world)[1]["revisions"], before)
        _, left, _ = self.server.json("POST", "/api/worlds/discard-preview", {"id": world})
        self.assertTrue(left["discarded"], "asking must not make it a real world")

    def test_a_world_in_the_trash_and_an_unknown_one_are_not_found(self) -> None:
        world = self._create()
        self.server.json("POST", "/api/worlds/delete", {"id": world})
        for missing in (world, "a" * 32):
            self.assertEqual(self._revisions(missing)[0], 404, missing)

    def test_a_missing_file_is_not_found_and_not_made(self) -> None:
        # The repository would answer the floor, or zeros: revisions no document ever had.
        world = self._create()
        documents = self.server.application.application.documents
        database = self.root / "nowhere.sqlite3"
        with self.assertRaises(FileNotFoundError):
            documents.revisions(database)
        self.assertFalse(database.exists())
        with patch.object(documents, "revisions", side_effect=FileNotFoundError("gone")):
            self.assertEqual(self._revisions(world)[0], 404)


class RevisionsAccessTests(HostedHarness):
    def test_only_the_owner_may_ask(self) -> None:
        alice, bob = self.login("alice"), self.login("bob")
        path = f"/api/revisions?world={self.create_world(alice)}"
        self.assertEqual(self.json_request("GET", path, cookies={SESSION_COOKIE: alice})[0], 200)
        self.assertEqual(self.json_request("GET", path, cookies={SESSION_COOKIE: bob})[0], 403)
        self.assertEqual(self.json_request("GET", path)[0], 401)


if __name__ == "__main__":
    unittest.main()
