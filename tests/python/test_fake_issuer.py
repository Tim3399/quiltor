"""The stand-in issuer puts no line break from a request into a header."""

from __future__ import annotations

import http.client
import json
import unittest
import urllib.parse

import _isolation  # noqa: F401

from tests.python.fake_issuer import FakeIssuer
from tests.python.request_timeout import REQUEST_TIMEOUT

INJECTED = "http://127.0.0.1:1/back%0d%0aX-Injected:%201"


class HeaderInjectionTests(unittest.TestCase):
    def setUp(self):
        self.issuer = FakeIssuer().start()
        self.addCleanup(self.issuer.stop)

    def get(self, path: str) -> tuple[int, str | None, bytes]:
        """One request, the redirect not followed."""
        port = urllib.parse.urlsplit(self.issuer.url).port
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=REQUEST_TIMEOUT)
        self.addCleanup(connection.close)
        connection.request("GET", path)
        response = connection.getresponse()
        return response.status, response.getheader("X-Injected"), response.read()

    def assert_refused(self, path: str) -> None:
        status, injected, body = self.get(path)
        self.assertEqual((status, injected), (400, None))
        self.assertEqual(json.loads(body)["detail"], "CR or LF")

    def test_authorize_refuses_a_redirect_uri_with_a_line_break(self):
        self.assert_refused(
            f"/authorize?client_id=quiltor-desktop&redirect_uri={INJECTED}"
            "&code_challenge=x&code_challenge_method=S256"
        )
        self.assertEqual(self.issuer.codes, {})

    def test_sign_out_refuses_a_redirect_uri_with_a_line_break(self):
        hint = self.issuer._grant("openid")["id_token"]
        self.assert_refused(f"/logout?id_token_hint={hint}&post_logout_redirect_uri={INJECTED}")
        self.assertEqual(self.issuer.ended, [])


if __name__ == "__main__":
    unittest.main()
