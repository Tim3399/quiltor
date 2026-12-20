"""Create a world, import a project or a manuscript: the repeat of a request whose answer was
lost finds its world (T-431, routes).

Run against the hosted harness, because the quota and two accounts are part of what is
checked. A file system without hard links is imitated by making `os.link` fail; that is not a
real exFAT drive.
"""

from __future__ import annotations

import base64
import hashlib
import os
import threading
import unittest
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.application.worlds.errors import WorldRequestClaimed
from tests.python.test_audit268_identity_support import SESSION_COOKIE, HostedHarness

KEY = "0123abcd-4567-89ab-cdef-0123456789ab"
OTHER_KEY = "89abcdef-4567-89ab-cdef-0123456789ab"
REQUEST_ID = "014e8d4c-0dc7-4e7a-8854-e8f4c9ddc828"
TEXT = "# Der Hafen\n\nDer Morgen lag still über dem Hafen.\n".encode()
NO_LINKS = OSError(1, "Incorrect function")


def world_catalog_path(case: HostedHarness, world_id: str):
    """The world's database file in the harness's data folder."""
    return next(case.root.rglob(f"{world_id}.sqlite3"))


def file_state(path) -> tuple[str, int, int]:
    """What shows that a file was not written again: content, time and identity."""
    stat = path.stat()
    return hashlib.sha256(path.read_bytes()).hexdigest(), stat.st_mtime_ns, stat.st_ino


class RoutesCase(HostedHarness):
    def setUp(self) -> None:
        super().setUp()
        self.alice = self.login("alice")
        self.bob = self.login("bob")

    def _cookies(self, session: str) -> dict[str, str]:
        return {SESSION_COOKIE: session}

    def _worlds(self, session: str) -> list[dict]:
        _, document, _, _ = self.json_request("GET", "/api/worlds", cookies=self._cookies(session))
        return document["worlds"]

    def _create(self, session: str, title: str = "Atlas", key: str | None = KEY):
        body = {"title": title, "backupUrl": ""}
        if key is not None:
            body["requestKey"] = key
        return self.json_request("POST", "/api/worlds/create", body, cookies=self._cookies(session))

    def _trash(self, session: str, world_id: str) -> None:
        status, _, _, _ = self.json_request(
            "POST", "/api/worlds/delete", {"id": world_id}, cookies=self._cookies(session)
        )
        self.assertEqual(status, 200)

    def _code(self, document) -> str:
        return document["error"]["code"]


class CreateWorldTests(RoutesCase):
    def test_the_same_request_twice_answers_with_the_same_world(self) -> None:
        first = self._create(self.alice)
        again = self._create(self.alice)
        self.assertEqual((first[0], again[0]), (200, 200))
        self.assertEqual(first[1]["world"]["id"], again[1]["world"]["id"])
        self.assertEqual(len(self._worlds(self.alice)), 1)

    def test_without_a_key_every_call_makes_a_world_and_no_staging_is_used(self) -> None:
        with patch("os.link", wraps=os.link) as link:
            self._create(self.alice, key=None)
            self._create(self.alice, key=None)
        link.assert_not_called()
        self.assertEqual(len(self._worlds(self.alice)), 2)

    def test_two_real_creations_with_the_same_title_are_two_worlds(self) -> None:
        first = self._create(self.alice, key=KEY)
        second = self._create(self.alice, key=OTHER_KEY)
        self.assertNotEqual(first[1]["world"]["id"], second[1]["world"]["id"])
        self.assertEqual(len(self._worlds(self.alice)), 2)

    def test_a_second_publisher_that_missed_the_lookup_gets_the_world_and_does_not_replace_it(
        self,
    ) -> None:
        first = self._create(self.alice)
        path = world_catalog_path(self, first[1]["world"]["id"])
        before = file_state(path)
        with patch(
            "quiltor.application.worlds.use_cases.WorldUseCases.find_requested",
            return_value=None,
        ):
            again = self._create(self.alice)
        self.assertEqual((again[0], again[1]["world"]["id"]), (200, first[1]["world"]["id"]))
        self.assertEqual(file_state(path), before)

    def test_the_same_key_for_another_title_is_a_conflict(self) -> None:
        self._create(self.alice)
        status, document, _, _ = self._create(self.alice, title="Other")
        self.assertEqual((status, self._code(document)), (409, "world.conflicting_request"))
        self.assertEqual(len(self._worlds(self.alice)), 1)

    def test_a_key_of_the_wrong_shape_is_ignored(self) -> None:
        for bad in ("short", "has spaces in it!", "x" * 65, 12345678):
            with self.subTest(key=bad):
                answer = self._create(self.alice, key=bad)  # pyright: ignore[reportArgumentType]
                self.assertEqual(answer[0], 200)
        self.assertEqual(len(self._worlds(self.alice)), 4)

    def test_another_account_with_the_same_key_gets_a_world_of_its_own(self) -> None:
        mine = self._create(self.alice)
        theirs = self._create(self.bob)
        self.assertNotEqual(mine[1]["world"]["id"], theirs[1]["world"]["id"])
        self.assertEqual(len(self._worlds(self.bob)), 1)

    def test_without_hard_links_a_world_is_made_and_found_again(self) -> None:
        with patch("os.link", side_effect=NO_LINKS):
            first = self._create(self.alice)
            again = self._create(self.alice)
        self.assertEqual((first[0], again[0]), (200, 200))
        self.assertEqual(first[1]["world"]["id"], again[1]["world"]["id"])

    def test_two_calls_with_one_key_at_the_same_moment_make_one_world(self) -> None:
        answers: list[tuple[int, str]] = []
        barrier = threading.Barrier(2)

        def call() -> None:
            barrier.wait()
            status, document, _, _ = self._create(self.alice)
            answers.append((status, document["world"]["id"] if status == 200 else ""))

        threads = [threading.Thread(target=call) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=30)
        self.assertEqual([status for status, _ in answers], [200, 200])
        self.assertEqual(len({world for _, world in answers}), 1)
        self.assertEqual(len(self._worlds(self.alice)), 1)

    def test_two_calls_with_different_keys_under_the_limit_make_exactly_one_world(self) -> None:
        # One world below the limit: the quota check and the creation are one step under the
        # application lock, so only one of the two gets the last place.
        with patch.dict("os.environ", {"QUILTOR_MAX_WORLDS_PER_ACCOUNT": "2"}):
            self._create(self.alice, key=None)
            answers: list[int] = []
            barrier = threading.Barrier(2)

            def call(key: str) -> None:
                barrier.wait()
                answers.append(self._create(self.alice, title=key, key=key)[0])

            threads = [threading.Thread(target=call, args=(key,)) for key in (KEY, OTHER_KEY)]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(timeout=30)
            self.assertEqual(sorted(answers), [200, 403])
            self.assertEqual(len(self._worlds(self.alice)), 2)

    def test_at_the_limit_a_repeat_is_answered_and_a_new_request_is_refused(self) -> None:
        with patch.dict("os.environ", {"QUILTOR_MAX_WORLDS_PER_ACCOUNT": "2"}):
            self._create(self.alice, key=None)
            first = self._create(self.alice)
            again = self._create(self.alice)
            self.assertEqual((first[0], again[0]), (200, 200))
            self.assertEqual(first[1]["world"]["id"], again[1]["world"]["id"])
            status, document, _, _ = self._create(self.alice, key=OTHER_KEY)
            self.assertEqual((status, self._code(document)), (403, "world.quota"))
            self.assertEqual(len(self._worlds(self.alice)), 2)

    def test_a_world_in_the_trash_is_not_answered_with_and_a_new_key_makes_a_new_one(self) -> None:
        first = self._create(self.alice)
        self._trash(self.alice, first[1]["world"]["id"])
        status, document, _, _ = self._create(self.alice)
        self.assertEqual((status, self._code(document)), (503, "world.request_claimed"))
        fresh = self._create(self.alice, key=OTHER_KEY)
        self.assertEqual(fresh[0], 200)
        self.assertNotEqual(fresh[1]["world"]["id"], first[1]["world"]["id"])


class ProjectImportTests(RoutesCase):
    def setUp(self) -> None:
        super().setUp()
        self.source = self._create(self.alice, title="Quelle", key=None)[1]["world"]["id"]
        self.archive = self._export(self.source)

    def _export(self, world_id: str) -> bytes:
        status, _, data, _ = self.request(
            "GET",
            f"/api/project-transfer/export?world={world_id}",
            cookies=self._cookies(self.alice),
        )
        self.assertEqual(status, 200)
        return data

    def _import(self, archive: bytes | None = None, key: str | None = KEY, session=None):
        headers = {"Content-Type": "application/zip"}
        if key is not None:
            headers["Idempotency-Key"] = key
        return self.json_request(
            "POST",
            "/api/project-transfer/import",
            raw=self.archive if archive is None else archive,
            headers=headers,
            cookies=self._cookies(session or self.alice),
        )

    def test_the_same_request_twice_answers_with_the_same_world(self) -> None:
        first, again = self._import(), self._import()
        self.assertEqual((first[0], again[0]), (201, 201))
        self.assertEqual(first[1]["world"]["id"], again[1]["world"]["id"])
        self.assertEqual(len(self._worlds(self.alice)), 2)

    def test_without_a_key_every_call_makes_a_world(self) -> None:
        self._import(key=None)
        self._import(key=None)
        self.assertEqual(len(self._worlds(self.alice)), 3)

    def test_the_same_file_under_two_keys_is_two_worlds_as_a_copy(self) -> None:
        first, second = self._import(key=KEY), self._import(key=OTHER_KEY)
        self.assertNotEqual(first[1]["world"]["id"], second[1]["world"]["id"])
        self.assertEqual(len(self._worlds(self.alice)), 3)

    def test_the_same_key_for_another_archive_is_a_conflict(self) -> None:
        self._import()
        other_source = self._create(self.alice, title="Andere", key=None)[1]["world"]["id"]
        status, document, _, _ = self._import(archive=self._export(other_source))
        self.assertEqual((status, self._code(document)), (409, "world.conflicting_request"))

    def test_a_second_publisher_that_missed_the_lookup_gets_the_world_and_does_not_replace_it(
        self,
    ) -> None:
        # Another process (or a window between the lookup and the publishing) must meet the
        # world that is there: the file is left as it was, byte for byte.
        first = self._import()
        path = world_catalog_path(self, first[1]["world"]["id"])
        before = file_state(path)
        with patch(
            "quiltor.application.project_transfer.use_cases.ProjectTransferUseCases.find_requested",
            return_value=None,
        ):
            again = self._import()
        self.assertEqual((again[0], again[1]["world"]["id"]), (201, first[1]["world"]["id"]))
        self.assertEqual(file_state(path), before)

    def test_a_held_claim_answers_with_the_world_when_it_is_there_and_is_a_claim_when_not(
        self,
    ) -> None:
        held = patch(
            "quiltor.infrastructure.persistence.project_archive.publish_exclusively",
            side_effect=WorldRequestClaimed,
        )
        with held:
            status, document, _, _ = self._import()
        self.assertEqual((status, self._code(document)), (503, "world.request_claimed"))
        first = self._import()
        with (
            held,
            patch(
                "quiltor.application.project_transfer.use_cases.ProjectTransferUseCases.find_requested",
                return_value=None,
            ),
        ):
            again = self._import()
        self.assertEqual((again[0], again[1]["world"]["id"]), (201, first[1]["world"]["id"]))

    def test_a_key_of_the_wrong_shape_is_ignored(self) -> None:
        self.assertEqual(self._import(key="short")[0], 201)
        self.assertEqual(self._import(key="short")[0], 201)
        self.assertEqual(len(self._worlds(self.alice)), 3)

    def test_without_hard_links_the_project_is_imported_and_found_again(self) -> None:
        with patch("os.link", side_effect=NO_LINKS):
            first, again = self._import(), self._import()
        self.assertEqual((first[0], again[0]), (201, 201))
        self.assertEqual(first[1]["world"]["id"], again[1]["world"]["id"])

    def test_at_the_limit_a_repeat_is_answered_and_a_new_request_is_refused(self) -> None:
        with patch.dict("os.environ", {"QUILTOR_MAX_WORLDS_PER_ACCOUNT": "2"}):
            first, again = self._import(), self._import()
            self.assertEqual((first[0], again[0]), (201, 201))
            status, document, _, _ = self._import(key=OTHER_KEY)
            self.assertEqual((status, self._code(document)), (403, "world.quota"))

    def test_a_world_in_the_trash_is_not_answered_with(self) -> None:
        first = self._import()
        self._trash(self.alice, first[1]["world"]["id"])
        status, document, _, _ = self._import()
        self.assertEqual((status, self._code(document)), (503, "world.request_claimed"))
        self.assertEqual(self._import(key=OTHER_KEY)[0], 201)

    def test_another_account_with_the_same_key_gets_a_world_of_its_own(self) -> None:
        mine = self._import()
        theirs = self._import(session=self.bob)
        self.assertEqual(theirs[0], 201)
        self.assertNotEqual(mine[1]["world"]["id"], theirs[1]["world"]["id"])


class ManuscriptImportTests(RoutesCase):
    def _payload(self, title: str = "Hafen", request_id: str = REQUEST_ID) -> dict:
        body = {"fileName": "h.md", "dataBase64": base64.b64encode(TEXT).decode()}
        _, document, _, _ = self.json_request(
            "POST",
            "/api/manuscript-import/v2/preview",
            body,
            cookies=self._cookies(self.alice),
        )
        return {
            **body,
            "sourceSha256": hashlib.sha256(TEXT).hexdigest(),
            "title": title,
            "chapters": [
                {"sourceIndexes": c["sourceIndexes"], "title": c["title"], "folderPath": []}
                for c in document["preview"]["chapters"]
            ],
            "acknowledgedWarnings": [],
            "requestId": request_id,
        }

    def _import(self, payload: dict):
        return self.json_request(
            "POST",
            "/api/manuscript-import/v2/import",
            payload,
            cookies=self._cookies(self.alice),
        )

    def test_at_the_limit_the_repeat_of_a_finished_import_is_answered(self) -> None:
        with patch.dict("os.environ", {"QUILTOR_MAX_WORLDS_PER_ACCOUNT": "2"}):
            self._create(self.alice, key=None)
            payload = self._payload()
            first, again = self._import(payload), self._import(payload)
            self.assertEqual((first[0], again[0]), (201, 201))
            self.assertEqual(first[1]["world"]["id"], again[1]["world"]["id"])
            self.assertEqual(len(self._worlds(self.alice)), 2)

    def test_at_the_limit_a_repeat_with_another_spelling_of_the_request_id_is_answered(
        self,
    ) -> None:
        # `exists` and `publish` must name the same world, whatever the spelling of the UUID.
        with patch.dict("os.environ", {"QUILTOR_MAX_WORLDS_PER_ACCOUNT": "2"}):
            self._create(self.alice, key=None)
            first = self._import(self._payload())
            for spelling in (REQUEST_ID.upper(), REQUEST_ID.replace("-", ""), f"{{{REQUEST_ID}}}"):
                with self.subTest(spelling=spelling):
                    again = self._import(self._payload(request_id=spelling))
                    self.assertEqual(
                        (again[0], again[1]["world"]["id"]), (201, first[1]["world"]["id"])
                    )
            self.assertEqual(len(self._worlds(self.alice)), 2)

    def test_at_the_limit_a_new_request_is_refused(self) -> None:
        with patch.dict("os.environ", {"QUILTOR_MAX_WORLDS_PER_ACCOUNT": "2"}):
            self._create(self.alice, key=None)
            self._import(self._payload())
            status, document, _, _ = self._import(
                self._payload(request_id="89abcdef-4567-89ab-cdef-0123456789ab")
            )
            self.assertEqual((status, self._code(document)), (403, "world.quota"))

    def test_at_the_limit_the_same_request_id_for_other_data_is_a_conflict_not_an_answer(
        self,
    ) -> None:
        with patch.dict("os.environ", {"QUILTOR_MAX_WORLDS_PER_ACCOUNT": "2"}):
            self._create(self.alice, key=None)
            self._import(self._payload())
            status, document, _, _ = self._import(self._payload(title="Anderer Titel"))
            self.assertEqual(
                (status, self._code(document)), (409, "manuscript_import.conflicting_request")
            )

    def test_a_held_claim_answers_with_the_world_when_it_is_there_and_is_a_claim_when_not(
        self,
    ) -> None:
        payload = self._payload()
        held = patch(
            "quiltor.infrastructure.persistence.manuscript_import.publish_exclusively",
            side_effect=WorldRequestClaimed,
        )
        with held:
            status, document, _, _ = self._import(payload)
        self.assertEqual((status, self._code(document)), (503, "world.request_claimed"))
        first = self._import(payload)
        with held:
            again = self._import(payload)
        self.assertEqual((again[0], again[1]["world"]["id"]), (201, first[1]["world"]["id"]))

    def test_without_hard_links_the_manuscript_is_imported(self) -> None:
        payload = self._payload()
        with patch("os.link", side_effect=NO_LINKS):
            first, again = self._import(payload), self._import(payload)
        self.assertEqual((first[0], again[0]), (201, 201))
        self.assertEqual(first[1]["world"]["id"], again[1]["world"]["id"])
        self.assertEqual(len(self._worlds(self.alice)), 1)

    def test_a_world_in_the_trash_is_not_answered_with(self) -> None:
        payload = self._payload()
        first = self._import(payload)
        self._trash(self.alice, first[1]["world"]["id"])
        status, document, _, _ = self._import(payload)
        self.assertEqual((status, self._code(document)), (503, "world.request_claimed"))


if __name__ == "__main__":
    unittest.main()
