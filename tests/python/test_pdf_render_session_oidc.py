"""T-370: the PDF render's own session passes the public-origin check under OIDC.

quiltor.app runs OIDC with QUILTOR_PUBLIC_URL. The headless render opens the print view on
http://127.0.0.1:<port>/?renderToken=..., gets a session cookie for the requesting account
and posts /api/worlds/open from that loopback origin. Before T-370 that post was refused
with 403 and every hosted PDF export ran into its time limit.

The renderer here is a stand-in that makes exactly the print view's requests over real HTTP,
so the whole route -- book_pdf issuing the token, OidcIdentity redeeming it, the origin
check -- runs as in production. Only Chromium is left out.
"""

from __future__ import annotations

import http.client
import json
import time
import unittest
import urllib.parse
from collections.abc import Callable
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.delivery.http import routes as api_routes
from tests.python.request_timeout import REQUEST_TIMEOUT
from tests.python.test_audit268_identity_support import PUBLIC_URL, SESSION_COOKIE, HostedHarness


class RenderSessionUnderOidcTests(HostedHarness):
    def setUp(self) -> None:
        super().setUp()
        self.seen: list[tuple[str, int, dict]] = []
        self.during: Callable[[str], None] = lambda _cookie: None
        self.application.render_pdf = self._render

    def _render(self, url: str, timeout: int = 80) -> bytes:
        """What the print view does: load the page with its token, then open the world."""
        target = urllib.parse.urlsplit(url)
        origin = f"{target.scheme}://{target.netloc}"
        connection = http.client.HTTPConnection(
            target.hostname or "127.0.0.1", target.port, timeout=REQUEST_TIMEOUT
        )
        connection.request("GET", f"{target.path}?{target.query}")
        page = connection.getresponse()
        page.read()
        cookie = next(
            (
                value.split(";", 1)[0]
                for key, value in page.getheaders()
                if key.lower() == "set-cookie" and value.startswith(SESSION_COOKIE + "=")
            ),
            "",
        )
        connection.close()
        self.during(cookie)
        world = urllib.parse.parse_qs(target.query)["world"][0]
        connection = http.client.HTTPConnection(
            target.hostname or "127.0.0.1", target.port, timeout=REQUEST_TIMEOUT
        )
        connection.request(
            "POST",
            "/api/worlds/open",
            body=json.dumps({"id": world}).encode(),
            headers={"Content-Type": "application/json", "Origin": origin, "Cookie": cookie},
        )
        opened = connection.getresponse()
        body = json.loads(opened.read() or b"{}")
        connection.close()
        self.seen.append((cookie, opened.status, body))
        return b"%PDF-1.7 stand-in"

    def _export(self, session: str, world: str):
        return self.request(
            "POST",
            "/api/book.pdf",
            {"worldId": world},
            headers={"Origin": PUBLIC_URL},
            cookies={SESSION_COOKIE: session},
        )

    def test_the_render_session_opens_the_requesting_users_world_from_loopback(self) -> None:
        session = self.login("alice")
        world = self.create_world(session, "Alices Buch")

        status, _, body, _ = self._export(session, world)

        self.assertEqual(len(self.seen), 1)
        cookie, open_status, opened = self.seen[0]
        self.assertTrue(cookie, "the render token must redeem into a session cookie under OIDC")
        self.assertEqual(open_status, 200, opened)
        self.assertEqual(opened["world"]["id"], world)
        self.assertEqual(status, 200, body[:200])
        self.assertTrue(body.startswith(b"%PDF"))

    def test_the_render_session_cannot_reach_another_users_world(self) -> None:
        alice = self.login("alice")
        alices_world = self.create_world(alice, "Alices Buch")
        bob = self.login("bob")
        bobs_world = self.create_world(bob, "Bobs Buch")

        self._export(alice, alices_world)
        cookie = self.seen[0][0]
        status, document, _, _ = self.json_request(
            "POST",
            "/api/worlds/open",
            {"id": bobs_world},
            headers={"Origin": f"http://127.0.0.1:{self.port}", "Cookie": cookie},
        )
        self.assertNotEqual(status, 200, document)

    def test_the_render_session_reads_its_world_and_nothing_else(self) -> None:
        session = self.login("alice")
        world = self.create_world(session, "Alices Buch")
        other = self.create_world(session, "Alices zweites Buch")
        owner = {SESSION_COOKIE: session}
        path = f"/api/manuscript?world={world}"
        saved: list[tuple[int, dict]] = []

        def save(_cookie: str) -> None:
            document = self.json_request("GET", path, cookies=owner)[1]
            status, answer, _, _ = self.json_request(
                "PUT", path, document, headers={"Origin": PUBLIC_URL}, cookies=owner
            )
            saved.append((status, answer))

        # A save by the author while the export runs ends neither.
        self.during = save
        status, _, body, _ = self._export(session, world)
        self.assertEqual([entry[0] for entry in saved], [200], saved)
        self.assertEqual((status, body[:4]), (200, b"%PDF"))
        headers = {"Origin": f"http://127.0.0.1:{self.port}", "Cookie": self.seen[0][0]}

        def revision() -> object:
            return self.json_request("GET", path, cookies=owner)[1]["revision"]

        before = revision()

        def ask(method: str, path: str, body: dict | None = None) -> tuple[int, dict]:
            status, document, _, _ = self.json_request(method, path, body, headers=headers)
            return status, document

        # A save by the author during the export does not end it.
        owner = {SESSION_COOKIE: session}
        path = f"/api/manuscript?world={world}"
        document = self.json_request("GET", path, cookies=owner)[1]
        status, saved, _, _ = self.json_request(
            "PUT", path, document, headers={"Origin": PUBLIC_URL}, cookies=owner
        )
        self.assertEqual(status, 200, saved)
        for path in (f"/api/manuscript?world={world}", f"/api/state?world={world}"):
            with self.subTest(read=path):
                self.assertEqual(ask("GET", path)[0], 200)
        status, listed = ask("GET", "/api/worlds")
        self.assertEqual((status, [entry["id"] for entry in listed["worlds"]]), (200, [world]))
        for method, path, body in (
            ("GET", f"/api/manuscript?world={other}", None),
            ("GET", f"/api/state?world={other}", None),
            ("POST", "/api/worlds/open", {"id": other}),
            ("GET", "/api/worlds/trash", None),
            ("GET", f"/api/project-transfer/export?world={other}", None),
            ("PUT", f"/api/state?world={world}", {"profiles": []}),
            ("PUT", f"/api/manuscript?world={world}", {"chapters": []}),
            ("POST", "/api/worlds/create", {"title": "Neu"}),
            ("POST", "/api/worlds/delete", {"id": world}),
        ):
            with self.subTest(method=method, path=path):
                status, document = ask(method, path, body)
                self.assertEqual((status, document["error"]["code"]), (403, "auth.forbidden"))
        listed = self.json_request("GET", "/api/worlds", cookies=owner)[1]["worlds"]
        self.assertEqual({entry["id"] for entry in listed}, {world, other})
        trash = self.json_request("GET", "/api/worlds/trash", cookies=owner)[1]
        self.assertEqual(trash["worlds"], [])
        self.assertEqual(revision(), before)

    def test_of_the_whole_route_table_a_render_session_is_answered_on_these_alone(self) -> None:
        open_to_it = {
            "/api/version",
            "/api/whoami",
            "/api/capabilities",
            "/api/worlds",
            "/api/manuscript",
            "/api/state",
            "/api/storyboards",
            "/api/writing-assistance/status",
        }
        session = self.login("alice")
        world = self.create_world(session, "Alices Buch")
        self._export(session, world)
        headers = {"Origin": f"http://127.0.0.1:{self.port}", "Cookie": self.seen[0][0]}
        self.assertLessEqual(open_to_it, set(api_routes.GET))

        for method, table, allowed in (
            ("GET", api_routes.GET, open_to_it),
            ("POST", api_routes.SAVE, {"/api/worlds/open"}),
        ):
            for path in sorted(table):
                with self.subTest(method=method, path=path):
                    status, _, _, _ = self.request(
                        method,
                        f"{path}?world={world}",
                        {"id": world} if method == "POST" else None,
                        headers=headers,
                    )
                    self.assertEqual(status, 200 if path in allowed else 403)

    def test_the_render_opens_its_world_without_bringing_back_or_sweeping(self) -> None:
        session = self.login("alice")
        world = self.create_world(session, "Alices Buch")
        worlds = type(self.application.application.worlds)
        with (
            patch.object(worlds, "bring_back", autospec=True) as back,
            patch.object(type(self.application), "world_opened", autospec=True) as opened,
        ):
            self._export(session, world)
            self.assertEqual(self.seen[0][1], 200, self.seen[0][2])
            self.assertEqual((back.call_count, opened.call_count), (0, 0))
            # The author's own opening still does both.
            self.json_request(
                "POST",
                "/api/worlds/open",
                {"id": world},
                headers={"Origin": PUBLIC_URL},
                cookies={SESSION_COOKIE: session},
            )
            self.assertEqual((back.call_count, opened.call_count), (1, 1))

    def test_the_limit_holds_for_as_long_as_the_session_is_accepted(self) -> None:
        session = self.login("alice")
        world = self.create_world(session, "Alices Buch")
        self._export(session, world)
        headers = {"Cookie": self.seen[0][0]}
        lifetime = self.application.identity.render_tokens.ttl_seconds
        # Second 90 by the wall clock while the session store, on its own clock, still
        # takes the session: the two need not agree.
        with patch("time.time", return_value=time.time() + lifetime + 1):
            self.assertEqual(
                self.request("GET", "/api/worlds/trash", headers=headers)[0],
                403,
            )
        self.clock.advance(lifetime + 1)
        self.assertEqual(self.request("GET", "/api/worlds/trash", headers=headers)[0], 401)

    def test_an_ordinary_oidc_session_is_still_refused_from_the_loopback_origin(self) -> None:
        session = self.login("alice")
        world = self.create_world(session)
        status, document, _, _ = self.json_request(
            "POST",
            "/api/worlds/open",
            {"id": world},
            headers={"Origin": f"http://127.0.0.1:{self.port}"},
            cookies={SESSION_COOKIE: session},
        )
        self.assertEqual(status, 403)
        self.assertEqual(document["error"]["code"], "request.untrusted_origin")


if __name__ == "__main__":
    unittest.main()
