"""The outside world of a metered hosted Quiltor, for assistant-usage-limits.spec.ts (T-584).

Two loopback servers in one process:

- the token issuer (tests/python/fake_issuer.FakeIssuer) a hosted sign-in goes through, with the
  premium role in every ID token, so the server engine is the account's to use;
- an OpenAI-compatible endpoint that answers GET /v1/models only, so the server engine counts as
  available. It never computes an answer: every request of the spec is refused by a limit first.
  POST /test/sign-in-as {"sub": ...} says who the issuer signs in next; that path exists here alone.

    PYTHONPATH=<repository root> python usage_stack.py <issuer port> <ai port>
"""

from __future__ import annotations

import http.server
import json
import sys
import threading

from tests.python.fake_issuer import FakeIssuer


def serve_ai(issuer: FakeIssuer, port: int) -> None:
    class Handler(http.server.BaseHTTPRequestHandler):
        def _json(self, payload: dict, status: int = 200) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:
            if self.path == "/v1/models":
                return self._json({"object": "list", "data": [{"id": "e2e-model"}]})
            return self._json({"error": "not here"}, 404)

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length") or 0)
            fields = json.loads(self.rfile.read(length) or b"{}")
            if self.path == "/test/sign-in-as" and isinstance(fields.get("sub"), str):
                issuer.sign_in_as(fields["sub"], f"{fields['sub']}@example.test", "E2E Autorin")
                return self._json({"ok": True})
            # A model call would mean a limit let a request through: answer it as a failure.
            return self._json({"error": "this endpoint computes nothing"}, 500)

        def log_message(self, format, *args) -> None:
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()


if __name__ == "__main__":
    issuer = FakeIssuer()
    issuer.claim_overrides = {"roles": ["premium"]}
    issuer.start(int(sys.argv[1]))
    serve_ai(issuer, int(sys.argv[2]))
    threading.Event().wait()
