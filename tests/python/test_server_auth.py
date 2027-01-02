import dataclasses
import http.client
import io
import json
import os
import re
import tempfile
import time
import unittest
import urllib.parse
from pathlib import Path
from typing import Any, cast
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.bootstrap import build_identity
from quiltor.bootstrap.application import AssistantServices
from quiltor.hosts.web import server
from quiltor.infrastructure.identity.render_tokens import InMemoryRenderTokenStore
from quiltor.infrastructure.identity.runtime import (
    MAX_SESSIONS_PER_SUB,
    ProviderUnavailable,
    StdlibIdentityGateway,
    TokenEndpointRejected,
)
from quiltor.infrastructure.observability.stdlib import StdlibStructuredLogger
from quiltor.infrastructure.persistence.assistant_jobs import AssistantJobStore
from quiltor.infrastructure.persistence.assistant_progress import SQLiteAssistantProgressStore
from quiltor.infrastructure.persistence.sqlite import config
from quiltor.modules.assistant.jobs import AssistantJobRunner
from quiltor.modules.assistant.ports import ClientJobRunning
from quiltor.modules.identity.auth import MAX_ROLES, extract_roles
from quiltor.modules.identity.service import DEFAULT_PREMIUM_ROLE, LocalIdentity
from tests.python import late_body
from tests.python.narrowing import present
from tests.python.request_timeout import REQUEST_TIMEOUT
from tests.python.serving import serve
from tests.python.test_assistant_jobs import (
    FakeInteractionLogger,
    FakeWorldAccess,
    SilentLogger,
    TestMetrics,
)
from tests.python.test_audit268_identity_support import assistant_fakes
from tests.python.web_support import build_test_application, make_directories


def _cookie_name_value(set_cookie_header: str) -> tuple[str, str]:
    first = set_cookie_header.split(";", 1)[0]
    name, value = first.split("=", 1)
    return name, value


# The suite builds the real adapters, and reaches past the ports to reset and expire them.
def _render_tokens(application) -> InMemoryRenderTokenStore:
    return cast(InMemoryRenderTokenStore, application.identity.render_tokens)


def _sessions(application) -> StdlibIdentityGateway:
    return cast(StdlibIdentityGateway, application.identity.auth)


def _assert_icons_served(test: unittest.TestCase, port: int, headers: dict | None = None) -> None:
    """The favicon and home-screen icons answer as images, with no session.

    Browsers ask for /favicon.ico without any link, and iOS fetches the touch icon without the
    session cookie, so neither may sit behind the login or fall through to the HTML shell.
    """
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=REQUEST_TIMEOUT)
    try:
        conn.request("GET", "/", headers=dict(headers or {}))
        shell = conn.getresponse()
        html = shell.read().decode("utf-8")
        test.assertEqual(shell.status, 200)
        hrefs = re.findall(r'<link rel="(?:icon|apple-touch-icon)"[^>]*href="([^"]+)"', html)
        test.assertGreaterEqual(len(hrefs), 3, "index.html must link the icons")
        for href in hrefs:
            test.assertTrue(href.startswith("./"), f"{href} must be relative for sub-path proxies")
        # /email-logo.png is linked from no page: its path is a contract with the
        # Keycloak mails, which load it from https://quiltor.app (T-175).
        for path in ["/favicon.ico", "/email-logo.png", *(f"/{href[2:]}" for href in hrefs)]:
            # The links carry ?v=<digest> (T-323); the server must answer them as the file.
            conn.request("GET", path, headers=dict(headers or {}))
            response = conn.getresponse()
            body = response.read()
            test.assertEqual(response.status, 200, path)
            content_type = response.getheader("Content-Type") or ""
            test.assertTrue(content_type.startswith("image/"), f"{path}: {content_type}")
            test.assertGreater(len(body), 100, path)
            if path == "/email-logo.png":
                test.assertTrue(content_type.startswith("image/png"), content_type)
    finally:
        conn.close()


class _LiveAuthServerTestCase(unittest.TestCase):
    """Base class only — no test_* methods here, so it contributes no tests of its
    own. Spins up a real server.Server with the OIDC identity installed and
    Keycloak mocked at the injected identity-gateway boundary; subclasses
    add tests that share this fixture via self._request/self._login."""

    def setUp(self):
        self._close_first: list[Any] = []
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.environment_patch = patch.dict(
            os.environ,
            {
                "QUILTOR_HOST": "127.0.0.1",
                "QUILTOR_PUBLIC_URL": "https://quiltor.example.test",
            },
        )
        self.environment_patch.start()
        self.directories = make_directories(root)

        selected_identity = build_identity(
            True,
            issuer="https://kc.example.com/realms/quiltor",
            client_id="quiltor-demo",
            client_secret="s3cret",
        )
        self.application = build_test_application(selected_identity, self.directories)
        self.assertEqual(self.application.data_directory, root.resolve())
        self.application.prepare()
        self.auth = _sessions(self.application)
        _render_tokens(self.application).clear()

        self.discovery = {
            "authorization_endpoint": "https://kc.example.com/auth",
            "token_endpoint": "https://kc.example.com/token",
        }
        self.discover_patch = patch.object(self.auth, "discover", return_value=self.discovery)
        self.discover_patch.start()

        self.httpd = server.Server(("127.0.0.1", 0), server.Handler, self.application)
        self.port = self.httpd.server_address[1]
        self.stop_serving = serve(self.httpd)

    def close_before_teardown(self, close) -> None:
        """Run `close` at the start of tearDown, ahead of the temp directory's removal.

        addCleanup runs after tearDown, so a runner closed that way outlives the files it
        writes to (WinError 32 on Windows, T-424)."""
        self._close_first.append(close)

    def tearDown(self):
        while self._close_first:
            self._close_first.pop()()
        self.stop_serving()
        self.discover_patch.stop()
        self.auth.clear()
        self.application.close()
        self.environment_patch.stop()
        self.temp.cleanup()

    def _request(self, method: str, path: str, body=None, headers=None, cookies=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=REQUEST_TIMEOUT)
        hdrs = dict(headers or {})
        if cookies:
            hdrs["Cookie"] = "; ".join(f"{k}={v}" for k, v in cookies.items())
        data = json.dumps(body).encode("utf-8") if body is not None else None
        if data is not None:
            hdrs.setdefault("Content-Type", "application/json")
        conn.request(method, path, body=data, headers=hdrs)
        resp = conn.getresponse()
        raw = resp.read()
        response_headers = resp.getheaders()
        set_cookies = [v for k, v in response_headers if k.lower() == "set-cookie"]
        conn.close()
        return resp.status, dict(response_headers), raw, set_cookies

    def _create_world(self, session: str, title: str = "Welt") -> str:
        status, _, body, _ = self._request(
            "POST",
            "/api/worlds/create",
            body={"title": title, "backupUrl": ""},
            cookies={"__Host-quiltor_session": session},
        )
        self.assertEqual(status, 200, body)
        return json.loads(body)["world"]["id"]

    def _login(
        self,
        sub: str,
        email: str = "user@example.com",
        name: str = "Tester",
        *,
        roles: tuple[str, ...] | None = (DEFAULT_PREMIUM_ROLE,),
        extra_claims: dict[str, Any] | None = None,
    ) -> str:
        """Log in through the callback. `roles=None` sends an ID token that
        carries no `roles` claim at all; any tuple goes into `roles`.
        `extra_claims` are merged into the ID-token claims as they are."""
        claims = {
            "sub": sub,
            "email": email,
            "name": name,
            "iss": self.auth.issuer,
            "aud": self.auth.client_id,
            "exp": time.time() + 300,
        }
        if roles is not None:
            claims["roles"] = list(roles)
        claims.update(extra_claims or {})
        status, _, set_cookies = self._callback(claims, {"access_token": "at"})
        self.assertEqual(status, 302)
        session_cookie = next(c for c in set_cookies if c.startswith("__Host-quiltor_session="))
        _, session_value = _cookie_name_value(session_cookie)
        return session_value

    def _callback(
        self, claims: dict[str, Any], token_answer: dict[str, Any]
    ) -> tuple[int, dict, list[str]]:
        """Start a login and send its callback; the token endpoint answers `token_answer`
        next to the ID token."""
        status, headers, _, set_cookies = self._request("GET", "/login")
        self.assertEqual(status, 302)
        login_state_cookie = next(
            c for c in set_cookies if c.startswith("__Host-quiltor_login_state=")
        )
        _, state_cookie_value = _cookie_name_value(login_state_cookie)
        location = headers["Location"]
        state = urllib.parse.parse_qs(urllib.parse.urlparse(location).query)["state"][0]
        self.assertEqual(state, state_cookie_value)

        # Cryptographic verification is covered with real signed JWTs in
        # test_auth.py and fake_issuer.py. This HTTP-route test replaces the
        # verifier at its injected boundary, so use an explicitly opaque marker
        # instead of constructing a misleading unsigned JWT-shaped value.
        id_token = "mocked-verified-id-token"
        with (
            patch.object(
                self.auth,
                "exchange_code",
                return_value={"id_token": id_token, **token_answer},
            ),
            patch.object(self.auth, "verify_id_token", return_value=claims),
        ):
            status, headers, _, set_cookies = self._request(
                "GET",
                f"/auth/callback?code=abc&state={state}",
                cookies={"__Host-quiltor_login_state": state_cookie_value},
            )
        return status, headers, set_cookies


class ServerAuthRouteTests(_LiveAuthServerTestCase):
    """Exercises /login, /auth/callback, /logout, /api/whoami, and per-user world
    isolation against a real server.Server, following the pattern in
    test_server_assistant.py (real HTTP requests to a background-thread server)."""

    # ---------- Unauthenticated access ----------

    def test_unauthenticated_root_loads_the_app_shell(self):
        """No session, no API route -- the app shell itself (dist/index.html)
        is not gated, so React gets to run and show its own sign-in screen
        (SignInGate) instead of the browser bouncing to Keycloak before a
        single line of app code executes. See _dispatch's `registration is
        None and IDENTITY.multi_user` branch."""
        status, headers, _, _ = self._request("GET", "/")
        self.assertEqual(status, 200)
        content_type = next(v for k, v in headers.items() if k.lower() == "content-type")
        self.assertIn("text/html", content_type)

    def test_unauthenticated_icons_are_served_as_images(self):
        _assert_icons_served(self, self.port)

    def test_unauthenticated_api_call_gets_401_json_not_a_redirect(self):
        status, _, body, _ = self._request("GET", "/api/worlds")
        self.assertEqual(status, 401)
        self.assertFalse(json.loads(body)["ok"])

    # ---------- Login flow ----------

    def test_login_sets_a_state_cookie_matching_the_redirect_url(self):
        status, headers, _, set_cookies = self._request("GET", "/login")
        self.assertEqual(status, 302)
        self.assertTrue(headers["Location"].startswith("https://kc.example.com/auth?"))
        self.assertIn("code_challenge_method=S256", headers["Location"])
        self.assertTrue(any(c.startswith("__Host-quiltor_login_state=") for c in set_cookies))

    def test_login_forwards_a_known_interface_language(self):
        for requested, expected in [("en", "en"), ("de", "de"), ("%20DE%20", "de")]:
            status, headers, _, _ = self._request("GET", f"/login?ui_locales={requested}")
            self.assertEqual(status, 302)
            query = urllib.parse.parse_qs(urllib.parse.urlparse(headers["Location"]).query)
            self.assertEqual(query.get("ui_locales"), [expected], requested)

    def test_login_drops_any_other_language_without_failing(self):
        for path in [
            "/login?ui_locales=fr",
            "/login?ui_locales=",
            "/login?ui_locales=de%20fr",
            "/login?ui_locales=en%26prompt%3Dnone",
            "/login?ui_locales=en&prompt=none",
            "/login?ui_locales=zz-unsinn",
        ]:
            status, headers, _, _ = self._request("GET", path)
            self.assertEqual(status, 302, path)
            location = headers["Location"]
            query = urllib.parse.parse_qs(urllib.parse.urlparse(location).query)
            self.assertNotIn("prompt", query, path)
            if path == "/login?ui_locales=en&prompt=none":
                # The language itself is fine; only the extra parameter must not pass.
                self.assertEqual(query.get("ui_locales"), ["en"], path)
            else:
                self.assertNotIn("ui_locales", query, path)

    def test_login_with_an_unreachable_provider_answers_a_friendly_503_page(self):
        self.discover_patch.stop()
        with patch.object(self.auth, "discover", side_effect=ProviderUnavailable("down")):
            german = self._request("GET", "/login")
            english = self._request("GET", "/login", headers={"Accept-Language": "fr;q=0.9, en-US"})
            asked = self._request("GET", "/login?ui_locales=en", headers={"Accept-Language": "de"})
        self.discover_patch.start()
        status, headers, body, set_cookies = german
        self.assertEqual(status, 503)
        self.assertIn("text/html", headers["Content-Type"])
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertIn("Die Anmeldung ist gerade kurz nicht erreichbar", body.decode("utf-8"))
        self.assertEqual(set_cookies, [])
        self.assertEqual(english[0], 503)
        self.assertIn("Sign-in is briefly unavailable", english[2].decode("utf-8"))
        self.assertIn("Sign-in is briefly unavailable", asked[2].decode("utf-8"))

    def test_callback_with_mismatched_state_is_rejected_without_creating_a_session(self):
        """Sent back to the app, not a JSON dead end -- SignInGate reads
        ?authError off the URL and shows something to read and a retry."""
        status, _, _, set_cookies = self._request("GET", "/login")
        login_state_cookie = next(
            c for c in set_cookies if c.startswith("__Host-quiltor_login_state=")
        )
        _, cookie_value = _cookie_name_value(login_state_cookie)
        status, headers, _, _ = self._request(
            "GET",
            "/auth/callback?code=abc&state=wrong-state",
            cookies={"__Host-quiltor_login_state": cookie_value},
        )
        self.assertEqual(status, 302)
        self.assertEqual(headers["Location"], "/?authError=state")
        self.assertEqual(self.auth.session_count, 0)

    def test_callback_with_a_provider_error_redirects_with_a_reason(self):
        status, headers, _, _ = self._request("GET", "/auth/callback?error=access_denied")
        self.assertEqual(status, 302)
        self.assertEqual(headers["Location"], "/?authError=provider")

    def _claims(self, sub: str) -> dict[str, Any]:
        return {
            "sub": sub,
            "iss": self.auth.issuer,
            "aud": self.auth.client_id,
            "exp": time.time() + 300,
        }

    def _log_lines(self) -> io.StringIO:
        buffer = io.StringIO()
        StdlibStructuredLogger(stream=buffer)
        return buffer

    def _assert_signed_in(self, *sessions: str) -> None:
        self.assertEqual(self.auth.session_count, len(sessions))
        for number, session in enumerate(sessions):
            status, _, _, _ = self._request(
                "GET", "/api/whoami", cookies={"__Host-quiltor_session": session}
            )
            self.assertEqual(status, 200, f"session {number}")

    def test_a_refused_token_answer_redirects_and_ends_no_session(self):
        held = [self._login("user-bob"), self._login("user-alice")]
        answers: dict[str, tuple[dict[str, Any], str]] = {
            "access_token is null": ({"access_token": None}, "ValueError"),
            "access_token is a number": ({"access_token": 7}, "ValueError"),
            "access_token is 70 KiB": ({"access_token": "a" * (70 * 1024)}, "ValueError"),
            "refresh_token is a number": ({"refresh_token": 7}, "ValueError"),
            # float() raises OverflowError for this, which is no ValueError.
            "expires_in is beyond a float": ({"expires_in": 10**400}, "OverflowError"),
        }
        for case, (answer, error_type) in answers.items():
            with self.subTest(case):
                log = self._log_lines()
                status, headers, set_cookies = self._callback(self._claims("user-alice"), answer)
                self.assertEqual(status, 302)
                self.assertEqual(headers["Location"], "/?authError=exchange")
                self.assertFalse(
                    [c for c in set_cookies if c.startswith("__Host-quiltor_session=")]
                )
                lines = [json.loads(line) for line in log.getvalue().splitlines()]
                refusals = [
                    line for line in lines if line["event"] == "identity.token_exchange_failed"
                ]
                self.assertEqual(len(refusals), 1, lines)
                self.assertEqual(
                    set(refusals[0]),
                    {"timestamp", "level", "event", "error_type", "request_id"},
                )
                self.assertEqual(refusals[0]["error_type"], error_type)
                self._assert_signed_in(*held)

    def test_a_refused_login_of_an_account_at_its_session_limit_ends_no_session(self):
        held = [self._login("user-alice") for _ in range(MAX_SESSIONS_PER_SUB)]
        status, headers, _ = self._callback(self._claims("user-alice"), {"access_token": None})
        self.assertEqual(status, 302)
        self.assertEqual(headers["Location"], "/?authError=exchange")
        self._assert_signed_in(*held)

    def test_a_defect_in_the_session_store_is_unhandled_and_leaves_no_session(self):
        for method in ("check_token_answer", "store_session_tokens"):
            with self.subTest(method):
                log = self._log_lines()
                with patch.object(self.auth, method, side_effect=AttributeError("defect")):
                    status, _, set_cookies = self._callback(
                        self._claims("user-alice"), {"access_token": "at"}
                    )
                self.assertEqual(status, 500)
                self.assertFalse(
                    [c for c in set_cookies if c.startswith("__Host-quiltor_session=")]
                )
                events = [json.loads(line)["event"] for line in log.getvalue().splitlines()]
                self.assertIn("http.unhandled", events)
                self.assertNotIn("identity.token_exchange_failed", events)
                self.assertEqual(self.auth.session_count, 0)

    def test_a_callback_state_that_is_not_ascii_is_refused_without_an_error_line(self):
        cases = {
            "the state": ("%C3%A4", "x"),
            # A quoted octal escape is how a cookie header carries such a character.
            "the cookie": ("x", '"\\344"'),
            "both, equal": ("%C3%A4", '"\\344"'),
        }
        for case, (state, cookie) in cases.items():
            with self.subTest(case):
                log = self._log_lines()
                status, headers, _, _ = self._request(
                    "GET",
                    f"/auth/callback?code=abc&state={state}",
                    cookies={"__Host-quiltor_login_state": cookie},
                )
                self.assertEqual(status, 302)
                self.assertEqual(headers["Location"], "/?authError=state")
                levels = [json.loads(line)["level"] for line in log.getvalue().splitlines()]
                self.assertNotIn("error", levels)

    def test_login_then_whoami_returns_the_session_identity(self):
        session_value = self._login("user-alice", email="alice@example.com", name="Alice")
        status, _, body, _ = self._request(
            "GET", "/api/whoami", cookies={"__Host-quiltor_session": session_value}
        )
        self.assertEqual(status, 200)
        payload = json.loads(body)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["sub"], "user-alice")
        self.assertEqual(payload["email"], "alice@example.com")

    def test_the_session_keeps_the_id_token_and_not_the_access_token(self):
        """The ID token ends the login at the provider; nothing uses the access token,
        so the session does not hold it."""
        session_value = self._login("user-alice")
        session = present(self.auth.get_session(session_value))
        self.assertEqual(session.id_token, "mocked-verified-id-token")
        self.assertNotIn("at", dataclasses.astuple(session))
        self.assertEqual(
            session.refresh_token,
            "",
            "the exchange returned none, and inventing one would be a lie",
        )

    def test_logout_clears_the_session(self):
        session_value = self._login("user-alice")
        status, _, body, _ = self._request(
            "POST", "/logout", body={}, cookies={"__Host-quiltor_session": session_value}
        )
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(body)["ok"])
        status, _, body, _ = self._request(
            "GET", "/api/whoami", cookies={"__Host-quiltor_session": session_value}
        )
        # /api/whoami is no longer anonymous: with the session gone, the request
        # has no identity at all and the dispatch answers before the route runs.
        self.assertEqual(status, 401)
        self.assertFalse(json.loads(body)["ok"])

    def test_logout_returns_only_the_validated_provider_logout_url(self):
        session_value = self._login("user-alice")
        self.discovery["end_session_endpoint"] = "https://kc.example.com/logout"
        status, _, body, _ = self._request(
            "POST", "/logout", body={}, cookies={"__Host-quiltor_session": session_value}
        )
        payload = json.loads(body)
        self.assertEqual(status, 200)
        self.assertTrue(payload["logoutUrl"].startswith("https://kc.example.com/logout?"))
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(payload["logoutUrl"]).query)
        self.assertEqual(query["post_logout_redirect_uri"], ["https://quiltor.example.test"])

    # ---------- Per-user world isolation ----------

    def test_worlds_are_isolated_between_users(self):
        alice = self._login("user-alice")
        bob = self._login("user-bob")

        status, _, body, _ = self._request(
            "POST",
            "/api/worlds/create",
            body={"title": "Alice's World", "backupUrl": ""},
            cookies={"__Host-quiltor_session": alice},
        )
        self.assertEqual(status, 200)
        world = json.loads(body)["world"]

        status, _, body, _ = self._request(
            "GET", "/api/worlds", cookies={"__Host-quiltor_session": alice}
        )
        self.assertEqual([w["id"] for w in json.loads(body)["worlds"]], [world["id"]])

        status, _, body, _ = self._request(
            "GET", "/api/worlds", cookies={"__Host-quiltor_session": bob}
        )
        self.assertEqual(json.loads(body)["worlds"], [])

    def test_bob_cannot_open_alices_world(self):
        alice = self._login("user-alice")
        bob = self._login("user-bob")
        _, _, body, _ = self._request(
            "POST",
            "/api/worlds/create",
            body={"title": "Alice's World", "backupUrl": ""},
            cookies={"__Host-quiltor_session": alice},
        )
        world = json.loads(body)["world"]

        status, _, _, _ = self._request(
            "POST",
            "/api/worlds/open",
            body={"id": world["id"]},
            cookies={"__Host-quiltor_session": bob},
        )
        self.assertIn(status, (403, 404))

    def test_bob_cannot_write_to_alices_manuscript_and_alices_data_is_unchanged(self):
        alice = self._login("user-alice")
        bob = self._login("user-bob")
        _, _, body, _ = self._request(
            "POST",
            "/api/worlds/create",
            body={"title": "Alice's World", "backupUrl": ""},
            cookies={"__Host-quiltor_session": alice},
        )
        world = json.loads(body)["world"]

        status, _, _, _ = self._request(
            "PUT",
            f"/api/manuscript?world={world['id']}",
            body={
                "contract": "quiltor.manuscript",
                "version": 1,
                "revision": 0,
                "payload": {
                    "chapters": [
                        {"id": "c1", "title": "X", "body": "Bob's sneaky edit", "note": ""}
                    ]
                },
            },
            headers={"If-Match": '"0"'},
            cookies={"__Host-quiltor_session": bob},
        )
        self.assertIn(status, (403, 404))

        status, _, body, _ = self._request(
            "GET", f"/api/manuscript?world={world['id']}", cookies={"__Host-quiltor_session": alice}
        )
        self.assertEqual(status, 200)
        manuscript = json.loads(body)
        self.assertEqual(manuscript["payload"]["chapters"][0]["body"], "")

    def test_alice_can_write_to_her_own_manuscript(self):
        alice = self._login("user-alice")
        _, _, body, _ = self._request(
            "POST",
            "/api/worlds/create",
            body={"title": "Alice's World", "backupUrl": ""},
            cookies={"__Host-quiltor_session": alice},
        )
        world = json.loads(body)["world"]

        status, _, body, _ = self._request(
            "PUT",
            f"/api/manuscript?world={world['id']}",
            body={
                "contract": "quiltor.manuscript",
                "version": 1,
                "revision": 0,
                "payload": {
                    "chapters": [{"id": "c1", "title": "X", "body": "Alice's own text", "note": ""}]
                },
            },
            headers={"If-Match": '"0"'},
            cookies={"__Host-quiltor_session": alice},
        )
        self.assertEqual(status, 200)

        status, _, body, _ = self._request(
            "GET", f"/api/manuscript?world={world['id']}", cookies={"__Host-quiltor_session": alice}
        )
        manuscript = json.loads(body)
        self.assertEqual(manuscript["payload"]["chapters"][0]["body"], "Alice's own text")


def _job_body(world_id: str) -> dict[str, Any]:
    return {"worldId": world_id, "question": "Wer ist Tarek?"}


class ClientEngineJobTests(_LiveAuthServerTestCase):
    """A real job queue under OIDC: an account without the premium role works with its own
    client-engine jobs and sees nothing of anyone else's (T-61 Teil 1, I-3)."""

    def setUp(self):
        super().setUp()
        self.application.assistant_client_ai = True
        # A real queue; the runner has no client engine, so its jobs fail as unavailable.
        queue = self.directories.data / "assistant-jobs.sqlite3"
        runner = AssistantJobRunner(
            MagicMock(),
            store_factory=lambda: AssistantJobStore(queue),
            interaction_logger=FakeInteractionLogger(),
            world_access=FakeWorldAccess(self.directories.data),
            structured_logger=SilentLogger(),
            metrics=TestMetrics(),
        )
        self.close_before_teardown(runner.close)
        runtime = MagicMock()
        runtime.progress = SQLiteAssistantProgressStore(
            self.directories.data / "assistant-progress.sqlite3"
        )
        self.application.assistant_services = AssistantServices(runtime, runner)

    def _post(self, session: str, world_id: str, engine: dict[str, Any], key: str):
        status, _, body, _ = self._request(
            "POST",
            "/api/assistant/jobs",
            body={**_job_body(world_id), "engine": engine},
            headers={"Idempotency-Key": key},
            cookies={"__Host-quiltor_session": session},
        )
        return status, json.loads(body)

    def _get(self, session: str, path: str):
        status, _, body, _ = self._request("GET", path, cookies={"__Host-quiltor_session": session})
        return status, json.loads(body)

    def test_the_same_key_with_another_engine_is_a_conflict(self):
        """F-61-7: the engine is part of the request's identity."""
        session = self._login("user-free", roles=())
        world_id = self._create_world(session)
        status, body = self._post(session, world_id, {"kind": "cloud", "provider": "openai"}, "k")
        self.assertEqual(status, 202, body)
        status, body = self._post(session, world_id, {"kind": "webllm"}, "k")
        self.assertEqual(status, 409, body)
        self.assertEqual(body["error"]["code"], "assistant.idempotency_conflict")

    def test_an_account_without_the_role_reads_only_its_own_jobs(self):
        alice = self._login("user-alice", roles=())
        bob = self._login("user-bob", roles=())
        alice_world = self._create_world(alice)
        bob_world = self._create_world(bob)
        status, body = self._post(alice, alice_world, {"kind": "webllm"}, "alice-key")
        self.assertEqual(status, 202, body)
        job_id = body["job"]["id"]

        status, body = self._get(alice, f"/api/assistant/job?id={job_id}&world={alice_world}")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["job"]["engine"], "webllm")
        status, body = self._get(alice, f"/api/assistant/progress?id=p-1&world={alice_world}")
        self.assertEqual(status, 200, body)

        # Bob asks for Alice's job through his own world, and through hers.
        status, body = self._get(bob, f"/api/assistant/job?id={job_id}&world={bob_world}")
        self.assertEqual(status, 404, body)
        self.assertEqual(body["error"]["code"], "assistant.job_not_found")
        status, _ = self._get(bob, f"/api/assistant/job?id={job_id}&world={alice_world}")
        self.assertIn(status, {403, 404})
        status, _ = self._get(bob, f"/api/assistant/progress?id=p-1&world={alice_world}")
        self.assertIn(status, {403, 404})
        status, _, body, _ = self._request(
            "POST",
            "/api/assistant/job/cancel",
            body={"worldId": bob_world, "id": job_id},
            cookies={"__Host-quiltor_session": bob},
        )
        self.assertEqual(status, 404, body)


class PremiumGateTests(_LiveAuthServerTestCase):
    """Under OIDC the assistant's job routes need the premium role; status does not."""

    def setUp(self):
        super().setUp()
        self.application.assistant_services = assistant_fakes()

    def _post_job(self, session: str, world_id: str):
        status, _, body, _ = self._request(
            "POST",
            "/api/assistant/jobs",
            body=_job_body(world_id),
            headers={"Idempotency-Key": "key-1"},
            cookies={"__Host-quiltor_session": session},
        )
        return status, json.loads(body)

    def test_a_user_without_the_role_gets_403_premium_required_on_jobs(self):
        session = self._login("user-free", roles=())
        world_id = self._create_world(session)
        status, body = self._post_job(session, world_id)
        self.assertEqual(status, 403, body)
        self.assertEqual(body["error"]["code"], "assistant.premium_required")
        self.assertFalse(body["error"]["retryable"])
        self.assertFalse(cast(MagicMock, self.application.assistant_services.jobs).submit.called)

    def test_the_role_is_checked_before_the_world_is_looked_up(self):
        """Without the role, a job on the server engine is refused before its world is
        resolved, so the answer says nothing about which worlds exist (T-61, D-122)."""
        session = self._login("user-free", roles=())
        status, _, body, _ = self._request(
            "POST",
            "/api/assistant/jobs",
            body={"worldId": "no-such-world", "question": "Wer?", "engine": {"kind": "server"}},
            headers={"Idempotency-Key": "key-probe"},
            cookies={"__Host-quiltor_session": session},
        )
        self.assertEqual(status, 403, body)
        self.assertEqual(json.loads(body)["error"]["code"], "assistant.premium_required")
        self.assertFalse(cast(MagicMock, self.application.assistant_services.jobs).submit.called)

    def test_a_role_only_in_realm_access_grants_nothing(self):
        """Fallback guard (D-96): Keycloak's nested role claims are never read."""
        session = self._login(
            "user-nested",
            roles=None,
            extra_claims={
                "realm_access": {"roles": [DEFAULT_PREMIUM_ROLE]},
                "resource_access": {"quiltor-demo": {"roles": [DEFAULT_PREMIUM_ROLE]}},
            },
        )
        world_id = self._create_world(session)
        status, body = self._post_job(session, world_id)
        self.assertEqual(status, 403, body)
        self.assertEqual(body["error"]["code"], "assistant.premium_required")

    def test_the_refusal_arrives_whole_when_the_body_comes_late(self):
        """The 403 arrives whole although the body comes late (D-38): the route reads the
        body to learn the engine before it refuses; see tests/python/late_body.py."""
        session = self._login("user-free", roles=())
        world_id = self._create_world(session)
        headers = {
            "Content-Type": "application/json",
            "Idempotency-Key": "key-late",
            "Cookie": f"__Host-quiltor_session={session}",
        }
        body = json.dumps(_job_body(world_id)).encode("utf-8")
        for attempt in range(30):
            with self.subTest(attempt=attempt):
                answer = late_body.send(
                    self.port, "POST", "/api/assistant/jobs", headers=headers, body=body
                )
                self.assertEqual(answer.status, 403, answer.body[:200])
                self.assertEqual(answer.json()["error"]["code"], "assistant.premium_required")

    def test_a_user_with_the_role_gets_202_on_jobs(self):
        session = self._login("user-paid")
        world_id = self._create_world(session)
        status, body = self._post_job(session, world_id)
        self.assertEqual(status, 202, body)
        self.assertEqual(body["job"]["id"], "job-1")

    def _post(self, session: str, body: dict[str, Any], key: str = "key-1"):
        status, _, answer, _ = self._request(
            "POST",
            "/api/assistant/jobs",
            body=body,
            headers={"Idempotency-Key": key},
            cookies={"__Host-quiltor_session": session},
        )
        return status, json.loads(answer)

    def test_an_engine_outside_the_list_is_refused_and_nothing_is_stored(self):
        """T-61, F-61-3 and F-61-10: only server, webllm and cloud; only absent means server."""
        self.application.assistant_client_ai = True
        session = self._login("user-paid")
        world_id = self._create_world(session)
        for engine in (
            {"kind": "Server"},
            {"kind": "foo"},
            {"kind": ""},
            {"kind": 1},
            {},
            {"kind": "webllm", "provider": "openai"},
            {"kind": "cloud"},
            {"kind": "cloud", "provider": "example"},
            {"kind": "webllm", "grammar": "yes"},
            {"kind": "server", "url": "https://example.test"},
            None,
            "webllm",
            ["server"],
            7,
        ):
            with self.subTest(engine=engine):
                status, body = self._post(session, {**_job_body(world_id), "engine": engine})
                self.assertEqual(status, 400, body)
                self.assertEqual(body["error"]["code"], "assistant.engine_invalid")
        self.assertFalse(cast(MagicMock, self.application.assistant_services.jobs).submit.called)

    def test_with_the_switch_off_a_client_engine_is_refused_and_nothing_is_stored(self):
        self.application.assistant_client_ai = False
        session = self._login("user-paid")
        world_id = self._create_world(session)
        for engine in ({"kind": "webllm"}, {"kind": "cloud", "provider": "openrouter"}):
            with self.subTest(engine=engine):
                status, body = self._post(session, {**_job_body(world_id), "engine": engine})
                self.assertEqual(status, 403, body)
                self.assertEqual(body["error"]["code"], "assistant.client_ai_disabled")
        self.assertFalse(cast(MagicMock, self.application.assistant_services.jobs).submit.called)

    def test_without_the_role_only_the_server_engine_is_refused(self):
        self.application.assistant_client_ai = True
        session = self._login("user-free", roles=())
        world_id = self._create_world(session)
        jobs = cast(MagicMock, self.application.assistant_services.jobs)
        for engine in (None, {"kind": "server"}):
            with self.subTest(engine=engine):
                body = (
                    _job_body(world_id)
                    if engine is None
                    else {**_job_body(world_id), "engine": engine}
                )
                status, answer = self._post(session, body)
                self.assertEqual(status, 403, answer)
                self.assertEqual(answer["error"]["code"], "assistant.premium_required")
        self.assertFalse(jobs.submit.called)

        status, answer = self._post(
            session, {**_job_body(world_id), "engine": {"kind": "cloud", "provider": "openai"}}
        )
        self.assertEqual(status, 202, answer)
        submitted = jobs.submit.call_args.kwargs
        self.assertEqual(submitted["engine_kind"], "cloud")
        self.assertEqual(
            submitted["intent"]["engine"], {"kind": "cloud", "provider": "openai", "grammar": False}
        )

    def test_a_second_open_client_job_answers_429_with_the_open_job(self):
        self.application.assistant_client_ai = True
        session = self._login("user-free", roles=())
        world_id = self._create_world(session)
        jobs = cast(MagicMock, self.application.assistant_services.jobs)
        jobs.submit.side_effect = ClientJobRunning("job-open")
        status, body = self._post(session, {**_job_body(world_id), "engine": {"kind": "webllm"}})
        self.assertEqual(status, 429, body)
        self.assertEqual(body["error"]["code"], "assistant.client_job_running")
        self.assertEqual(body["error"]["params"], {"jobId": "job-open"})

    def test_status_without_the_role_still_answers_200(self):
        session = self._login("user-free", roles=())
        world_id = self._create_world(session)
        status, _, body, _ = self._request(
            "GET",
            f"/api/assistant/status?world={world_id}",
            cookies={"__Host-quiltor_session": session},
        )
        self.assertEqual(status, 200, body)

    def test_a_login_without_role_claims_logs_a_hint(self):
        with self.assertLogs("quiltor", level="WARNING") as captured:
            self._login("user-unmapped", roles=None)
        line = self._login_hint(captured)
        self.assertEqual(line["sub"], "user-unmapped")
        self.assertIs(line["roles_claim_present"], False)
        self.assertNotIn("dropped_fields", line)
        self.assertNotIn("email", line)
        self.assertNotIn("@", json.dumps(line))

    def test_a_login_with_an_empty_role_claim_says_the_claim_was_there(self):
        with self.assertLogs("quiltor", level="WARNING") as captured:
            self._login("user-empty", roles=())
        line = self._login_hint(captured)
        self.assertEqual(line["sub"], "user-empty")
        self.assertIs(line["roles_claim_present"], True)

    def _login_hint(self, captured) -> dict[str, Any]:
        hints = [
            record.structured_fields
            for record in captured.records
            if record.getMessage() == "identity.login_without_roles"
        ]
        self.assertEqual(len(hints), 1, [r.getMessage() for r in captured.records])
        return hints[0]

    def test_a_login_with_roles_logs_no_hint(self):
        with self.assertNoLogs("quiltor", level="WARNING"):
            self._login("user-paid")


class ExtractRolesTests(unittest.TestCase):
    def test_the_flat_roles_claim_is_read_without_duplicates(self):
        claims = {"roles": ["premium", "offline_access", "premium"]}
        self.assertEqual(extract_roles(claims), ("premium", "offline_access"))

    def test_nested_keycloak_role_claims_are_ignored(self):
        """Fallback guard (D-96): only the flat `roles` claim counts."""
        claims = {
            "realm_access": {"roles": ["premium"]},
            "resource_access": {"quiltor-demo": {"roles": ["premium"]}},
        }
        self.assertEqual(extract_roles(claims), ())

    def test_missing_claims_give_no_roles(self):
        self.assertEqual(extract_roles({"sub": "x"}), ())

    def test_non_string_entries_give_no_roles(self):
        self.assertEqual(extract_roles({"roles": ["premium", 7]}), ())

    def test_a_roles_value_that_is_not_a_list_gives_no_roles(self):
        for value in ("premium", {"premium": True}, None, 1, ("premium",)):
            with self.subTest(value=value):
                self.assertEqual(extract_roles({"roles": value}), ())

    def test_more_than_the_maximum_gives_no_roles(self):
        roles = [f"role-{index}" for index in range(MAX_ROLES)]
        self.assertEqual(len(extract_roles({"roles": roles})), MAX_ROLES)
        self.assertEqual(extract_roles({"roles": [*roles, "one-more"]}), ())


class PremiumRoleConfigurationTests(unittest.TestCase):
    def _identity(self, role: str | None):
        environment = {} if role is None else {"QUILTOR_PREMIUM_ROLE": role}
        with patch.dict(os.environ, environment):
            if role is None:
                os.environ.pop("QUILTOR_PREMIUM_ROLE", None)
            return build_identity(
                True,
                issuer="https://kc.example.com/realms/quiltor",
                client_id="quiltor-demo",
                client_secret="s3cret",
            )

    def test_the_default_role(self):
        self.assertEqual(DEFAULT_PREMIUM_ROLE, "premium")
        self.assertEqual(self._identity(None).premium_role, "premium")

    def test_a_configured_role(self):
        self.assertEqual(self._identity("writers").premium_role, "writers")

    def test_an_invalid_role_is_a_startup_error_without_the_value(self):
        for value in ("has space", "x" * 256):
            with self.assertRaises(RuntimeError) as raised:
                self._identity(value)
            self.assertNotIn(value, str(raised.exception))


class RenderTokenTests(unittest.TestCase):
    """The PDF export's headless-browser subprocess can't do an interactive
    Keycloak login, so it's handed a short-lived token that redeems into a real
    session on its first request — see issue_render_token/redeem_render_token
    and the do_GET renderToken handling."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.environment_patch = patch.dict(
            os.environ, {"QUILTOR_HOST": "127.0.0.1", "QUILTOR_PUBLIC_URL": ""}
        )
        self.environment_patch.start()
        self.application = build_test_application(
            build_identity(False), make_directories(Path(self.temp.name))
        )
        _render_tokens(self.application).clear()

    def tearDown(self):
        _render_tokens(self.application).clear()
        self.application.close()
        self.environment_patch.stop()
        self.temp.cleanup()

    def test_token_redeems_to_the_issuing_users_sub(self):
        token = self.application.issue_render_token("user-alice")
        self.assertEqual(self.application.redeem_render_token(token), "user-alice")

    def test_token_is_single_use(self):
        token = self.application.issue_render_token("user-alice")
        self.application.redeem_render_token(token)
        self.assertIsNone(self.application.redeem_render_token(token))

    def test_unknown_token_does_not_redeem(self):
        self.assertIsNone(self.application.redeem_render_token("never-issued"))

    def test_expired_token_does_not_redeem(self):
        token = self.application.issue_render_token("user-alice")
        _render_tokens(self.application).expire(token)
        self.assertIsNone(self.application.redeem_render_token(token))


class RenderTokenHttpTests(_LiveAuthServerTestCase):
    def test_web_application_instances_do_not_share_security_state(self):
        other = build_test_application(
            build_identity(
                True,
                issuer="https://kc.example.com/realms/quiltor",
                client_id="quiltor-demo",
                client_secret="s3cret",
            ),
            make_directories(Path(self.temp.name) / "other"),
        )
        try:
            token = self.application.issue_render_token("user-alice")
            self.assertIs(self.httpd.application, self.application)
            self.assertIsNot(other.identity, self.application.identity)
            self.assertIsNone(other.redeem_render_token(token))
            other.bound_to_loopback = False
            self.assertTrue(self.application.bound_to_loopback)
        finally:
            other.close()

    def test_render_token_in_query_grants_a_session_cookie_on_first_request(self):
        token = self.application.issue_render_token("user-alice")
        status, _, body, set_cookies = self._request("GET", f"/api/whoami?renderToken={token}")
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(body)["ok"])
        self.assertEqual(json.loads(body)["sub"], "user-alice")
        self.assertTrue(any(c.startswith("quiltor_session=") for c in set_cookies))

    def test_render_token_is_consumed_after_first_use(self):
        token = self.application.issue_render_token("user-alice")
        self._request("GET", f"/api/whoami?renderToken={token}")
        status, _, body, _ = self._request("GET", f"/api/whoami?renderToken={token}")
        # Second use has no valid session and no valid token left, so the
        # request has no identity and never reaches the route.
        self.assertEqual(status, 401)
        self.assertFalse(json.loads(body)["ok"])


class LocalIdentityServerTest(unittest.TestCase):
    """The other half of the same server, wired to the local identity.

    Not "auth off": there is a session here too, it just belongs to the one
    person at this machine. What is genuinely absent is the *choice* of account,
    which is why /login stays a 404 while /api/whoami now always answers.
    """

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.environment_patch = patch.dict(
            os.environ, {"QUILTOR_HOST": "127.0.0.1", "QUILTOR_PUBLIC_URL": ""}
        )
        self.environment_patch.start()
        self.directories = make_directories(root)

        self.application = build_test_application(build_identity(False), self.directories)
        self.application.prepare()
        self.token = cast(LocalIdentity, self.application.identity).token

        self.httpd = server.Server(("127.0.0.1", 0), server.Handler, self.application)
        self.port = self.httpd.server_address[1]
        self.stop_serving = serve(self.httpd)

    def tearDown(self):
        self.stop_serving()
        _sessions(self.application).clear()
        self.application.close()
        self.environment_patch.stop()
        self.temp.cleanup()

    def _get(self, path: str, headers: dict | None = None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=REQUEST_TIMEOUT)
        conn.request("GET", path, headers=dict(headers or {}))
        resp = conn.getresponse()
        status, raw = resp.status, resp.read()
        conn.close()
        try:
            return status, json.loads(raw)
        except ValueError:
            return status, {}  # a 404 comes from the static fallback as HTML

    def test_the_local_user_needs_no_role_for_assistant_jobs(self):
        self.application.assistant_services = assistant_fakes()
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=REQUEST_TIMEOUT)
        conn.request(
            "POST",
            "/api/worlds/create",
            body=json.dumps({"title": "Welt", "backupUrl": ""}),
            headers={"Content-Type": "application/json"},
        )
        resp = conn.getresponse()
        world_id = json.loads(resp.read())["world"]["id"]
        conn.close()
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=REQUEST_TIMEOUT)
        conn.request(
            "POST",
            "/api/assistant/jobs",
            body=json.dumps(_job_body(world_id)),
            headers={"Content-Type": "application/json", "Idempotency-Key": "key-1"},
        )
        resp = conn.getresponse()
        status, body = resp.status, json.loads(resp.read())
        conn.close()
        self.assertEqual(status, 202, body)

    def test_a_loopback_request_needs_no_header_at_all(self):
        """The everyday desktop case: whoever reaches the port is the user."""
        status, body = self._get("/api/worlds")
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])

    def test_icons_are_served_as_images(self):
        _assert_icons_served(self, self.port)

    def test_whoami_names_the_one_user_and_nothing_about_the_server(self):
        status, body = self._get("/api/whoami")
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        # Whether there are accounts at all is a capability, with one source (T-188).
        self.assertEqual(set(body), {"ok", "sub", "email", "name"})
        self.assertEqual(body["sub"], config.LOCAL_OWNER)

    def test_https_public_url_forces_secure_cookie_without_trusting_forwarded_headers(self):
        # A bare handler: only cookie_secure() runs, so headers can be a plain dict.
        handler: Any = server.Handler.__new__(server.Handler)
        handler.server = self.httpd
        handler.headers = {}
        self.application.public_url = "https://quiltor.example.test"
        try:
            self.assertTrue(handler.cookie_secure())
        finally:
            self.application.public_url = ""
        handler.headers = {"X-Forwarded-Proto": "https"}
        with patch.dict(os.environ, {"QUILTOR_COOKIE_SECURE": "auto"}):
            self.assertFalse(handler.cookie_secure())

    def test_diagnostics_are_authenticated_json_safe_and_non_sensitive(self):
        status, body = self._get("/api/diagnostics")
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertIn("buildProfile", body["runtime"])
        self.assertIsInstance(body["metrics"]["counters"], list)
        encoded = json.dumps(body, sort_keys=True)
        self.assertNotIn(self.token, encoded)
        self.assertNotIn(str(self.directories.data), encoded)

    def test_the_account_routes_still_do_not_exist(self):
        """There is exactly one identity, so there is nothing to log in to or
        out of. A 404 says that; a redirect would imply an account system."""
        for path in ("/login", "/auth/callback"):
            with self.subTest(path=path):
                self.assertEqual(self._get(path)[0], 404)

    def test_a_bearer_token_is_accepted_when_loopback_is_not_available(self):
        self.application.bound_to_loopback = False
        status, body = self._get("/api/whoami", headers={"Authorization": f"Bearer {self.token}"})
        self.assertEqual(status, 200)
        self.assertEqual(body["sub"], config.LOCAL_OWNER)

    def test_without_loopback_and_without_a_token_there_is_no_identity(self):
        """A published instance without accounts is not open to everyone: the
        loopback shortcut is what falls away, and the token is what remains."""
        self.application.bound_to_loopback = False
        status, body = self._get("/api/whoami")
        self.assertEqual(status, 401)
        self.assertFalse(body["ok"])

    def test_a_browser_request_without_an_identity_gets_403_not_a_login_redirect(self):
        """There is no login page to send anyone to, so a non-API request has to
        be refused outright rather than bounced to a route that does not exist."""
        self.application.bound_to_loopback = False
        status, body = self._get("/")
        self.assertEqual(status, 403)
        self.assertFalse(body["ok"])

    def test_a_query_token_logs_in_and_bounces_the_secret_out_of_the_url(self):
        self.application.bound_to_loopback = False
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=REQUEST_TIMEOUT)
        conn.request("GET", f"/api/whoami?token={self.token}")
        resp = conn.getresponse()
        status, headers = resp.status, resp.getheaders()
        resp.read()
        conn.close()
        self.assertEqual(status, 302)
        self.assertEqual(dict(headers)["Location"], "/api/whoami")
        # The redirect has to carry the cookie, or the bounced request arrives
        # with neither the token nor a session and loops.
        self.assertTrue(
            any(k.lower() == "set-cookie" and v.startswith("quiltor_session=") for k, v in headers)
        )


class RefusedRequestBodyAuthTests(_LiveAuthServerTestCase):
    """Refusals before a route runs answer in full even when the body comes late.

    See tests/python/late_body.py for why the body is sent after the headers.
    """

    BODY = b'{"preset": "editor"}'

    def _send(self, path: str, cookies: dict[str, str] | None = None):
        headers = {"Content-Type": "application/json"}
        if cookies:
            headers["Cookie"] = "; ".join(f"{k}={v}" for k, v in cookies.items())
        return late_body.send(self.port, "POST", path, headers=headers, body=self.BODY)

    def _alice_world(self):
        alice = {"__Host-quiltor_session": self._login("alice")}
        status, _, raw, _ = self._request(
            "POST", "/api/worlds/create", {"title": "Alices Welt", "backupUrl": ""}, cookies=alice
        )
        self.assertEqual(status, 200, raw)
        return json.loads(raw)["world"]["id"]

    def test_a_request_without_a_session_gets_its_whole_401(self):
        for attempt in range(30):
            with self.subTest(attempt=attempt):
                answer = self._send("/api/worlds/create")
                self.assertEqual(answer.status, 401, answer.body[:200])
                self.assertFalse(answer.json()["ok"])

    def test_a_page_request_without_a_session_gets_its_whole_answer(self):
        """No API route and no session: the fallback answers without a route."""
        for attempt in range(30):
            with self.subTest(attempt=attempt):
                answer = self._send("/no-such-page")
                self.assertEqual(answer.status, 404, answer.body[:200])
                self.assertEqual(len(answer.body), int(answer.headers["content-length"]))

    def test_someone_elses_world_gets_its_whole_403(self):
        world = self._alice_world()
        bob = {"__Host-quiltor_session": self._login("bob")}
        for attempt in range(30):
            with self.subTest(attempt=attempt):
                answer = self._send(f"/api/manuscript-export/preview?world={world}", bob)
                self.assertEqual(answer.status, 403, answer.body[:200])
                self.assertFalse(answer.json()["ok"])

    def test_an_unknown_world_gets_its_whole_404(self):
        alice = {"__Host-quiltor_session": self._login("alice")}
        for attempt in range(30):
            with self.subTest(attempt=attempt):
                answer = self._send(f"/api/manuscript-export/preview?world={'0' * 32}", alice)
                self.assertEqual(answer.status, 404, answer.body[:200])
                self.assertFalse(answer.json()["ok"])


class RefreshFollowsTheProviderTests(_LiveAuthServerTestCase):
    """End to end (T-58 P2): once the access token has run out, the next request
    refreshes it, and the provider's answer decides roles and session."""

    def setUp(self):
        super().setUp()
        self.application.assistant_services = assistant_fakes()
        self.session = self._login("user-paid")
        status, _, body, _ = self._request(
            "POST",
            "/api/worlds/create",
            body={"title": "Welt", "backupUrl": ""},
            cookies={"__Host-quiltor_session": self.session},
        )
        self.assertEqual(status, 200, body)
        self.world_id = json.loads(body)["world"]["id"]
        self.refresh_calls = 0

    def _lapse(self):
        """The access token has run out; the next request has to refresh."""
        self.auth.store_session_tokens(
            self.session, {"access_token": "at", "refresh_token": "rt", "expires_in": 0}
        )

    def _provider(self, *, roles=None, failure: Exception | None = None):
        def refresh_tokens(refresh_token, **_):
            self.refresh_calls += 1
            if failure is not None:
                raise failure
            claims: dict[str, Any] = {"sub": "user-paid"}
            if roles is not None:
                claims["roles"] = list(roles)
            return {
                "access_token": "at-new",
                "refresh_token": "rt-new",
                "expires_in": 300,
                "id_token": json.dumps(claims),
            }

        for name, replacement in (
            ("refresh_tokens", refresh_tokens),
            ("verify_id_token", lambda token, nonce, **_: json.loads(token)),
        ):
            patcher = patch.object(self.auth, name, side_effect=replacement)
            patcher.start()
            self.addCleanup(patcher.stop)

    def _post_job(self):
        status, _, body, _ = self._request(
            "POST",
            "/api/assistant/jobs",
            body=_job_body(self.world_id),
            headers={"Idempotency-Key": f"key-{self.refresh_calls}"},
            cookies={"__Host-quiltor_session": self.session},
        )
        return status, json.loads(body)

    def _whoami(self):
        status, _, body, _ = self._request(
            "GET", "/api/whoami", cookies={"__Host-quiltor_session": self.session}
        )
        return status, json.loads(body)

    def test_a_withdrawn_role_refuses_the_next_job(self):
        self._provider(roles=[])
        self._lapse()
        status, body = self._post_job()
        self.assertEqual(status, 403, body)
        self.assertEqual(body["error"]["code"], "assistant.premium_required")
        self.assertEqual(self.refresh_calls, 1)

    def test_a_granted_role_admits_the_next_job_without_a_new_login(self):
        self.session = self._login("user-paid", roles=())
        self._provider(roles=[DEFAULT_PREMIUM_ROLE])
        status, body = self._post_job()
        self.assertEqual(status, 403, body)
        self._lapse()
        status, body = self._post_job()
        self.assertEqual(status, 202, body)

    def test_invalid_grant_answers_401_and_the_cookie_is_dead(self):
        self._provider(failure=TokenEndpointRejected("invalid_grant"))
        self._lapse()
        for _ in range(2):
            status, body = self._whoami()
            self.assertEqual(status, 401, body)
            self.assertEqual(body["error"]["code"], "auth.unauthenticated")
        self.assertIsNone(self.auth.get_session(self.session))
        self.assertEqual(self.refresh_calls, 1)

    def test_a_network_error_keeps_the_old_roles(self):
        self._provider(failure=ValueError("OIDC provider returned an invalid response."))
        self._lapse()
        status, body = self._whoami()
        self.assertEqual(status, 200, body)
        status, body = self._post_job()
        self.assertEqual(status, 202, body)
        self.assertEqual(self.refresh_calls, 1, "the second request falls in the backoff")

    def test_invalid_client_keeps_the_session(self):
        self._provider(failure=TokenEndpointRejected("invalid_client"))
        self._lapse()
        status, body = self._whoami()
        self.assertEqual(status, 200, body)
        self.assertIsNotNone(self.auth.get_session(self.session))


class AssistantLimitsHostedTests(_LiveAuthServerTestCase):
    """What a shared server limits (T-58 P6): open jobs per account, what the status
    tells an account without the premium role, and who may install."""

    def setUp(self):
        super().setUp()
        runtime = MagicMock()
        runtime.status.return_value = {
            "available": True,
            "mode": "local",
            "reason": "",
            "backend": "llama",
            "model": "secret-model",
        }
        self.store = AssistantJobStore(Path(self.temp.name) / "limit-jobs.sqlite3")
        jobs = MagicMock()
        jobs.submit.side_effect = lambda **kwargs: self.store.submit(**kwargs)
        self.application.assistant_services = AssistantServices(runtime, jobs)

    def _job(self, session: str, world_id: str, key: str):
        status, _, body, _ = self._request(
            "POST",
            "/api/assistant/jobs",
            body=_job_body(world_id),
            headers={"Idempotency-Key": key},
            cookies={"__Host-quiltor_session": session},
        )
        return status, json.loads(body)

    def _status(self, session: str, world_id: str):
        status, _, body, _ = self._request(
            "GET",
            f"/api/assistant/status?world={world_id}",
            cookies={"__Host-quiltor_session": session},
        )
        return status, json.loads(body)

    def test_the_fourth_open_job_gets_429_with_the_limit(self):
        session = self._login("user-paid")
        world_id = self._create_world(session)
        for index in range(3):
            status, body = self._job(session, world_id, f"key-{index}")
            self.assertEqual(status, 202, body)
        status, body = self._job(session, world_id, "key-3")
        self.assertEqual(status, 429, body)
        self.assertEqual(body["error"]["code"], "assistant.too_many_jobs")
        self.assertEqual(body["error"]["params"], {"limit": 3})
        self.assertTrue(body["error"]["retryable"])

    def test_a_nearly_full_disk_takes_no_new_job_or_world_but_saves_go_on(self):
        session = self._login("user-paid")
        world_id = self._create_world(session)
        status, body = self._job(session, world_id, "accepted")
        self.assertEqual(status, 202, body)
        cookies = {"__Host-quiltor_session": session}
        path = f"/api/manuscript?world={world_id}"
        status, headers, document, _ = self._request("GET", path, cookies=cookies)
        self.assertEqual(status, 200)

        logger = self.application.observability.logger
        with (
            patch.dict("os.environ", {"QUILTOR_MIN_FREE_BYTES": str(10**18)}),
            patch.object(logger, "event", wraps=logger.event) as logged,
        ):
            status, body = self._job(session, world_id, "new")
            self.assertEqual((status, body["error"]["code"]), (503, "server.storage_low"))
            # A refusal of its own, not a disk error the system never raised (F-N2s1-14).
            self.assertNotIn("storage.failed", [call.args[1] for call in logged.call_args_list])
            status, body = self._job(session, world_id, "accepted")
            self.assertEqual(status, 200, body)
            status, _, refused, _ = self._request(
                "POST",
                "/api/worlds/create",
                body={"title": "Neu", "backupUrl": ""},
                cookies=cookies,
            )
            self.assertEqual(
                (status, json.loads(refused)["error"]["code"]), (503, "server.storage_low")
            )
            for route, body in (
                (f"/api/place-maps?world={world_id}", {"data": "aGFsbG8="}),
                (f"/api/backup?world={world_id}", {"worldId": world_id, "message": "Stand"}),
            ):
                status, _, refused, _ = self._request("POST", route, body=body, cookies=cookies)
                self.assertEqual(
                    (status, json.loads(refused)["error"]["code"]),
                    (503, "server.storage_low"),
                    route,
                )
            _, _, worlds_now, _ = self._request("GET", "/api/worlds", cookies=cookies)
            self.assertEqual(len(json.loads(worlds_now)["worlds"]), 1)
            status, _, saved, _ = self._request(
                "POST",
                path,
                body=json.loads(document),
                headers={"If-Match": headers.get("ETag") or headers["etag"]},
                cookies=cookies,
            )
            self.assertEqual(status, 200, saved)

    def test_a_retry_of_an_accepted_job_is_no_429_at_the_limit(self):
        session = self._login("user-paid")
        world_id = self._create_world(session)
        for index in range(3):
            self._job(session, world_id, f"key-{index}")
        status, body = self._job(session, world_id, "key-0")
        self.assertEqual(status, 200, body)
        self.assertFalse(body["created"])

    def test_the_limit_is_the_configured_one_and_per_account(self):
        self.application.assistant_max_open_jobs = 1
        first = self._login("user-one")
        second = self._login("user-two")
        first_world = self._create_world(first)
        second_world = self._create_world(second)
        self.assertEqual(self._job(first, first_world, "key-a")[0], 202)
        status, body = self._job(first, first_world, "key-b")
        self.assertEqual(status, 429, body)
        self.assertEqual(body["error"]["params"], {"limit": 1})
        self.assertEqual(self._job(second, second_world, "key-a")[0], 202)

    def test_status_without_the_role_is_exactly_the_hint_payload(self):
        session = self._login("user-free", roles=())
        world_id = self._create_world(session)
        status, body = self._status(session, world_id)
        self.assertEqual(status, 200, body)
        self.assertEqual(
            body,
            {
                "ok": True,
                "available": False,
                "premium": False,
                "installed": False,
                "reason": "",
                "chunks": 0,
            },
        )

    def test_status_with_the_role_has_the_runtime_fields_and_premium(self):
        session = self._login("user-paid")
        world_id = self._create_world(session)
        status, body = self._status(session, world_id)
        self.assertEqual(status, 200, body)
        self.assertIs(body["premium"], True)
        self.assertIs(body["available"], True)
        self.assertEqual(body["backend"], "llama")

    def test_installing_is_refused_on_a_hosted_server_for_everyone(self):
        for roles in ((), (DEFAULT_PREMIUM_ROLE,)):
            with self.subTest(roles=roles):
                session = self._login("user-install", roles=roles)
                status, _, body, _ = self._request(
                    "POST",
                    "/api/assistant/install",
                    body={},
                    cookies={"__Host-quiltor_session": session},
                )
                self.assertEqual(status, 403, body)
                self.assertEqual(json.loads(body)["error"]["code"], "install.forbidden_hosted")


class OneHostedAccountOverTimeTests(_LiveAuthServerTestCase):
    """T-58 end to end: one OIDC account on a shared server, followed through every part.

    The gate (G0), the status without the role and the open-job limit (P6), roles that follow
    the provider at every refresh (P2) and a session the provider ended (P2) -- in one run
    against one live server, the way they meet in operation.
    """

    def setUp(self):
        super().setUp()
        runtime = MagicMock()
        runtime.status.return_value = {
            "available": True,
            "mode": "local",
            "reason": "",
            "backend": "llama",
            "model": "secret-model",
        }
        self.store = AssistantJobStore(Path(self.temp.name) / "journey-jobs.sqlite3")
        jobs = MagicMock()
        jobs.submit.side_effect = lambda **kwargs: self.store.submit(**kwargs)
        self.application.assistant_services = AssistantServices(runtime, jobs)
        # What the provider answers at the next refresh; changed as the account's roles change.
        self.provider: dict[str, Any] = {"roles": [], "failure": None}
        self.refreshes = 0

        def refresh_tokens(refresh_token, **_):
            self.refreshes += 1
            if self.provider["failure"] is not None:
                raise self.provider["failure"]
            claims = {"sub": "user-journey", "roles": list(self.provider["roles"])}
            return {
                "access_token": f"at-{self.refreshes}",
                "refresh_token": f"rt-{self.refreshes}",
                "expires_in": 300,
                "id_token": json.dumps(claims),
            }

        for name, replacement in (
            ("refresh_tokens", refresh_tokens),
            ("verify_id_token", lambda token, nonce, **_: json.loads(token)),
        ):
            patcher = patch.object(self.auth, name, side_effect=replacement)
            patcher.start()
            self.addCleanup(patcher.stop)

    def _lapse(self, session: str) -> None:
        """The access token has run out; the next request asks the provider again."""
        self.auth.store_session_tokens(
            session, {"access_token": "at", "refresh_token": "rt", "expires_in": 0}
        )

    def _call(self, method: str, path: str, session: str, body=None, key: str | None = None):
        status, _, raw, _ = self._request(
            method,
            path,
            body=body,
            headers={"Idempotency-Key": key} if key else None,
            cookies={"__Host-quiltor_session": session},
        )
        return status, json.loads(raw)

    def test_gate_status_refresh_and_limit_follow_the_account_through_one_session(self):
        session = self._login("user-journey", roles=())
        status, body = self._call(
            "POST", "/api/worlds/create", session, body={"title": "Welt", "backupUrl": ""}
        )
        self.assertEqual(status, 200, body)
        world_id = body["world"]["id"]

        def job(key: str):
            return self._call("POST", "/api/assistant/jobs", session, _job_body(world_id), key)

        # Without the role: the gate refuses, the status only says so.
        status, body = job("key-0")
        self.assertEqual(status, 403, body)
        self.assertEqual(body["error"]["code"], "assistant.premium_required")
        status, body = self._call("GET", f"/api/assistant/status?world={world_id}", session)
        self.assertEqual(status, 200, body)
        self.assertEqual(
            body,
            {
                "ok": True,
                "available": False,
                "premium": False,
                "installed": False,
                "reason": "",
                "chunks": 0,
            },
        )

        # The role is granted in Keycloak; the next refresh brings it, no new login.
        self.provider["roles"] = [DEFAULT_PREMIUM_ROLE]
        self._lapse(session)
        for index in range(1, 4):
            status, body = job(f"key-{index}")
            self.assertEqual(status, 202, body)
        self.assertEqual(self.refreshes, 1)

        # Three jobs are open: the fourth is refused with the limit.
        status, body = job("key-4")
        self.assertEqual(status, 429, body)
        self.assertEqual(body["error"]["code"], "assistant.too_many_jobs")
        self.assertEqual(body["error"]["params"], {"limit": 3})

        # The role is withdrawn; the next refresh takes it away again.
        self.provider["roles"] = []
        self._lapse(session)
        status, body = job("key-5")
        self.assertEqual(status, 403, body)
        self.assertEqual(body["error"]["code"], "assistant.premium_required")
        self.assertEqual(self.refreshes, 2)

        # Keycloak ends the session: invalid_grant, and every request is 401 from then on.
        self.provider["failure"] = TokenEndpointRejected("invalid_grant")
        self._lapse(session)
        for path in ("/api/whoami", f"/api/assistant/status?world={world_id}"):
            status, body = self._call("GET", path, session)
            self.assertEqual(status, 401, body)
            self.assertEqual(body["error"]["code"], "auth.unauthenticated")
        self.assertIsNone(self.auth.get_session(session))
        self.assertEqual(self.refreshes, 3)


if __name__ == "__main__":
    unittest.main()
