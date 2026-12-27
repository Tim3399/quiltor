"""T-268 phase 4, group C: resource limits of the web server and its routes.

S268-102 (thread cap, relay poll cap, body timeout), S268-103 (grammar check per account),
S268-9 (worlds per account). All run against the hosted harness; no LanguageTool is needed,
the check is stubbed behind the limit.
"""

from __future__ import annotations

import base64
import http.client
import socket
import threading
import time
import unittest
from types import SimpleNamespace
from typing import cast
from unittest.mock import PropertyMock, patch

import _isolation  # noqa: F401

from quiltor.bootstrap.web import AssistantRouteServices
from quiltor.delivery.http import world_quota
from quiltor.delivery.http.routes import writing_assistance
from quiltor.hosts.web import server
from tests.python.request_timeout import REQUEST_TIMEOUT
from tests.python.test_audit268_identity_support import SESSION_COOKIE, HostedHarness

CHECK = "/api/writing-assistance/check"
OK_RESULT = {"ok": True, "matches": []}

ONE_PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="


class GrammarLimitTests(HostedHarness):
    def setUp(self) -> None:
        super().setUp()
        # The limiter is process-wide; every test starts with an empty one.
        patcher = patch.object(
            writing_assistance, "grammar_limiter", writing_assistance.GrammarLimiter()
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def _check(self, session: str):
        return self.json_request(
            "POST",
            CHECK,
            {"language": "de-DE", "text": "Hallo Welt.", "customWords": []},
            cookies={SESSION_COOKIE: session},
        )

    def test_a_second_concurrent_check_of_one_account_is_refused_with_retry_after(self) -> None:
        alice = self.login("alice")
        # A second session of the same account: within one session the newer check takes the
        # older one's place instead (F-268-20, test_audit268_r2_c.py).
        alice_elsewhere = self.login("alice")
        bob = self.login("bob")
        entered = threading.Event()
        release = threading.Event()

        def slow_check(language, text, words):
            entered.set()
            release.wait(10)
            return OK_RESULT

        results: list[int] = []
        with (
            patch.dict("os.environ", {"QUILTOR_GRAMMAR_MAX_CONCURRENT": "1"}),
            patch.object(self.application.writing_assistance, "check", slow_check),
        ):
            first = threading.Thread(target=lambda: results.append(self._check(alice)[0]))
            first.start()
            self.assertTrue(entered.wait(5))
            status, document, headers, _ = self._check(alice_elsewhere)
            self.assertEqual(status, 429)
            self.assertEqual(document["error"]["code"], "writing_assistance.rate_limited")
            self.assertTrue(headers["retry-after"].isdigit())
            # Another account is not affected by alice's running check.
            release.set()
            self.assertEqual(self._check(bob)[0], 200)
            first.join(10)
        self.assertEqual(results, [200])
        # Once the first check is done the slot is free again.
        with patch.object(self.application.writing_assistance, "check", lambda *a: OK_RESULT):
            self.assertEqual(self._check(alice)[0], 200)

    def test_checks_over_the_rate_are_refused_until_the_window_has_passed(self) -> None:
        alice = self.login("alice")
        with (
            patch.dict("os.environ", {"QUILTOR_GRAMMAR_MAX_PER_MINUTE": "2"}),
            patch.object(self.application.writing_assistance, "check", lambda *a: OK_RESULT),
        ):
            self.assertEqual([self._check(alice)[0] for _ in range(2)], [200, 200])
            status, _, headers, _ = self._check(alice)
            self.assertEqual(status, 429)
            self.assertGreaterEqual(int(headers["retry-after"]), 1)


class WorldQuotaTests(HostedHarness):
    def _create(self, session: str):
        return self.json_request(
            "POST",
            "/api/worlds/create",
            {"title": "W", "backupUrl": ""},
            cookies={SESSION_COOKIE: session},
        )

    def test_the_number_of_worlds_per_account_is_capped_but_not_for_others(self) -> None:
        alice = self.login("alice")
        bob = self.login("bob")
        with patch.dict("os.environ", {"QUILTOR_MAX_WORLDS_PER_ACCOUNT": "2"}):
            self.assertEqual([self._create(alice)[0] for _ in range(2)], [200, 200])
            status, document, _, _ = self._create(alice)
            self.assertEqual(status, 403)
            self.assertEqual(document["error"]["code"], "world.quota")
            self.assertEqual(self._create(bob)[0], 200)

    def test_the_total_size_of_an_accounts_worlds_is_capped(self) -> None:
        alice = self.login("alice")
        with patch.dict("os.environ", {"QUILTOR_MAX_WORLD_BYTES_PER_ACCOUNT": "1"}):
            self.assertEqual(self._create(alice)[0], 200)
            # The first world's SQLite file alone is more than one byte.
            status, document, _, _ = self._create(alice)
            self.assertEqual(status, 403)
            self.assertEqual(document["error"]["code"], "world.quota")


class PreviewQuotaTests(HostedHarness):
    """T-551: previews of the example world have a limit of their own and count in bytes."""

    def setUp(self) -> None:
        env = patch.dict(
            "os.environ",
            {"QUILTOR_MAX_PREVIEWS_PER_ACCOUNT": "2", "QUILTOR_MAX_WORLDS_PER_ACCOUNT": "2"},
        )
        env.start()
        self.addCleanup(env.stop)
        super().setUp()
        self.alice = self.login("alice")

    def _preview(self, session: str):
        return self.json_request(
            "POST", "/api/worlds/open-example", {"lang": "de"}, cookies={SESSION_COOKIE: session}
        )

    def _files(self) -> int:
        return len(list(self.application.data_directory.rglob("*.sqlite3")))

    def test_a_preview_over_the_limit_is_refused_and_makes_no_file(self) -> None:
        self.assertEqual([self._preview(self.alice)[0] for _ in range(2)], [200, 200])
        files = self._files()

        status, document, _, _ = self._preview(self.alice)

        self.assertEqual((status, document["error"]["code"]), (403, "world.preview_quota"))
        self.assertEqual(self._files(), files)
        self.assertEqual(self._preview(self.login("bob"))[0], 200)

    def test_parallel_requests_stay_within_the_limit(self) -> None:
        answers: list[int] = []
        threads = [
            threading.Thread(target=lambda: answers.append(self._preview(self.alice)[0]))
            for _ in range(6)
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=60)

        self.assertEqual(sorted(answers), [200, 200, 403, 403, 403, 403])

    def test_the_bytes_of_a_preview_count_for_the_account(self) -> None:
        self.assertEqual(self._preview(self.alice)[0], 200)

        with patch.dict("os.environ", {"QUILTOR_MAX_WORLD_BYTES_PER_ACCOUNT": "1"}):
            status, document, _, _ = self._preview(self.alice)

        self.assertEqual((status, document["error"]["code"]), (403, "world.quota"))

    def test_a_preview_does_not_become_a_world_over_the_number_limit(self) -> None:
        self.create_world(self.alice)
        preview = self._preview(self.alice)[1]["world"]["id"]
        self.create_world(self.alice)
        path = f"/api/manuscript?world={preview}"
        cookies = {SESSION_COOKIE: self.alice}
        _, envelope, headers, _ = self.json_request("GET", path, cookies=cookies)
        envelope["payload"]["chapters"][0]["body"] += " Ein neuer Satz."

        status, document, _, _ = self.json_request(
            "POST", path, envelope, headers={"If-Match": headers["etag"]}, cookies=cookies
        )

        self.assertEqual((status, document["error"]["code"]), (403, "world.quota"))
        _, listed, _, _ = self.json_request("GET", "/api/worlds", cookies=cookies)
        self.assertNotIn(preview, [world["id"] for world in listed["worlds"]])
        _, after, _, _ = self.json_request("GET", path, cookies=cookies)
        self.assertNotIn(" Ein neuer Satz.", after["payload"]["chapters"][0]["body"])

    def _first_saves_at_once(self, saves: list[tuple[str, str]]) -> list[int]:
        """Every save has passed the check before its body is read, then all go on."""
        cookies = {SESSION_COOKIE: self.alice}
        requests = []
        for kind, world in saves:
            path = f"/api/{kind}?world={world}"
            if kind == "place-maps":
                requests.append((path, {"data": ONE_PIXEL_PNG}, {}))
                continue
            _, envelope, headers, _ = self.json_request("GET", path, cookies=cookies)
            requests.append((path, envelope, {"If-Match": headers["etag"]}))
        both = threading.Barrier(len(requests))
        read = server.Handler._read_json_body

        def reading(handler):
            body = read(handler)
            both.wait(timeout=30)
            return body

        answers: list[int] = []

        def post(path: str, envelope, headers: dict[str, str]) -> None:
            status, *_ = self.json_request("POST", path, envelope, headers=headers, cookies=cookies)
            answers.append(status)

        with patch.object(server.Handler, "_read_json_body", reading):
            threads = [threading.Thread(target=post, args=request) for request in requests]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(timeout=60)
        return sorted(answers)

    def test_two_previews_saved_at_once_add_one_world_at_the_last_place(self) -> None:
        self.create_world(self.alice)
        previews = [self._preview(self.alice)[1]["world"]["id"] for _ in range(2)]

        answers = self._first_saves_at_once([("manuscript", preview) for preview in previews])

        self.assertEqual(answers, [200, 403])
        _, listed, _, _ = self.json_request(
            "GET", "/api/worlds", cookies={SESSION_COOKIE: self.alice}
        )
        self.assertEqual(len(listed["worlds"]), 2)

    def test_a_map_upload_is_asked_again_at_the_write(self) -> None:
        self.create_world(self.alice)
        previews = [self._preview(self.alice)[1]["world"]["id"] for _ in range(2)]

        answers = self._first_saves_at_once(
            [("place-maps", previews[0]), ("manuscript", previews[1])]
        )

        self.assertEqual(answers.count(403), 1, answers)
        _, listed, _, _ = self.json_request(
            "GET", "/api/worlds", cookies={SESSION_COOKIE: self.alice}
        )
        self.assertEqual(len(listed["worlds"]), 2)

    def test_two_first_saves_of_one_preview_at_the_last_place_both_pass(self) -> None:
        self.create_world(self.alice)
        preview = self._preview(self.alice)[1]["world"]["id"]

        answers = self._first_saves_at_once([("manuscript", preview), ("storyboards", preview)])

        self.assertEqual(answers, [200, 200])

    def test_the_server_reports_how_long_a_route_held_the_lock(self) -> None:
        self.create_world(self.alice)

        observed = self.application.observability.metrics.snapshot()["observations"]

        self.assertIn(
            "/api/worlds/create",
            [o["labels"].get("route") for o in observed if o["name"] == "app_lock_hold_seconds"],
        )

    def test_the_disk_floor_and_the_preview_limit_are_for_a_hosted_server_only(self) -> None:
        worlds = SimpleNamespace(
            data_directory=self.application.data_directory,
            list=lambda owner: [],
            list_trash=lambda owner: [],
            list_previews=lambda owner: [{"id": "p"}] * 9,
        )
        local = SimpleNamespace(syncable=True, worlds=worlds)
        jobs = cast(AssistantRouteServices, self.application.route_services("/api/assistant/jobs"))

        with patch.dict("os.environ", {"QUILTOR_MIN_FREE_BYTES": str(10**18)}):
            self.assertFalse(world_quota.refuse_over_quota(None, local, "owner"))
            self.assertFalse(world_quota.refuse_over_preview_quota(None, local, "owner"))
            self.assertTrue(jobs.disk_low())
            # A local server keeps map uploads and kept versions on a full disk.
            handler = SimpleNamespace(
                application=SimpleNamespace(
                    syncable=True, application=SimpleNamespace(worlds=worlds)
                ),
                send_json=lambda *_answer: None,
            )
            self.assertFalse(world_quota.refuse_on_full_disk(handler))
            with patch.object(
                type(self.application), "syncable", new_callable=PropertyMock, return_value=True
            ):
                self.assertFalse(jobs.disk_low())


class ThreadLimitTests(HostedHarness):
    def _second_server(self, limit: int) -> tuple[server.Server, threading.Thread]:
        with patch.object(server, "MAX_HANDLER_THREADS", limit):
            httpd = server.Server(("127.0.0.1", 0), server.Handler, self.application)
        thread = threading.Thread(
            target=httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
        )
        thread.start()
        return httpd, thread

    def test_a_full_handler_pool_answers_503_with_retry_after(self) -> None:
        httpd, thread = self._second_server(1)
        port = httpd.server_address[1]
        holder = socket.create_connection(("127.0.0.1", port), timeout=REQUEST_TIMEOUT)
        try:
            holder.sendall(b"GET /api/version HTTP/1.1\r\nHost: 127.0.0.1\r\n")  # never finished
            time.sleep(0.3)
            probe = socket.create_connection(("127.0.0.1", port), timeout=REQUEST_TIMEOUT)
            try:
                reply = probe.recv(4096)
            finally:
                probe.close()
            self.assertTrue(reply.startswith(b"HTTP/1.0 503"), reply)
            self.assertIn(b"Retry-After: 5", reply)
        finally:
            holder.close()
            httpd.shutdown()
            httpd.server_close()
            thread.join(5)

    def test_a_finished_connection_gives_its_slot_back(self) -> None:
        httpd, thread = self._second_server(1)
        port = httpd.server_address[1]
        try:
            for _ in range(3):
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=REQUEST_TIMEOUT)
                conn.request("GET", "/api/version", headers={"Connection": "close"})
                conn.getresponse().read()
                conn.close()
                time.sleep(0.1)
            self.assertTrue(httpd._thread_slots.acquire(blocking=False))
        finally:
            httpd.shutdown()
            httpd.server_close()
            thread.join(5)

    def test_relay_long_polls_cannot_use_more_than_their_own_pool(self) -> None:
        alice = self.login("alice")
        world = self.create_world(alice)
        self.httpd.relay_poll_slots = threading.BoundedSemaphore(0)
        status, document, headers, _ = self.json_request(
            "GET",
            f"/api/assistant/relay/next?world={world}&job=none",
            cookies={SESSION_COOKIE: alice},
        )
        self.assertEqual(status, 503)
        self.assertEqual(document["error"]["code"], "server.busy")
        self.assertEqual(headers["retry-after"], "5")


class BodyTimeoutTests(HostedHarness):
    def test_a_body_that_never_arrives_is_given_up_on(self) -> None:
        alice = self.login("alice")
        world = self.create_world(alice)
        with patch.object(server, "BODY_RECV_TIMEOUT_SECONDS", 0.4):
            sock = socket.create_connection(("127.0.0.1", self.port), timeout=REQUEST_TIMEOUT)
            try:
                sock.sendall(
                    (
                        f"POST /api/state?world={world} HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\n"
                        f"Cookie: {SESSION_COOKIE}={alice}\r\n"
                        "Content-Type: application/json\r\nContent-Length: 1000\r\n\r\n{"
                    ).encode()
                )
                started = time.monotonic()
                reply = b""
                while chunk := sock.recv(4096):  # the server closes after giving up
                    reply += chunk
            finally:
                sock.close()
        self.assertRegex(reply[:20], rb"HTTP/1\.[01] 400", reply)
        self.assertLess(time.monotonic() - started, 5)


if __name__ == "__main__":
    unittest.main()


class WorldQuotaOnEveryWayTests(HostedHarness):
    """S268-9: every way that makes a world asks the same limit, not only /api/worlds/create."""

    def setUp(self) -> None:
        # Started before the harness and stopped after it: patch.dict restores the snapshot it
        # took, so stopping this one after the harness's own would put the harness's hosted
        # environment back into os.environ for every later test.
        env = patch.dict("os.environ", {"QUILTOR_MAX_WORLDS_PER_ACCOUNT": "1"})
        env.start()
        self.addCleanup(env.stop)
        super().setUp()
        self.alice = self.login("alice")
        self.bob = self.login("bob")
        self.create_world(self.alice)  # alice is now at her limit

    def _worlds(self, session: str) -> list[str]:
        _, document, _, _ = self.json_request(
            "GET", "/api/worlds", cookies={SESSION_COOKIE: session}
        )
        return [world["id"] for world in document["worlds"]]

    def _assert_refused(self, status: int, document) -> None:
        self.assertEqual(status, 403)
        self.assertEqual(document["error"]["code"], "world.quota")

    def _manuscript_import(self, path: str, session: str):
        return self.json_request(
            "POST",
            path,
            {
                "fileName": "x.docx",
                "dataBase64": base64.b64encode(b"x").decode("ascii"),
                "sourceSha256": "0" * 64,
                "title": "T",
                "chapters": [],
                "acknowledgedWarnings": [],
                "requestId": "r" * 16,
            },
            cookies={SESSION_COOKIE: session},
        )

    def _project_import(self, session: str):
        return self.json_request(
            "POST",
            "/api/project-transfer/import",
            raw=b"not an archive",
            headers={"Content-Type": "application/zip"},
            cookies={SESSION_COOKIE: session},
        )

    def test_the_example_world_is_refused_over_the_limit(self) -> None:
        status, document, _, _ = self.json_request(
            "POST", "/api/worlds/open-example", {"lang": "de"}, cookies={SESSION_COOKIE: self.alice}
        )
        self._assert_refused(status, document)
        status, _, _, _ = self.json_request(
            "POST", "/api/worlds/open-example", {"lang": "de"}, cookies={SESSION_COOKIE: self.bob}
        )
        self.assertEqual(status, 200)

    def test_the_manuscript_import_is_refused_over_the_limit(self) -> None:
        for path in ("/api/manuscript-import/import", "/api/manuscript-import/v2/import"):
            with self.subTest(path=path):
                status, document, _, _ = self._manuscript_import(path, self.alice)
                self._assert_refused(status, document)
                # Not the limit: bob gets past it and fails on the invalid file instead.
                status, document, _, _ = self._manuscript_import(path, self.bob)
                self.assertNotEqual(document["error"]["code"], "world.quota")

    def test_the_project_import_is_refused_over_the_limit(self) -> None:
        status, document, _, _ = self._project_import(self.alice)
        self._assert_refused(status, document)
        status, document, _, _ = self._project_import(self.bob)
        self.assertNotEqual(document["error"]["code"], "world.quota")
        self.assertEqual(len(self._worlds(self.alice)), 1)
