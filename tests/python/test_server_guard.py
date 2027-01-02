"""The local-mode request guard in server.py.

This is CSRF defence, not authentication, and having an identity does not make
it redundant -- it makes it load-bearing. A local instance hands its session to
whatever reaches the loopback port, and a browser attaches our cookie to
cross-origin requests too, so any page the user visits could borrow that session
rather than needing one of its own. A plain HTML form is a CORS-"simple" request
that never triggers a preflight. These pin the three header checks that close
that -- Host, Origin, and Content-Type -- that the Host check fires before the
identity is ever consulted, plus the fact that none of them apply to the
reverse-proxied deployment, which binds 0.0.0.0 and has OIDC in front.
"""

import http.client
import io
import json
import os
import socket
import tempfile
import time
import unittest
from pathlib import Path
from typing import Any, cast
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.bootstrap import build_identity
from quiltor.hosts.web import server
from quiltor.modules.identity.service import SESSION_COOKIE, LocalIdentity
from tests.python import late_body
from tests.python.request_timeout import REQUEST_TIMEOUT
from tests.python.serving import serve
from tests.python.web_support import build_test_application, make_directories


class _LiveLocalServerTestCase(unittest.TestCase):
    """A real server.Server with the local identity installed, storage redirected
    into a temporary directory so world creation touches nothing real."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.environment_patch = patch.dict(
            os.environ, {"QUILTOR_HOST": "127.0.0.1", "QUILTOR_PUBLIC_URL": ""}
        )
        self.environment_patch.start()

        self.application = build_test_application(build_identity(False), make_directories(root))
        self.application.prepare()

        self.httpd = server.Server(("127.0.0.1", 0), server.Handler, self.application)
        self.port = self.httpd.server_address[1]
        self.stop_server = serve(self.httpd)

    def tearDown(self):
        self.stop_server()
        self.application.close()
        self.environment_patch.stop()
        self.temp.cleanup()

    def _request(
        self, method: str, path: str, body=None, headers=None, content_type="application/json"
    ):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=REQUEST_TIMEOUT)
        hdrs = dict(headers or {})
        data = json.dumps(body).encode("utf-8") if body is not None else None
        if data is not None and content_type is not None:
            hdrs.setdefault("Content-Type", content_type)
        conn.request(method, path, body=data, headers=hdrs)
        response = conn.getresponse()
        status, raw = response.status, response.read()
        conn.close()
        return status, json.loads(raw) if raw else {}

    def _create_world(self, **kwargs):
        return self._request(
            "POST", "/api/worlds/create", body={"title": "Testwelt", "backupUrl": ""}, **kwargs
        )


class RequestsFromTheAppItselfTests(_LiveLocalServerTestCase):
    def test_same_origin_post_is_accepted(self):
        status, body = self._create_world(headers={"Origin": f"http://127.0.0.1:{self.port}"})
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])

    def test_a_request_without_an_origin_still_works(self):
        """curl, the test suite, and the CLI send no Origin. They are not the
        threat being modelled -- a browser always sends one cross-origin."""
        status, body = self._create_world()
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])

    def test_localhost_is_as_valid_a_host_as_the_loopback_ip(self):
        status, _ = self._request("GET", "/api/version", headers={"Host": f"localhost:{self.port}"})
        self.assertEqual(status, 200)

    def test_the_vite_dev_proxy_still_reaches_us(self):
        """`npm run dev` proxies /api without rewriting Host (changeOrigin is
        false by default), so requests arrive claiming localhost:5173 with a
        matching Origin. Comparing hostnames and ignoring ports is what keeps
        the everyday development workflow working."""
        status, body = self._create_world(
            headers={"Host": "localhost:5173", "Origin": "http://localhost:5173"}
        )
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])


class ForeignRequestTests(_LiveLocalServerTestCase):
    def test_cross_origin_post_is_refused(self):
        """The actual attack: a page on some other site posting to our loopback
        port. Browsers attach Origin to every cross-origin POST."""
        status, body = self._create_world(headers={"Origin": "https://evil.example"})
        self.assertEqual(status, 403)
        self.assertFalse(body["ok"])

    def test_a_foreign_host_header_is_refused(self):
        """DNS rebinding: an attacker-controlled name pointed at 127.0.0.1 would
        otherwise be same-origin with us, which makes reads possible too."""
        status, body = self._request("GET", "/api/version", headers={"Host": "rebind.example"})
        self.assertEqual(status, 403)
        self.assertFalse(body["ok"])

    def test_a_null_origin_is_refused(self):
        """What a sandboxed iframe or a file:// page sends. Never us."""
        status, _ = self._create_world(headers={"Origin": "null"})
        self.assertEqual(status, 403)

    def test_the_guard_covers_reads_not_just_writes(self):
        status, _ = self._request("GET", "/api/worlds", headers={"Origin": "https://evil.example"})
        self.assertEqual(status, 403)

    def test_a_foreign_host_is_refused_before_the_identity_is_consulted(self):
        """Order, not just outcome. A wrong Bearer token would make the identity
        answer 403 "not authenticated" all by itself, so the *message* is what
        says which check ran: a request that fails the guard never reaches the
        identity at all, and no session is minted for it."""
        status, body = self._request(
            "GET",
            "/api/worlds",
            headers={"Host": "rebind.example", "Authorization": "Bearer falsch"},
        )
        self.assertEqual(status, 403)
        self.assertEqual(body["error"]["code"], "request.untrusted_host")

    def test_a_foreign_origin_is_refused_even_though_loopback_would_have_logged_in(self):
        """Without the guard this exact request resolves to the local user --
        the connection is loopback, which is the whole point of the attack."""
        status, body = self._request(
            "GET", "/api/worlds", headers={"Origin": "https://evil.example"}
        )
        self.assertEqual(status, 403)
        self.assertEqual(body["error"]["code"], "request.untrusted_origin")


class RefusedRequestBodyTests(_LiveLocalServerTestCase):
    """A refused POST still gets its whole 403, and a refused client cannot make us wait.

    See tests/python/late_body.py for why the body is sent after the headers.
    """

    BODY = b'{"title": "Testwelt", "backupUrl": ""}'

    def _assert_refused(self, answer: late_body.Answer, code: str):
        self.assertEqual(answer.status, 403, answer.body[:200])
        self.assertEqual(answer.json()["error"]["code"], code)

    # The server hardly waits for a refused body (D-836), by default as long as late_body
    # pauses; the wait is widened so that only discarding is asked about, not the clock.
    @patch.object(server, "REFUSED_SHARE_DISCARD_SECONDS", 2.0)
    def test_a_foreign_origin_gets_its_whole_403(self):
        for attempt in range(30):
            with self.subTest(attempt=attempt):
                answer = late_body.send(
                    self.port,
                    "POST",
                    "/api/worlds/create",
                    headers={"Content-Type": "application/json", "Origin": "null"},
                    body=self.BODY,
                )
                self._assert_refused(answer, "request.untrusted_origin")

    # The server hardly waits for a refused body (D-836), by default as long as late_body
    # pauses; the wait is widened so that only discarding is asked about, not the clock.
    @patch.object(server, "REFUSED_SHARE_DISCARD_SECONDS", 2.0)
    def test_a_foreign_host_gets_its_whole_403(self):
        for attempt in range(30):
            with self.subTest(attempt=attempt):
                answer = late_body.send(
                    self.port,
                    "POST",
                    "/api/worlds/create",
                    headers={"Content-Type": "application/json", "Host": "rebind.example"},
                    body=self.BODY,
                )
                self._assert_refused(answer, "request.untrusted_host")

    def test_an_unknown_route_gets_its_whole_404(self):
        for attempt in range(30):
            with self.subTest(attempt=attempt):
                answer = late_body.send(
                    self.port,
                    "POST",
                    "/api/no-such-route",
                    headers={"Content-Type": "application/json"},
                    body=self.BODY,
                )
                self.assertEqual(answer.status, 404, answer.body[:200])
                self.assertEqual(answer.json()["error"]["code"], "route_not_found")

    def test_a_refusal_raised_by_the_route_gets_its_whole_answer(self):
        """The import route raises InvalidProjectArchive for a text/plain upload before
        it reads the body; the answer must still arrive whole."""
        for attempt in range(30):
            with self.subTest(attempt=attempt):
                answer = late_body.send(
                    self.port,
                    "POST",
                    "/api/project-transfer/import",
                    headers={"Content-Type": "text/plain"},
                    body=b"not a zip!",
                )
                self.assertTrue(400 <= answer.status < 500, answer.body[:200])
                self.assertFalse(answer.json()["ok"])

    def test_a_route_that_crashes_before_reading_gets_its_whole_500(self):
        with patch(
            "quiltor.delivery.http.routes.project_transfer._read_archive",
            side_effect=RuntimeError("boom"),
        ):
            for attempt in range(30):
                with self.subTest(attempt=attempt):
                    answer = late_body.send(
                        self.port,
                        "POST",
                        "/api/project-transfer/import",
                        headers={"Content-Type": "application/zip"},
                        body=b"PK zip",
                    )
                    self.assertEqual(answer.status, 500, answer.body[:200])
                    self.assertFalse(answer.json()["ok"])

    def test_a_refusal_without_a_content_length_does_not_wait(self):
        answer = late_body.send(
            self.port,
            "POST",
            "/api/worlds/create",
            headers={"Content-Type": "application/json", "Origin": "null"},
            length=None,
            pause=0,
        )
        self._assert_refused(answer, "request.untrusted_origin")
        self.assertLess(answer.elapsed, 1.0)

    def test_a_refusal_with_an_oversized_content_length_does_not_wait(self):
        answer = late_body.send(
            self.port,
            "POST",
            "/api/worlds/create",
            headers={"Content-Type": "application/json", "Origin": "null"},
            length=str(server.REFUSED_BODY_DISCARD_LIMIT + 1),
            pause=0,
        )
        self._assert_refused(answer, "request.untrusted_origin")
        self.assertLess(answer.elapsed, 1.0)

    def test_a_refusal_with_an_invalid_content_length_does_not_wait(self):
        answer = late_body.send(
            self.port,
            "POST",
            "/api/worlds/create",
            headers={"Content-Type": "application/json", "Origin": "null"},
            length="many",
            pause=0,
        )
        self._assert_refused(answer, "request.untrusted_origin")
        self.assertLess(answer.elapsed, 1.0)

    def test_a_promised_body_that_never_comes_is_given_up_on(self):
        """The client announces a small body and never sends it -- nor closes."""
        head = (
            "POST /api/worlds/create HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: null\r\n"
            "Content-Type: application/json\r\nContent-Length: 100\r\n\r\n"
        )
        deadline = server.REFUSED_BODY_DISCARD_TIMEOUT_SECONDS + 2
        with socket.create_connection(("127.0.0.1", self.port), timeout=deadline) as client:
            started = time.monotonic()
            client.sendall(head.encode())
            response = b""
            while chunk := client.recv(65536):
                response += chunk
            elapsed = time.monotonic() - started
        self.assertTrue(response.startswith(b"HTTP/1.1 403"), response[:80])
        self.assertLess(elapsed, deadline)

    def test_a_trickled_body_is_given_up_on_as_a_whole(self):
        """One byte every 1.5 s never trips a per-recv timeout; the deadline holds."""
        answer = late_body.trickle(
            self.port,
            "/api/worlds/create",
            headers={"Content-Type": "application/json", "Origin": "null"},
            length=100,
            interval=1.5,
            deadline=10.0,
        )
        self._assert_refused(answer, "request.untrusted_origin")
        self.assertLess(answer.elapsed, server.REFUSED_BODY_DISCARD_TIMEOUT_SECONDS + 1.5)


class BodyContentTypeTests(_LiveLocalServerTestCase):
    def test_an_invalid_content_type_drains_the_bounded_body_before_responding(self):
        body = b'{"title":"Testwelt"}'
        # A bare handler: headers is a plain dict for the parts this test exercises.
        handler: Any = object.__new__(server.Handler)
        handler.headers = {
            "Content-Type": "text/plain",
            "Content-Length": str(len(body)),
        }
        handler.rfile = io.BytesIO(body)
        handler.connection = MagicMock()

        with (
            patch.object(server.Handler, "read_request_body", side_effect=AssertionError("kept")),
            self.assertRaisesRegex(ValueError, "Content-Type"),
        ):
            handler._read_json_body()

        self.assertEqual(handler.rfile.read(), b"")

    def test_a_form_content_type_is_refused(self):
        """An HTML form can only send text/plain, urlencoded or multipart, so
        insisting on application/json breaks the attack even without Origin."""
        for media_type in (
            "text/plain",
            "application/x-www-form-urlencoded",
            "multipart/form-data",
        ):
            with self.subTest(media_type=media_type):
                status, body = self._create_world(content_type=media_type)
                self.assertEqual(status, 400)
                self.assertEqual(body["error"]["code"], "request.invalid")
                self.assertNotIn("fehler", body)

    def test_a_charset_parameter_does_not_break_the_check(self):
        status, body = self._create_world(content_type="application/json; charset=utf-8")
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])


class ProxiedDeploymentTests(_LiveLocalServerTestCase):
    """QUILTOR_HOST=0.0.0.0 means Docker behind a reverse proxy: the proxy owns
    the Host header and OIDC owns access, so the guard has to stay out of the
    way or every hosted request would 403."""

    def setUp(self):
        super().setUp()
        self.application.bound_to_loopback = False

    def test_a_public_hostname_is_accepted_when_not_bound_to_loopback(self):
        status, _ = self._request("GET", "/api/version", headers={"Host": "quiltor.example.com"})
        self.assertEqual(status, 200)

    def test_a_cross_origin_request_is_not_blocked_when_not_bound_to_loopback(self):
        status, _ = self._request("GET", "/api/version", headers={"Origin": "https://evil.example"})
        self.assertEqual(status, 200)


class PublicOriginTests(_LiveLocalServerTestCase):
    """Behind a proxy with QUILTOR_PUBLIC_URL set, a browser write must come from that
    origin (T-58 P3). The reads and the requests without an Origin stay open."""

    PUBLIC = "https://quiltor.example.test"

    def setUp(self):
        super().setUp()
        self.application.bound_to_loopback = False
        self.application.public_url = self.PUBLIC

    def _write(self, origin: str | None):
        """A world creation; the master token stands in for the session the proxy's
        OIDC would have, since a hosted server is not 'loopback' for the local login."""
        token = cast(LocalIdentity, self.application.identity).token
        headers = {"Authorization": f"Bearer {token}"}
        if origin is not None:
            headers["Origin"] = origin
        return self._create_world(headers=headers)

    def test_a_foreign_origin_is_refused_on_a_write(self):
        status, body = self._write("https://evil.example")
        self.assertEqual(status, 403)
        self.assertEqual(body["error"]["code"], "request.untrusted_origin")
        self.assertFalse(body["error"]["retryable"])

    def test_the_public_origin_passes(self):
        status, body = self._write(self.PUBLIC)
        self.assertEqual(status, 200, body)

    def test_the_public_origin_with_its_default_port_passes(self):
        status, body = self._write("https://quiltor.example.test:443")
        self.assertEqual(status, 200, body)

    def test_the_spelling_of_scheme_and_host_does_not_matter(self):
        status, body = self._write("HTTPS://Quiltor.Example.TEST")
        self.assertEqual(status, 200, body)

    def test_a_write_without_an_origin_passes(self):
        status, body = self._write(None)
        self.assertEqual(status, 200, body)

    def test_a_null_origin_is_refused(self):
        status, body = self._write("null")
        self.assertEqual(status, 403)
        self.assertEqual(body["error"]["code"], "request.untrusted_origin")

    def test_near_misses_of_the_public_origin_are_refused(self):
        for origin in (
            "http://quiltor.example.test",
            "https://quiltor.example.test:8443",
            "https://quiltor.example.test.evil.example",
            "https://evil.example/quiltor.example.test",
            "https://quiltor.example.test/",
            "https://quiltor.example.test/path",
            "https://user@quiltor.example.test",
            "https://",
            "quiltor.example.test",
        ):
            with self.subTest(origin=origin):
                status, body = self._write(origin)
                self.assertEqual(status, 403)
                self.assertEqual(body["error"]["code"], "request.untrusted_origin")

    def test_a_read_with_a_foreign_origin_passes(self):
        status, _ = self._request("GET", "/api/version", headers={"Origin": "https://evil.example"})
        self.assertEqual(status, 200)
        status, _ = self._request("GET", "/api/version", headers={"Origin": "null"})
        self.assertEqual(status, 200)

    def test_every_method_the_server_dispatches_besides_get_counts_as_a_write(self):
        # HEAD, PATCH and DELETE never get this far: http.server answers them 501 itself.
        for method in ("POST", "PUT"):
            with self.subTest(method=method):
                status, body = self._request(
                    method, "/api/worlds/create", headers={"Origin": "https://evil.example"}
                )
                self.assertEqual(status, 403)
                self.assertEqual(body["error"]["code"], "request.untrusted_origin")

    def test_without_a_public_url_nothing_is_compared(self):
        self.application.public_url = ""
        status, body = self._write("https://evil.example")
        self.assertEqual(status, 200, body)

    def test_a_public_url_with_a_path_compares_only_the_origin(self):
        self.application.public_url = self.PUBLIC + "/quiltor"
        status, body = self._write(self.PUBLIC)
        self.assertEqual(status, 200, body)

    def _render_cookie(self, world_id: str = "") -> str:
        """Redeem a render token the way the headless render does and return its cookie."""
        token = self.application.issue_render_token("render-subject", world_id)
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=REQUEST_TIMEOUT)
        conn.request("GET", f"/api/version?renderToken={token}")
        response = conn.getresponse()
        response.read()
        cookie = response.getheader("Set-Cookie") or ""
        conn.close()
        self.assertIn("=", cookie)
        return cookie.split(";", 1)[0]

    def _write_from_render_origin(self, cookie: str | None, origin: str | None = None):
        headers = {"Origin": origin or f"http://127.0.0.1:{self.port}"}
        if cookie:
            headers["Cookie"] = cookie
        return self._create_world(headers=headers)

    def test_the_own_render_session_may_write_from_its_loopback_origin(self):
        # T-370: the PDF render opens /?renderToken=... on 127.0.0.1 and posts
        # /api/worlds/open from there; refusing it hung every hosted PDF export.
        world = self.application.application.worlds.create("Buch", "", "render-subject")["id"]
        status, body = self._request(
            "POST",
            "/api/worlds/open",
            {"id": world},
            headers={
                "Origin": f"http://127.0.0.1:{self.port}",
                "Cookie": self._render_cookie(world),
            },
        )
        self.assertEqual(status, 200, body)

    def test_the_loopback_origin_without_a_render_session_is_still_refused(self):
        status, body = self._write_from_render_origin(None)
        self.assertEqual(status, 403)
        self.assertEqual(body["error"]["code"], "request.untrusted_origin")

    def test_a_render_session_does_not_open_any_other_origin(self):
        cookie = self._render_cookie()
        for origin in (
            "https://evil.example",
            "null",
            f"http://localhost:{self.port}",
            f"http://127.0.0.1:{self.port + 1}",
            f"https://127.0.0.1:{self.port}",
        ):
            with self.subTest(origin=origin):
                status, body = self._write_from_render_origin(cookie, origin)
                self.assertEqual(status, 403)
                self.assertEqual(body["error"]["code"], "request.untrusted_origin")

    def test_an_ordinary_session_cookie_does_not_pass_as_a_render_session(self):
        session_id = self.application.identity.auth.create_session("someone", "", "")
        status, body = self._write_from_render_origin(f"{SESSION_COOKIE}={session_id}")
        self.assertEqual(status, 403)
        self.assertEqual(body["error"]["code"], "request.untrusted_origin")

    def test_a_loopback_server_is_unchanged(self):
        self.application.bound_to_loopback = True
        status, _ = self._create_world(headers={"Origin": self.PUBLIC})
        self.assertEqual(status, 403)
        status, body = self._create_world(headers={"Origin": f"http://127.0.0.1:{self.port}"})
        self.assertEqual(status, 200, body)


class RefusedPublicOriginBodyTests(_LiveLocalServerTestCase):
    """The refusal of a foreign public origin answers whole, like every early refusal (D-38).

    See tests/python/late_body.py for why the body is sent after the headers.
    """

    def setUp(self):
        super().setUp()
        self.application.bound_to_loopback = False
        self.application.public_url = "https://quiltor.example.test"

    # The server hardly waits for a refused body (D-836), by default as long as late_body
    # pauses; the wait is widened so that only discarding is asked about, not the clock.
    @patch.object(server, "REFUSED_SHARE_DISCARD_SECONDS", 2.0)
    def test_a_foreign_origin_gets_its_whole_403(self):
        body = b'{"title": "Testwelt", "backupUrl": ""}'
        for attempt in range(30):
            with self.subTest(attempt=attempt):
                answer = late_body.send(
                    self.port,
                    "POST",
                    "/api/worlds/create",
                    headers={"Content-Type": "application/json", "Origin": "https://evil.example"},
                    body=body,
                )
                self.assertEqual(answer.status, 403, answer.body[:200])
                self.assertEqual(answer.json()["error"]["code"], "request.untrusted_origin")

    def test_an_oversized_content_length_does_not_wait(self):
        answer = late_body.send(
            self.port,
            "POST",
            "/api/worlds/create",
            headers={"Content-Type": "application/json", "Origin": "null"},
            length=str(server.REFUSED_BODY_DISCARD_LIMIT + 1),
            pause=0,
        )
        self.assertEqual(answer.status, 403, answer.body[:200])
        self.assertLess(answer.elapsed, 1.0)


if __name__ == "__main__":
    unittest.main()
