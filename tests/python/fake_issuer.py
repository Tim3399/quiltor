"""A stand-in for Keycloak, over a real socket.

The backup endpoint verifies tokens by asking its issuer (RFC 7662
introspection), which means the test cannot simply patch a function the way
tests/python/test_server_auth.py patches `auth.discover`: the endpoint runs as
its own module loaded by path and makes genuine HTTP calls. So it gets a genuine
issuer to call, small enough to reason about.

It serves both halves of the provider a client meets: the authorization and
token endpoints a login goes through (src/quiltor/infrastructure/backup/login.py), and the
introspection endpoint the backup server checks the result with. One fake for
both is the point -- a token minted here really is a token the endpoint accepts,
so a test can drive a login and then upload with what it produced, instead of
asserting that two separate fakes agree with each other.

It counts the introspections and token grants it serves, which is what lets a
test tell "that answer was cached" apart from "it asked again", and "the client
refreshed" apart from "the client reused what it had".
"""

from __future__ import annotations

import base64
import hashlib
import http.server
import json
import secrets
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

import jwt
from cryptography.hazmat.primitives.asymmetric import rsa

from tests.python.request_timeout import REQUEST_TIMEOUT


def _b64(payload: dict) -> str:
    return (
        base64.urlsafe_b64encode(json.dumps(payload).encode("utf-8")).rstrip(b"=").decode("ascii")
    )


def _breaks_a_header(value: str) -> bool:
    """A CR or LF would end the header line and start one the request chose."""
    return "\r" in value or "\n" in value


class FakeIssuer:
    """Serves discovery, /authorize, /token and /introspect."""

    def __init__(self) -> None:
        self._signing_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self.kid = "test-rsa-key"
        self.token_kid = self.kid
        self.signing_key_override = None
        self.claim_overrides: dict = {}
        self.tokens: dict[str, dict] = {}
        self.introspections = 0
        self.token_grants = 0
        #: Codes handed out by /authorize, keyed by the code itself.
        self.codes: dict[str, dict] = {}
        #: Refresh tokens still good, mapped to the account they belong to.
        self.refresh_tokens: dict[str, dict] = {}
        #: How long an access token this issuer mints stays valid. A test that
        #: wants to exercise the refresh path sets this to 0.
        self.access_ttl = 300
        #: (document, status) to answer every token request with, instead of doing it
        self.token_answer: tuple[dict | list, int] | None = None
        #: Who the browser signs in as. There is no login form -- /authorize
        #: hands out a code straight away, because what is under test is the
        #: client's half of the exchange, not Keycloak's.
        self.account = {"sub": "tester", "email": "tester@example.test", "name": "Test Person"}
        #: Subjects whose session at the provider was ended, and sign-outs refused for want of
        #: a hint. Keycloak refuses a redirect URI without id_token_hint or client_id.
        self.ended: list[str] = []
        self.refused_sign_outs = 0
        #: Sign-outs without a hint but naming the client: the provider asks the person first.
        self.asked_sign_outs = 0
        self._httpd: http.server.HTTPServer | None = None
        self._thread: threading.Thread | None = None

    # ---------------------------------------------------------------- tokens

    def issue(self, token: str, *, sub: str, scopes: str = "quiltor.backup") -> str:
        """Register a token the issuer will call active. Returns it, for brevity."""
        self.tokens[token] = {
            "active": True,
            "sub": sub,
            "scope": scopes,
            "azp": "quiltor-desktop",
            "typ": "Bearer",
        }
        return token

    def revoke(self, token: str) -> None:
        self.tokens.pop(token, None)

    def sign_in_as(self, sub: str, email: str = "", name: str = "") -> None:
        """Who the next authorization will be granted for."""
        self.account = {"sub": sub, "email": email, "name": name}

    # ------------------------------------------------------------ the browser

    def authorize(self, authorize_url: str) -> tuple[str, str]:
        """Play the browser: open the authorization URL and read the code and
        state off the redirect it answers with, without following it -- the
        redirect points at a loopback port the test is not listening on."""

        class _NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *args, **kwargs):
                return None

        opener = urllib.request.build_opener(_NoRedirect)
        try:
            with opener.open(authorize_url, timeout=REQUEST_TIMEOUT) as response:
                location = response.headers["Location"]
        except urllib.error.HTTPError as exc:
            if exc.code >= 400:
                raise AssertionError(
                    f"authorize refused: {exc.code} {exc.read().decode()}"
                ) from exc
            location = exc.headers["Location"]
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(location).query)
        return (query.get("code") or [""])[0], (query.get("state") or [""])[0]

    # ----------------------------------------------------------------- serve

    @property
    def url(self) -> str:
        assert self._httpd is not None, "start() first"
        return f"http://127.0.0.1:{self._httpd.server_address[1]}"

    @staticmethod
    def _uint(value: int) -> str:
        raw = value.to_bytes((value.bit_length() + 7) // 8, "big")
        return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")

    def jwk(self) -> dict:
        numbers = self._signing_key.public_key().public_numbers()
        return {
            "kty": "RSA",
            "kid": self.kid,
            "use": "sig",
            "alg": "RS256",
            "n": self._uint(numbers.n),
            "e": self._uint(numbers.e),
        }

    def _grant(self, scope: str, *, nonce: str = "", audience: str = "quiltor-desktop") -> dict:
        """Mint an access/refresh/id-token triple for the current account."""
        access = secrets.token_urlsafe(16)
        refresh = secrets.token_urlsafe(16)
        self.issue(access, sub=self.account["sub"], scopes=scope)
        self.refresh_tokens[refresh] = {"scope": scope, "account": dict(self.account)}
        claims = {
            "iss": self.url,
            "aud": audience,
            "exp": int(time.time()) + 3600,
            "iat": int(time.time()),
            **self.account,
        }
        if nonce:
            claims["nonce"] = nonce
        claims.update(self.claim_overrides)
        return {
            "access_token": access,
            "refresh_token": refresh,
            "token_type": "Bearer",
            "expires_in": self.access_ttl,
            "scope": scope,
            "id_token": jwt.encode(
                claims,
                self.signing_key_override or self._signing_key,
                algorithm="RS256",
                headers={"kid": self.token_kid},
            ),
        }

    def start(self, port: int = 0) -> FakeIssuer:
        """Serve on 127.0.0.1 only -- on `port`, or on a free one when it is 0."""
        issuer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def _json(self, payload: dict | list, status: int = 200) -> None:
                body = json.dumps(payload).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self) -> None:
                parts = urllib.parse.urlsplit(self.path)
                if parts.path == "/.well-known/openid-configuration":
                    return self._json(
                        {
                            "issuer": issuer.url,
                            "authorization_endpoint": f"{issuer.url}/authorize",
                            "token_endpoint": f"{issuer.url}/token",
                            "jwks_uri": f"{issuer.url}/jwks",
                            "introspection_endpoint": f"{issuer.url}/introspect",
                            "end_session_endpoint": f"{issuer.url}/logout",
                        }
                    )
                if parts.path == "/logout":
                    return self._logout(urllib.parse.parse_qs(parts.query))
                if parts.path == "/test/sign-outs":
                    return self._json(
                        {
                            "ended": issuer.ended,
                            "refused": issuer.refused_sign_outs,
                            "asked": issuer.asked_sign_outs,
                        }
                    )
                if parts.path == "/jwks":
                    return self._json({"keys": [issuer.jwk()]})
                if parts.path == "/authorize":
                    return self._authorize(urllib.parse.parse_qs(parts.query))
                self.send_error(404)

            def _logout(self, query: dict) -> None:
                redirect = (query.get("post_logout_redirect_uri") or [""])[0]
                hint = (query.get("id_token_hint") or [""])[0]
                if _breaks_a_header(redirect):
                    return self._json({"error": "invalid_request", "detail": "CR or LF"}, 400)
                if not hint and query.get("client_id") == ["quiltor-desktop"]:
                    issuer.asked_sign_outs += 1
                    return self._json({"question": "Do you want to sign out?"})
                if not hint:
                    issuer.refused_sign_outs += 1
                    return self._json({"error": "id_token_hint is required"}, 400)
                claims = jwt.decode(
                    hint,
                    issuer._signing_key.public_key(),
                    algorithms=["RS256"],
                    options={"verify_aud": False, "verify_exp": False},
                )
                issuer.ended.append(claims["sub"])
                self.send_response(302)
                self.send_header("Location", redirect or f"{issuer.url}/")
                self.send_header("Content-Length", "0")
                self.end_headers()

            def _authorize(self, query: dict) -> None:
                def field(name: str) -> str:
                    return (query.get(name) or [""])[0]

                redirect_uri, state = field("redirect_uri"), field("state")
                if not redirect_uri or not field("client_id"):
                    return self._json({"error": "invalid_request"}, 400)
                if _breaks_a_header(redirect_uri):
                    return self._json({"error": "invalid_request", "detail": "CR or LF"}, 400)
                if field("code_challenge_method") != "S256" or not field("code_challenge"):
                    # A public client without PKCE is exactly the case this
                    # provider must not let through.
                    return self._json({"error": "invalid_request", "detail": "PKCE required"}, 400)
                code = secrets.token_urlsafe(12)
                issuer.codes[code] = {
                    "challenge": field("code_challenge"),
                    "redirect_uri": redirect_uri,
                    "scope": field("scope"),
                    "nonce": field("nonce"),
                }
                location = (
                    f"{redirect_uri}?{urllib.parse.urlencode({'code': code, 'state': state})}"
                )
                self.send_response(302)
                self.send_header("Location", location)
                self.send_header("Content-Length", "0")
                self.end_headers()

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                fields = urllib.parse.parse_qs(self.rfile.read(length).decode("ascii"))
                if self.path == "/introspect":
                    return self._introspect(fields)
                if self.path == "/token":
                    return self._token(fields)
                if self.path == "/test/end-sessions":
                    # Test-only, and only here: what Keycloak does when an administrator ends
                    # every session. No refresh token works any more, so the next refresh of a
                    # Quiltor session answers invalid_grant (T-58 P7b e2e). The fake binds to
                    # loopback, and nothing in the product knows this path.
                    issuer.refresh_tokens.clear()
                    issuer.tokens.clear()
                    self.send_response(204)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return None
                self.send_error(404)

            def _introspect(self, fields: dict) -> None:
                token = (fields.get("token") or [""])[0]
                issuer.introspections += 1
                # An unknown token gets the same answer a real provider gives for
                # an expired or revoked one: active is false, and nothing else.
                return self._json(issuer.tokens.get(token, {"active": False}))

            def _token(self, fields: dict) -> None:
                def field(name: str) -> str:
                    return (fields.get(name) or [""])[0]

                issuer.token_grants += 1
                if issuer.token_answer is not None:
                    return self._json(*issuer.token_answer)
                grant = field("grant_type")
                if grant == "authorization_code":
                    pending = issuer.codes.pop(field("code"), None)  # single use
                    if pending is None:
                        return self._json({"error": "invalid_grant"}, 400)
                    digest = hashlib.sha256(field("code_verifier").encode("ascii")).digest()
                    challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
                    if (
                        challenge != pending["challenge"]
                        or field("redirect_uri") != pending["redirect_uri"]
                    ):
                        return self._json({"error": "invalid_grant"}, 400)
                    return self._json(issuer._grant(pending["scope"], nonce=pending["nonce"]))
                if grant == "refresh_token":
                    old = issuer.refresh_tokens.pop(field("refresh_token"), None)
                    if old is None:
                        return self._json({"error": "invalid_grant"}, 400)
                    previous, issuer.account = issuer.account, old["account"]
                    try:
                        # Like a real provider, the refreshed ID token is for the asking client.
                        audience = field("client_id") or "quiltor-desktop"
                        return self._json(issuer._grant(old["scope"], audience=audience))
                    finally:
                        issuer.account = previous
                return self._json({"error": "unsupported_grant_type"}, 400)

            def log_message(self, format, *args) -> None:
                pass

        self._httpd = http.server.HTTPServer(("127.0.0.1", port), Handler)
        self._thread = threading.Thread(
            target=self._httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
        )
        self._thread.start()
        return self

    def stop(self) -> None:
        if self._httpd is not None:
            self._httpd.shutdown()
            self._httpd.server_close()
        if self._thread is not None:
            self._thread.join(timeout=5)
