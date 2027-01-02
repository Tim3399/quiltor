"""T-268 audit D1: the OIDC login flow (checklist 1.1-1.6, 1.8, 1.14, 1.15).

Every test drives a real hosted server over HTTP against the in-process provider of
`test_audit268_identity_support`. A test that proves a gap is marked
`@unittest.expectedFailure` and names its finding (S268-<n>); when the fix lands
the decorator is the thing that has to go.
"""

from __future__ import annotations

import os
import time
import unittest
import urllib.parse
from typing import Any
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.bootstrap import build_identity, build_web_application
from quiltor.bootstrap.web import trusted_proxies
from quiltor.infrastructure.identity.runtime import MAX_SESSIONS_PER_SUB
from tests.python.test_audit268_identity_support import (
    CLIENT_ID,
    ISSUER,
    PUBLIC_URL,
    SESSION_COOKIE,
    STATE_COOKIE,
    HostedHarness,
    make_directories,
)


def _query(url: str) -> dict[str, str]:
    return {k: v[0] for k, v in urllib.parse.parse_qs(urllib.parse.urlsplit(url).query).items()}


class StateAndPkceTests(HostedHarness):
    """1.1 state, 1.2 nonce, 1.3 PKCE, 1.4 redirect_uri."""

    def _callback(self, code: str, state: str, state_cookie: str | None):
        cookies = {STATE_COOKIE: state_cookie} if state_cookie is not None else None
        return self.request("GET", f"/auth/callback?code={code}&state={state}", cookies=cookies)

    def test_state_is_single_use(self) -> None:
        self.provider.add_account("alice")
        location, state, cookie = self.begin_login()
        code = self.provider.authorize(location, "alice")
        first = self._callback(code, state, cookie)
        self.assertEqual(first[1]["location"], "/")
        # Replaying the very same callback: state is consumed, so no second session.
        code2 = self.provider.authorize(location, "alice")
        second = self._callback(code2, state, cookie)
        self.assertEqual(second[1]["location"], "/?authError=expired")
        self.assertFalse([c for c in second[3] if c.startswith(SESSION_COOKIE + "=")])

    def test_state_in_the_query_must_match_the_browsers_own_cookie(self) -> None:
        """Login CSRF: someone else's callback link, opened in a browser that never
        started that login, creates no session."""
        self.provider.add_account("mallory")
        location, state, _cookie = self.begin_login()
        code = self.provider.authorize(location, "mallory")
        # Without a cookie the login starts again (T-713), for the browser that asks.
        restart = "/login?restart=1"
        for cookie, target in (
            (None, restart),
            ("", restart),
            ("another-state", "/?authError=state"),
        ):
            with self.subTest(cookie=cookie):
                status, headers, _, set_cookies = self._callback(code, state, cookie)
                self.assertEqual(status, 302)
                self.assertEqual(headers["location"], target)
                self.assertFalse([c for c in set_cookies if c.startswith(SESSION_COOKIE + "=")])
        # The refusal did not burn the pending login: the right browser can still finish.
        status, headers, _, _ = self._callback(code, state, state)
        self.assertEqual(headers["location"], "/")

    def test_a_login_under_way_across_an_update_starts_again(self) -> None:
        """T-713: the browser holds the old plain-named state cookie, or none, and the
        restarted server no longer knows the pending login."""
        self.provider.add_account("alice")
        for label, held in (("the old name", "quiltor_login_state"), ("no cookie", None)):
            with self.subTest(label):
                location, state, cookie = self.begin_login()
                code = self.provider.authorize(location, "alice")
                self.gateway.clear()
                status, headers, _, set_cookies = self.request(
                    "GET",
                    f"/auth/callback?code={code}&state={state}",
                    cookies={held: cookie} if held else None,
                )
                self.assertEqual(status, 302)
                self.assertEqual(headers["location"], "/login?restart=1")
                self.assertFalse([c for c in set_cookies if c.startswith(SESSION_COOKIE + "=")])
                # The new login goes through.
                location, state, cookie = self.begin_login("?restart=1")
                code = self.provider.authorize(location, "alice")
                _, headers, _, set_cookies = self._callback(code, state, cookie)
                self.assertEqual(headers["location"], "/")
                self.assertTrue([c for c in set_cookies if c.startswith(SESSION_COOKIE + "=")])

    def test_a_restarted_login_without_a_cookie_does_not_start_a_third_one(self) -> None:
        """A browser that keeps no cookie must not loop between the provider and /login."""
        self.provider.add_account("alice")
        location, state, _cookie = self.begin_login("?restart=1")
        code = self.provider.authorize(location, "alice")
        _, headers, _, set_cookies = self._callback(code, state, None)
        self.assertEqual(headers["location"], "/?authError=state")
        self.assertFalse([c for c in set_cookies if c.startswith(SESSION_COOKIE + "=")])

    def test_a_plain_named_state_cookie_is_not_accepted(self) -> None:
        """T-713: a neighbouring subdomain can set the plain name, so it counts for nothing."""
        self.provider.add_account("mallory")
        location, state, cookie = self.begin_login()
        code = self.provider.authorize(location, "mallory")
        _, headers, _, set_cookies = self.request(
            "GET",
            f"/auth/callback?code={code}&state={state}",
            cookies={"quiltor_login_state": cookie},
        )
        self.assertNotEqual(headers["location"], "/")
        self.assertFalse([c for c in set_cookies if c.startswith(SESSION_COOKIE + "=")])

    def test_state_expires_after_ten_minutes(self) -> None:
        self.provider.add_account("alice")
        location, state, cookie = self.begin_login()
        code = self.provider.authorize(location, "alice")
        self.clock.advance(601)
        _, headers, _, _ = self._callback(code, state, cookie)
        self.assertEqual(headers["location"], "/?authError=expired")

    def test_state_cookie_lives_ten_minutes_and_is_cleared_after_the_callback(self) -> None:
        _location, _state, _cookie = self.begin_login()
        _, _, _, cookies = self.request("GET", "/login")
        state_cookie = next(c for c in cookies if c.startswith(STATE_COOKIE + "="))
        self.assertIn("Max-Age=600", state_cookie)
        self.provider.add_account("alice")
        location, state, cookie = self.begin_login()
        code = self.provider.authorize(location, "alice")
        _, _, _, set_cookies = self._callback(code, state, cookie)
        cleared = next(c for c in set_cookies if c.startswith(STATE_COOKIE + "="))
        self.assertIn("Max-Age=0", cleared)

    def test_a_token_without_the_nonce_or_with_another_one_is_refused(self) -> None:
        for label, change in (
            ("no nonce", lambda p: setattr(p, "omit_nonce", True)),
            ("other nonce", lambda p: p.token_claims_override.update({"nonce": "not-mine"})),
        ):
            with self.subTest(label):
                self.provider.omit_nonce = False
                self.provider.token_claims_override = {}
                self.provider.add_account("alice")
                location, state, cookie = self.begin_login()
                code = self.provider.authorize(location, "alice")
                change(self.provider)
                _, headers, _, set_cookies = self._callback(code, state, cookie)
                self.assertEqual(headers["location"], "/?authError=exchange")
                self.assertFalse([c for c in set_cookies if c.startswith(SESSION_COOKIE + "=")])

    def test_authorize_url_uses_s256_and_the_verifier_never_leaves_the_server(self) -> None:
        location, state, cookie = self.begin_login()
        query = _query(location)
        self.assertEqual(query["code_challenge_method"], "S256")
        self.assertEqual(query["response_type"], "code")
        self.assertEqual(query["client_id"], CLIENT_ID)
        verifier = self.gateway._pending[state]["verifier"]
        self.assertGreaterEqual(len(verifier), 43)
        self.assertNotIn(verifier, location)
        self.assertNotIn(verifier, cookie)
        self.assertNotEqual(query["code_challenge"], verifier)
        # The provider checked the challenge during the exchange: a full login works.
        self.provider.add_account("alice")
        code = self.provider.authorize(location, "alice")
        _, headers, _, set_cookies = self._callback(code, state, cookie)
        self.assertEqual(headers["location"], "/")
        self.assertNotIn(verifier, "".join(set_cookies))

    def test_the_client_secret_is_only_sent_to_the_token_endpoint(self) -> None:
        location, _state, _cookie = self.begin_login()
        self.assertNotIn("secret", location)
        self.assertNotIn("audit-secret", location)

    def test_redirect_uri_comes_from_the_public_url_not_from_request_headers(self) -> None:
        hostile = {
            "Host": "evil.example",
            "X-Forwarded-Host": "evil.example",
            "X-Forwarded-Proto": "http",
            "Forwarded": "host=evil.example;proto=http",
            "Origin": "https://evil.example",
        }
        _, headers, _, _ = self.request("GET", "/login", headers=hostile)
        self.assertEqual(_query(headers["location"])["redirect_uri"], f"{PUBLIC_URL}/auth/callback")

    def test_without_a_public_url_an_oidc_server_does_not_start(self) -> None:
        import os
        from unittest.mock import patch

        from quiltor.bootstrap import build_identity
        from quiltor.bootstrap.web import _validated_public_url

        with patch.dict(os.environ):
            os.environ.pop("QUILTOR_PUBLIC_URL", None)
            with self.assertRaises(RuntimeError):
                _validated_public_url(build_identity(True, gateway=self.gateway))

    def test_the_exchange_uses_the_redirect_uri_of_the_login_not_a_later_one(self) -> None:
        _location, state, _cookie = self.begin_login()
        self.assertEqual(
            self.gateway._pending[state]["redirect_uri"], f"{PUBLIC_URL}/auth/callback"
        )

    def test_a_state_cookie_inside_another_cookies_value_is_not_read(self) -> None:
        """T-713: a neighbouring subdomain may set a cookie `a` whose value looks like a
        second one; the browser sends it as one cookie."""
        self.provider.add_account("mallory")
        location, state, cookie = self.begin_login()
        code = self.provider.authorize(location, "mallory")
        for label, prefix in (("a space", "a=b "), ("no-break space", "\xa0")):
            with self.subTest(label):
                _, headers, _, set_cookies = self.request(
                    "GET",
                    f"/auth/callback?code={code}&state={state}",
                    headers={"Cookie": f"{prefix}{STATE_COOKIE}={cookie}"},
                )
                self.assertNotEqual(headers["location"], "/")
                self.assertFalse([c for c in set_cookies if c.startswith(SESSION_COOKIE + "=")])



class IdTokenVerificationTests(HostedHarness):
    """1.5: a token that is not the provider's, not for us, or not valid now gives no session."""

    def _attempt(self, mutate: Any) -> tuple[str, list[str]]:
        self.provider.add_account("alice", roles=("premium",))
        location, state, cookie = self.begin_login()
        code = self.provider.authorize(location, "alice")
        mutate()
        _, headers, _, set_cookies = self.request(
            "GET", f"/auth/callback?code={code}&state={state}", cookies={STATE_COOKIE: cookie}
        )
        return headers["location"], [c for c in set_cookies if c.startswith(SESSION_COOKIE + "=")]

    def _reset(self) -> None:
        self.provider.token_claims_override = {}
        self.provider.sign_with_other_key = False
        self.provider.aud_override = None
        self.provider.issuer_override = None

    def test_claims_that_do_not_belong_to_this_login_are_refused(self) -> None:
        now = int(time.time())
        cases = {
            "wrong audience": lambda: setattr(self.provider, "aud_override", "someone-else"),
            "audience list without azp": lambda: setattr(
                self.provider, "aud_override", [CLIENT_ID, "backup"]
            ),
            "wrong issuer": lambda: setattr(self.provider, "issuer_override", ISSUER + "/evil"),
            "expired": lambda: self.provider.token_claims_override.update(
                {"exp": now - 3600, "iat": now - 7200}
            ),
            "issued in the future": lambda: self.provider.token_claims_override.update(
                {"iat": now + 3600}
            ),
            "not yet valid": lambda: self.provider.token_claims_override.update(
                {"nbf": now + 3600}
            ),
            "other azp": lambda: self.provider.token_claims_override.update({"azp": "other"}),
            "reserved internal subject": lambda: self.provider.token_claims_override.update(
                {"sub": "quiltor-internal:local-owner"}
            ),
            "empty subject": lambda: self.provider.token_claims_override.update({"sub": ""}),
            "signed with another key": lambda: setattr(self.provider, "sign_with_other_key", True),
        }
        for label, mutate in cases.items():
            with self.subTest(label):
                self._reset()
                location, cookies = self._attempt(mutate)
                self.assertEqual(location, "/?authError=exchange")
                self.assertEqual(cookies, [])

    def test_unsigned_and_symmetric_tokens_are_refused(self) -> None:
        import jwt

        real_now = int(time.time())
        claims = {
            "iss": ISSUER,
            "aud": CLIENT_ID,
            "sub": "alice",
            "iat": real_now,
            "exp": real_now + 3600,
            "roles": ["premium"],
        }
        forged = {
            "alg none": lambda nonce: jwt.encode(
                {**claims, "nonce": nonce},
                key=None,  # pyright: ignore[reportArgumentType]
                algorithm="none",
                headers={"kid": self.provider.kid},
            ),
            "HS256 with the public JWK as secret": lambda nonce: jwt.encode(
                {**claims, "nonce": nonce},
                key=str(self.provider.jwk()["n"]).encode("ascii") * 4,
                algorithm="HS256",
                headers={"kid": self.provider.kid},
            ),
            "unknown kid": lambda nonce: self.provider.sign(
                {**claims, "nonce": nonce}, kid="not-published"
            ),
        }
        for label, build in forged.items():
            with self.subTest(label):
                self.provider.add_account("alice", roles=("premium",))
                location, state, cookie = self.begin_login()
                code = self.provider.authorize(location, "alice")
                nonce = _query(location)["nonce"]
                original = self.provider.id_token
                self.provider.id_token = lambda sub, *, nonce=None, _b=build, _n=nonce: _b(_n)  # type: ignore[method-assign]
                try:
                    _, headers, _, set_cookies = self.request(
                        "GET",
                        f"/auth/callback?code={code}&state={state}",
                        cookies={STATE_COOKIE: cookie},
                    )
                finally:
                    self.provider.id_token = original  # type: ignore[method-assign]
                self.assertEqual(headers["location"], "/?authError=exchange")
                self.assertFalse([c for c in set_cookies if c.startswith(SESSION_COOKIE + "=")])

    def test_an_exchange_without_an_id_token_gives_no_session(self) -> None:
        self.provider.add_account("alice")
        location, state, cookie = self.begin_login()
        code = self.provider.authorize(location, "alice")
        original = self.provider._code_grant

        def without_id_token(fields):
            answer = original(fields)
            answer.pop("id_token")
            return answer

        self.provider._code_grant = without_id_token  # type: ignore[method-assign]
        _, headers, _, set_cookies = self.request(
            "GET", f"/auth/callback?code={code}&state={state}", cookies={STATE_COOKIE: cookie}
        )
        self.assertEqual(headers["location"], "/?authError=exchange")
        self.assertFalse([c for c in set_cookies if c.startswith(SESSION_COOKIE + "=")])

    def test_discovery_endpoints_on_a_foreign_origin_are_refused(self) -> None:
        """A poisoned discovery document cannot send the browser or the client secret elsewhere."""
        from quiltor.infrastructure.identity.runtime import StdlibIdentityGateway

        for name in ("authorization_endpoint", "token_endpoint", "jwks_uri"):
            with self.subTest(name):
                document = {**self.provider.discovery(), name: "https://evil.example/x"}

                class Poisoned:
                    def request(self, url, data=None, headers=None, _d=document):
                        return _d

                gateway = StdlibIdentityGateway(
                    self.gateway.configuration, transport=Poisoned(), clock=self.clock
                )
                with self.assertRaises(ValueError):
                    gateway.discover()

    def test_the_session_roles_come_from_the_flat_claim_only(self) -> None:
        self.provider.token_claims_override = {"realm_access": {"roles": ["premium"]}}
        session = self.login("alice", roles=())
        status, document, _, _ = self.json_request(
            "GET", "/api/capabilities", cookies={SESSION_COOKIE: session}
        )
        self.assertEqual(status, 200)
        self.assertFalse(document["user"]["serverAi"])


class CookieAndLogoutTests(HostedHarness):
    """1.6 cookie flags, 1.8 logout."""

    def _session_cookie_header(self) -> str:
        self.provider.add_account("alice")
        location, state, cookie = self.begin_login()
        code = self.provider.authorize(location, "alice")
        _, _, _, cookies = self.request(
            "GET", f"/auth/callback?code={code}&state={state}", cookies={STATE_COOKIE: cookie}
        )
        return next(c for c in cookies if c.startswith(SESSION_COOKIE + "="))

    def test_the_session_cookie_is_httponly_lax_secure_and_a_day_long(self) -> None:
        header = self._session_cookie_header()
        attributes = {part.strip().lower() for part in header.split(";")[1:]}
        self.assertIn("httponly", attributes)
        self.assertIn("secure", attributes)
        self.assertIn("samesite=lax", attributes)
        self.assertIn("path=/", attributes)
        self.assertIn("max-age=86400", attributes)
        self.assertFalse([a for a in attributes if a.startswith("domain")], header)

    def test_secure_follows_the_https_public_url_and_cannot_be_switched_off(self) -> None:
        import os
        from unittest.mock import patch

        from quiltor.bootstrap import build_identity
        from quiltor.bootstrap.web import _validated_public_url

        with patch.dict(os.environ, {"QUILTOR_COOKIE_SECURE": "0"}):
            with self.assertRaises(RuntimeError):
                _validated_public_url(build_identity(True, gateway=self.gateway))

    def test_the_session_id_has_enough_entropy_and_is_new_on_every_login(self) -> None:
        first = self.login("alice")
        second = self.login("alice")
        self.assertNotEqual(first, second)
        self.assertGreaterEqual(len(first), 40)

    def test_logout_destroys_the_session_clears_cookies_and_names_only_the_public_url(self) -> None:
        session = self.login("alice")
        status, document, _headers, cookies = self.json_request(
            "POST",
            "/logout",
            {},
            cookies={SESSION_COOKIE: session},
            headers={"Host": "evil.example"},
        )
        self.assertEqual(status, 200)
        self.assertTrue(all("Max-Age=0" in c for c in cookies), cookies)
        logout = urllib.parse.urlsplit(document["logoutUrl"])
        self.assertEqual(f"{logout.scheme}://{logout.netloc}", "https://kc.audit.test")
        query = urllib.parse.parse_qs(logout.query)
        # `_validate_secure_url` strips the trailing slash the handler appended.
        self.assertEqual(query["post_logout_redirect_uri"], [PUBLIC_URL])
        self.assertIn("id_token_hint", query)
        status, _, _, _ = self.json_request("GET", "/api/whoami", cookies={SESSION_COOKIE: session})
        self.assertEqual(status, 401)

    def test_a_repeated_logout_names_the_same_session_to_the_provider(self) -> None:
        # The first answer was lost with its Set-Cookie, so the browser asks again with the same
        # cookie (F-425-3). Without the hint the provider refuses and its session stays open.
        session = self.login("alice")
        urls = []
        for _ in range(2):
            status, document, _, _ = self.json_request(
                "POST", "/logout", {}, cookies={SESSION_COOKIE: session}
            )
            self.assertEqual(status, 200)
            urls.append(document["logoutUrl"])
        self.assertIn("id_token_hint", urls[0])
        self.assertEqual(urls[0], urls[1])
        # It is no session: nothing else answers to that cookie.
        status, _, _, _ = self.json_request("GET", "/api/whoami", cookies={SESSION_COOKIE: session})
        self.assertEqual(status, 401)

    def test_a_logout_after_the_session_expired_is_accepted_by_the_provider(self) -> None:
        session = self.login("alice")
        self.clock.advance(24 * 3600 + 1)
        status, document, _, _ = self.json_request(
            "POST", "/logout", {}, cookies={SESSION_COOKIE: session}
        )
        self.assertEqual(status, 200)
        query = _query(document["logoutUrl"])
        self.assertNotIn("id_token_hint", query)
        self.assertEqual(query["post_logout_redirect_uri"], PUBLIC_URL)
        self.assertEqual(self.provider.end_session(document["logoutUrl"]), "asks")

    def test_a_logout_in_time_ends_the_providers_session_without_asking(self) -> None:
        session = self.login("alice")
        _, document, _, _ = self.json_request(
            "POST", "/logout", {}, cookies={SESSION_COOKIE: session}
        )
        self.assertEqual(
            list(_query(document["logoutUrl"])), ["id_token_hint", "post_logout_redirect_uri"]
        )
        self.assertEqual(self.provider.end_session(document["logoutUrl"]), "ended")

    def test_logout_without_a_session_still_answers_and_hints_nothing(self) -> None:
        status, document, _, _ = self.json_request("POST", "/logout", {})
        self.assertEqual(status, 200)
        self.assertNotIn("id_token_hint", document["logoutUrl"])

    def test_a_get_on_logout_does_nothing(self) -> None:
        session = self.login("alice")
        status, _, _, _ = self.request("GET", "/logout", cookies={SESSION_COOKIE: session})
        self.assertEqual(status, 404)
        status, _, _, _ = self.json_request("GET", "/api/whoami", cookies={SESSION_COOKIE: session})
        self.assertEqual(status, 200)

    def test_the_session_cookie_carries_the_host_prefix(self) -> None:
        """T-713: no neighbouring subdomain can set a session."""
        header = self._session_cookie_header()
        self.assertTrue(header.startswith("__Host-"), header.split("=", 1)[0])

    def test_the_login_state_cookie_carries_the_host_prefix(self) -> None:
        """S268-1: without `__Host-` a sibling subdomain can toss `quiltor_login_state`
        (Domain=quiltor.app) and so pin a victim's callback to the attacker's login."""
        _, _, _, cookies = self.request("GET", "/login")
        names = [cookie.split("=", 1)[0] for cookie in cookies]
        self.assertTrue(any("quiltor_login_state" in name for name in names), names)
        self.assertIn("__Host-quiltor_login_state", names)

    def _whoami(self, cookie_header: str) -> int:
        return self.request("GET", "/api/whoami", headers={"Cookie": cookie_header})[0]

    def test_a_session_cookie_inside_another_cookies_value_is_not_read(self) -> None:
        """T-713: as the login-state cookie above, for a planted session."""
        session = self.login("mallory")
        for label, prefix in (("a space", "a=b "), ("no-break space", "\xa0")):
            with self.subTest(label):
                self.assertEqual(self._whoami(f"{prefix}{SESSION_COOKIE}={session}"), 401)

    def test_a_strange_part_beside_our_cookie_does_not_hide_it(self) -> None:
        session = self.login("alice")
        ours = f"{SESSION_COOKIE}={session}"
        for strange in ("", "junk", "=v", 'x="open', "a b=c", "k\xe9=\xfc", "{}=[]"):
            for header in (f"{strange}; {ours}", f"{ours}; {strange}"):
                with self.subTest(header.replace(session, "<id>")):
                    self.assertEqual(self._whoami(header), 200)



class LoginCapacityTests(HostedHarness):
    """1.14 pending logins, 1.15 session capacity."""

    def _behind_proxy(self) -> None:
        """The test client connects from 127.0.0.1, which stands in for the proxy."""
        self.application.trusted_proxies = frozenset({"127.0.0.1"})

    def _start_from(self, client: str) -> int:
        return self.request("GET", "/login", headers={"X-Forwarded-For": client})[0]

    def test_without_trusted_proxies_there_is_no_per_client_limit(self) -> None:
        """S268-2: the server cannot tell clients apart, so only the global cap applies."""
        statuses = [self.request("GET", "/login")[0] for _ in range(80)]
        self.assertEqual(set(statuses), {302})

    def test_without_trusted_proxies_a_forwarded_header_is_not_believed(self) -> None:
        statuses = [self._start_from(f"203.0.113.{index}") for index in range(80)]
        self.assertEqual(set(statuses), {302})

    def test_behind_a_trusted_proxy_each_forwarded_client_is_counted_on_its_own(self) -> None:
        self._behind_proxy()
        flooder = [self._start_from("203.0.113.1") for _ in range(80)]
        self.assertEqual(flooder.count(302), 64)
        self.assertEqual(set(flooder) - {302}, {503})
        self.assertEqual(self._start_from("203.0.113.2"), 302)

    def test_the_last_forwarded_entry_counts_not_one_the_client_wrote(self) -> None:
        self._behind_proxy()
        statuses = [self._start_from(f"198.51.100.{index}, 203.0.113.1") for index in range(80)]
        self.assertEqual(statuses.count(302), 64)
        self.assertEqual(set(statuses) - {302}, {503})

    def test_a_trusted_proxy_without_a_usable_forwarded_entry_gives_no_limit(self) -> None:
        self._behind_proxy()
        statuses = [self.request("GET", "/login")[0] for _ in range(80)]
        self.assertEqual(set(statuses), {302})
        statuses = [self._start_from("not-an-address") for _ in range(80)]
        self.assertEqual(set(statuses), {302})

    def test_a_forged_forwarded_header_from_another_address_is_ignored(self) -> None:
        """The connection is not from a trusted proxy: it counts under its own address."""
        self.application.trusted_proxies = frozenset({"10.9.8.7"})
        statuses = [self._start_from(f"203.0.113.{index}") for index in range(80)]
        self.assertEqual(statuses.count(302), 64)
        self.assertEqual(set(statuses) - {302}, {503})

    def test_an_invalid_trusted_proxies_setting_stops_the_start(self) -> None:
        for text in ("proxy.example", "10.0.0.0/8", "10.0.0.1,", "10.0.0.1 10.0.0.2", "999.1.1.1"):
            with self.subTest(text=text):
                with self.assertRaisesRegex(RuntimeError, "QUILTOR_TRUSTED_PROXIES"):
                    trusted_proxies(text)
        self.assertEqual(trusted_proxies(""), frozenset())
        self.assertEqual(trusted_proxies("10.0.0.1, ::1"), frozenset({"10.0.0.1", "::1"}))
        with patch.dict(os.environ, {"QUILTOR_TRUSTED_PROXIES": "nope"}):
            with self.assertRaisesRegex(RuntimeError, "QUILTOR_TRUSTED_PROXIES"):
                build_web_application(
                    identity=build_identity(True, gateway=self.gateway),
                    app_directories=make_directories(self.root / "second"),
                )

    def test_an_anonymous_flood_of_login_starts_does_not_break_a_login_in_progress(self) -> None:
        """S268-2: behind a proxy, a flood from one client does not evict the logins of
        others (a per-address cap that refuses the flooder instead of displacing them)."""
        self._behind_proxy()
        self.provider.add_account("alice")
        _, headers, _, cookies = self.request(
            "GET", "/login", headers={"X-Forwarded-For": "203.0.113.2"}
        )
        location = headers["location"]
        state = _query(location)["state"]
        cookie = next(c for c in cookies if c.startswith(STATE_COOKIE + ""))
        cookie = cookie.split(";", 1)[0].split("=", 1)[1]
        code = self.provider.authorize(location, "alice")
        for _ in range(300):
            self._start_from("203.0.113.1")
        _, headers, _, _ = self.request(
            "GET", f"/auth/callback?code={code}&state={state}", cookies={STATE_COOKIE: cookie}
        )
        self.assertEqual(headers["location"], "/")

    def test_a_flood_does_not_cost_a_provider_request_per_start(self) -> None:
        self.begin_login()
        before = len(self.provider.requests)
        for _ in range(50):
            self.begin_login()
        self.assertEqual(len(self.provider.requests), before, "discovery is cached")

    def test_pending_logins_never_exceed_the_cap_and_expire(self) -> None:
        for _ in range(300):
            self.request("GET", "/login")
        self.assertLessEqual(len(self.gateway._pending), 256)
        self.clock.advance(601)
        self.begin_login()
        self.assertEqual(len(self.gateway._pending), 1)

    def _fill_sessions(self, count: int) -> None:
        for index in range(count):
            self.gateway.create_session(f"filler-{index}", "", "")

    def test_a_full_session_store_turns_the_callback_into_a_503_without_interna(self) -> None:
        """S268-3: sessions of 4096 other accounts fill the store; a login is asked to retry."""
        self._fill_sessions(4096)
        self.provider.add_account("bob")
        location, state, cookie = self.begin_login()
        code = self.provider.authorize(location, "bob")
        status, _headers, body, set_cookies = self.request(
            "GET", f"/auth/callback?code={code}&state={state}", cookies={STATE_COOKIE: cookie}
        )
        self.assertEqual(status, 503)
        self.assertNotIn(b"capacity", body.lower())
        self.assertNotIn(b"Traceback", body)
        self.assertFalse([c for c in set_cookies if c.startswith(SESSION_COOKIE + "=")])

    def test_one_account_cannot_fill_the_session_store_for_everybody(self) -> None:
        """S268-3: sessions of one `sub` are capped, or the oldest session of the same
        `sub` is replaced, so the global capacity cannot be taken by one account."""
        for _ in range(4100):
            try:
                self.gateway.create_session("greedy", "", "")
            except RuntimeError:
                break
        self.provider.add_account("bob")
        location, state, cookie = self.begin_login()
        code = self.provider.authorize(location, "bob")
        _, headers, _, _ = self.request(
            "GET", f"/auth/callback?code={code}&state={state}", cookies={STATE_COOKIE: cookie}
        )
        self.assertEqual(headers["location"], "/")

    def test_the_oldest_session_of_the_same_account_is_the_one_that_goes(self) -> None:
        """S268-3: at the per-account cap the account's own oldest session is replaced."""
        other = self.gateway.create_session("someone-else", "", "")
        first = self.gateway.create_session("greedy", "", "")
        self.clock.advance(1)
        ids = [self.gateway.create_session("greedy", "", "") for _ in range(MAX_SESSIONS_PER_SUB)]
        self.assertIsNone(self.gateway.get_session(first))
        self.assertTrue(all(self.gateway.get_session(key) for key in ids))
        self.assertIsNotNone(self.gateway.get_session(other))

    def test_sessions_of_expired_logins_make_room_again(self) -> None:
        self._fill_sessions(4096)
        self.clock.advance(24 * 3600 + 1)
        self.provider.add_account("bob")
        self.assertTrue(self.login("bob"))


if __name__ == "__main__":
    unittest.main()
