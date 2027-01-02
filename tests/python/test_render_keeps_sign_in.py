"""T-458: a book PDF never costs the window its sign-in.

The desktop prints through a second window of the same browser profile, so both share one set of
cookies. The renderer here is a stand-in that does to the jar what such a window can do; the
server, the identity and the answers are real.
"""

from __future__ import annotations

import http.client
import json
import urllib.parse
from http.cookies import SimpleCookie
from typing import Any, cast

import _isolation  # noqa: F401

from quiltor.application.errors import PdfRendererError
from quiltor.modules.identity.service import OWNER_COOKIE_MAX_AGE, LocalIdentity
from tests.python.request_timeout import REQUEST_TIMEOUT
from tests.python.test_audit268_identity_support import (
    PLAIN_COOKIE,
    PUBLIC_URL,
    SESSION_COOKIE,
    HostedHarness,
)
from tests.python.test_audit_t269_desktop import _LocalServer


class _Jar(dict[str, str]):
    """A browser profile's cookies, with the Max-Age each was last set with."""

    def __init__(self) -> None:
        super().__init__()
        self.ages: list[int] = []

    def header(self) -> dict[str, str]:
        pairs = "; ".join(f"{name}={value}" for name, value in self.items())
        return {"Cookie": pairs} if pairs else {}

    def take(self, headers: list[tuple[str, str]]) -> None:
        for name, value in headers:
            if name.lower() != "set-cookie":
                continue
            for key, morsel in SimpleCookie(value).items():
                self[key] = morsel.value
                self.ages.append(int(morsel["max-age"]))


class _DesktopServer(_LocalServer):
    def setUp(self) -> None:
        super().setUp()
        self.identity = cast(LocalIdentity, self.application.identity)
        self.identity.require_token()
        self.jar = _Jar()
        self.render_url = ""

    def ask(self, method: str, path: str, jar: _Jar, body: object = None):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=REQUEST_TIMEOUT)
        headers = jar.header()
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        connection.request(method, path, body=data, headers=headers)
        response = connection.getresponse()
        content = response.read()
        received = response.getheaders()
        connection.close()
        jar.take(received)
        return response.status, received, content

    def open_window(self) -> str:
        status, _, _ = self.ask("GET", f"/?code={self.identity.issue_open_code()}", self.jar)
        self.assertEqual(status, 302)
        _, _, content = self.ask("POST", "/api/worlds/create", self.jar, {"title": "Buch"})
        return json.loads(content)["world"]["id"]

    def whoami(self, jar: _Jar) -> int:
        return self.ask("GET", "/api/whoami", jar)[0]

    def render_with(self, window) -> None:
        def render(url: str, timeout: int = 90) -> bytes:
            parts = urllib.parse.urlsplit(url)
            self.render_url = f"{parts.path}?{parts.query}"
            return window(self.render_url)

        self.application.render_pdf = render

    def clearing_window(self, url: str) -> bytes:
        """What pywebview's private mode does: all cookies go, then the page is loaded."""
        self.jar.clear()
        self.ask("GET", url, self.jar)
        return b"%PDF-1.7 stand-in"


class RenderKeepsTheWindowSignedInTests(_DesktopServer):
    def test_a_print_window_that_clears_the_cookies_leaves_the_owner_signed_in(self):
        world = self.open_window()
        owner = self.jar[PLAIN_COOKIE]
        self.render_with(self.clearing_window)
        status, _, content = self.ask("POST", "/api/book.pdf", self.jar, {"worldId": world})
        self.assertEqual((status, content[:5]), (200, b"%PDF-"))
        # The stand-in really took a render session in between, so the answer is what restored it.
        self.assertIn(self.identity.render_tokens.ttl_seconds, self.jar.ages)
        self.assertEqual(self.jar[PLAIN_COOKIE], owner)
        self.assertEqual(self.jar.ages[-1], OWNER_COOKIE_MAX_AGE)
        self.assertEqual(self.whoami(self.jar), 200)

    def test_it_holds_when_the_render_fails(self):
        for failure in (PdfRendererError("timeout"), RuntimeError("no window")):
            with self.subTest(failure=type(failure).__name__):
                self.jar.clear()
                world = self.open_window()
                owner = self.jar[PLAIN_COOKIE]

                def failing(url: str, failure=failure) -> bytes:
                    self.clearing_window(url)
                    raise failure

                self.render_with(failing)
                status, _, _ = self.ask("POST", "/api/book.pdf", self.jar, {"worldId": world})
                self.assertGreaterEqual(status, 500)
                self.assertEqual(self.jar[PLAIN_COOKIE], owner)

    def test_a_render_session_is_never_given_the_owners_cookie(self):
        world = self.open_window()
        token = self.application.issue_render_token(self.identity.master_sub, world)
        render_jar = _Jar()
        self.ask("GET", f"/?world={world}&renderToken={token}", render_jar)
        self.assertEqual(render_jar.ages, [self.identity.render_tokens.ttl_seconds])
        self.render_with(lambda _url: b"%PDF-1.7 stand-in")
        status, _, content = self.ask("POST", "/api/book.pdf", render_jar, {"worldId": world})
        self.assertEqual(
            (status, json.loads(content)["error"]["code"]), (403, "auth.render_session")
        )
        # Nor on the one POST it may make.
        status, _, _ = self.ask("POST", "/api/worlds/open", render_jar, {"id": world})
        self.assertEqual(status, 200)
        self.assertEqual(render_jar.ages, [self.identity.render_tokens.ttl_seconds])

    def test_a_cookie_nobody_gave_the_owner_is_not_given_back(self):
        """Not even where it names the same account."""
        world = self.open_window()
        stranger = self.identity.auth.create_session(self.identity.master_sub, "", "")
        self.render_with(lambda _url: b"%PDF-1.7 stand-in")
        jar = _Jar()
        jar[PLAIN_COOKIE] = stranger
        status, received, _ = self.ask("POST", "/api/book.pdf", jar, {"worldId": world})
        self.assertEqual(status, 200)
        self.assertNotIn("set-cookie", {name.lower() for name, _ in received})

    def test_a_cookie_renewed_by_the_same_request_is_not_replaced_by_the_old_one(self):
        world = self.open_window()
        old = self.jar[PLAIN_COOKIE]
        self.render_with(lambda _url: b"%PDF-1.7 stand-in")
        cast(Any, self.identity.auth)._sessions.pop(old)
        _, received, _ = self.ask("POST", "/api/book.pdf", self.jar, {"worldId": world})
        cookies = [value for name, value in received if name.lower() == "set-cookie"]
        self.assertEqual(len(cookies), 1)
        self.assertNotEqual(self.jar[PLAIN_COOKIE], old)

    def test_a_trusted_loopback_server_sets_nothing(self):
        """The source checkout: its cookie is an ordinary session, not a lasting one."""
        self.identity.trust_loopback = True
        world = self.open_window()
        self.render_with(lambda _url: b"%PDF-1.7 stand-in")
        _, received, _ = self.ask("POST", "/api/book.pdf", self.jar, {"worldId": world})
        self.assertNotIn("set-cookie", {name.lower() for name, _ in received})


class RenderTokenIsSpentTests(_DesktopServer):
    def test_a_window_with_the_owners_cookie_spends_the_token(self):
        world = self.open_window()
        token = self.application.issue_render_token(self.identity.master_sub)
        url = f"/api/worlds?world={world}&renderToken={token}"
        status, received, _ = self.ask("GET", url, self.jar)
        self.assertEqual(status, 200)
        self.assertNotIn("set-cookie", {name.lower() for name, _ in received})
        later = _Jar()
        status, _, _ = self.ask("GET", url, later)
        self.assertEqual((status, dict(later)), (401, {}))


class RestartTests(_DesktopServer):
    def test_the_last_runs_cookie_does_not_stand_in_the_way_of_the_open_code(self):
        """A kept profile brings the old process's cookie along."""
        self.jar[PLAIN_COOKIE] = "cookie-of-an-earlier-process"
        self.assertEqual(self.whoami(self.jar), 401)
        status, _, _ = self.ask("GET", f"/?code={self.identity.issue_open_code()}", self.jar)
        self.assertEqual(status, 302)
        self.assertNotEqual(self.jar[PLAIN_COOKIE], "cookie-of-an-earlier-process")
        self.assertEqual(self.whoami(self.jar), 200)

    def test_a_cookie_of_one_process_opens_nothing_in_the_next(self):
        self.open_window()
        earlier = _Jar()
        earlier.update(self.jar)
        with _AnotherProcess(self) as other:
            self.assertEqual(other.whoami(earlier), 401)
            status, _, _ = other.ask("GET", f"/?code={other.identity.issue_open_code()}", earlier)
            self.assertEqual((status, other.whoami(earlier)), (302, 200))


class _AnotherProcess:
    """A second application and server: nothing of the first one's memory reaches it."""

    def __init__(self, case: _DesktopServer) -> None:
        self.other = type(case)(case._testMethodName)

    def __enter__(self) -> _DesktopServer:
        self.other.setUp()
        return self.other

    def __exit__(self, *_exc) -> None:
        self.other.tearDown()
        self.other.doCleanups()


class HostedRenderTests(HostedHarness):
    def test_an_accounts_export_sets_no_cookie(self):
        session = self.login("alice")
        world = self.create_world(session, "Alices Buch")
        self.application.render_pdf = lambda _url: b"%PDF-1.7 stand-in"
        status, headers, _, _ = self.request(
            "POST",
            "/api/book.pdf",
            {"worldId": world},
            headers={"Origin": PUBLIC_URL},
            cookies={SESSION_COOKIE: session},
        )
        self.assertEqual(status, 200)
        self.assertNotIn("set-cookie", {name.lower() for name in headers})

    def test_a_signed_in_account_spends_the_token(self):
        session = self.login("alice")
        token = self.application.issue_render_token("alice")
        path = f"/api/whoami?renderToken={token}"
        status, _, _, _ = self.request("GET", path, cookies={SESSION_COOKIE: session})
        self.assertEqual(status, 200)
        self.assertIsNone(self.application.redeem_render_token(token))
