"""A hosted account protects and agrees to the paid server AI (T-713, D-887, D-711).

The provider is a fake engine in this process: no key, no call leaves the machine.
"""

from __future__ import annotations

import json
import os
import re
import threading
import time
import unittest
from pathlib import Path
from typing import Any, ClassVar
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.bootstrap import build_web_application
from quiltor.delivery.http import routes
from quiltor.modules.assistant.consent import NOTICE_VERSION
from tests.python.narrowing import present
from tests.python.test_server_auth import _cookie_name_value, _LiveAuthServerTestCase

ROOT = Path(__file__).resolve().parents[2]
COOKIE = "__Host-quiltor_session"
PUBLIC = "https://quiltor.example.test"


class FakeProvider:
    """Stands where the outside provider's adapter stands and keeps what it was sent."""

    identity = "fake-provider"

    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []
        self.gate: threading.Event | None = None

    def reload(self) -> None:
        pass

    def status(self) -> dict[str, Any]:
        return {"available": True, "mode": "external", "reason": ""}

    def invoke(self, payload: dict[str, Any]) -> dict[str, Any]:
        self.calls.append(payload)
        if self.gate is not None:
            self.gate.wait(30)
        reply = {"message": "Mara lebt am Hafen.", "citations": [], "proposals": []}
        schema = payload.get("response_format", {}).get("json_schema", {}).get("name")
        return (
            {"step": {"action": "final", "final": reply}} if "read_tool" in str(schema) else reply
        )

    def count_tokens(self, text: str) -> int:
        return max(1, len(text) // 4)

    def close(self) -> None:
        pass


class _Hosted(_LiveAuthServerTestCase):
    """The hosted server with its real assistant services around the fake provider."""

    environment: ClassVar[dict[str, str]] = {"QUILTOR_AI_PROVIDER": "anthropic"}

    def setUp(self) -> None:
        self.provider = FakeProvider()

        def build(identity: Any, directories: Any) -> Any:
            return build_web_application(
                identity=identity, app_directories=directories, inference=self.provider
            )

        environment = patch.dict(os.environ, self.environment)
        environment.start()
        self.addCleanup(environment.stop)
        with patch("tests.python.test_server_auth.build_test_application", build):
            super().setUp()

    def call(
        self, method: str, path: str, session: str | None, body: Any = None, **headers: str
    ) -> tuple[int, Any, dict[str, str]]:
        status, answered, raw, _ = self._request(
            method,
            path,
            body=body,
            headers=headers,
            cookies=None if session is None else {COOKIE: session},
        )
        return status, json.loads(raw), answered

    def submit(
        self, session: str, world: str, key: str, **extra: Any
    ) -> tuple[int, Any, dict[str, str]]:
        body = {"worldId": world, "question": "Wer ist Mara?", "mode": "chat", **extra}
        return self.call("POST", "/api/assistant/jobs", session, body, **{"Idempotency-Key": key})

    def finished(self, session: str, world: str, job_id: str) -> dict[str, Any]:
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            status, answer, _ = self.call(
                "GET", f"/api/assistant/job?id={job_id}&world={world}", session
            )
            self.assertEqual(status, 200, answer)
            if answer["job"]["status"] in {"completed", "failed", "cancelled"}:
                return answer["job"]
            time.sleep(0.05)
        self.fail("the job did not end")

    def consent(self, session: str, **body: Any) -> tuple[int, Any]:
        status, answer, _ = self.call("POST", "/api/assistant/consent", session, body)
        return status, answer

    def state(self, session: str) -> Any:
        status, answer, _ = self.call("GET", "/api/assistant/consent", session)
        self.assertEqual(status, 200, answer)
        return answer


class ConsentTests(_Hosted):
    def setUp(self) -> None:
        super().setUp()
        self.session = self._login("alice")
        self.world = self._create_world(self.session)

    def refused(self, key: str) -> None:
        status, answer, _ = self.submit(self.session, self.world, key)
        self.assertEqual((status, answer["error"]["code"]), (403, "assistant.consent_required"))
        self.assertEqual(self.provider.calls, [])

    def answered(self, key: str) -> None:
        status, answer, _ = self.submit(self.session, self.world, key)
        self.assertEqual(status, 202, answer)
        job = self.finished(self.session, self.world, answer["job"]["id"])
        self.assertEqual(job["status"], "completed", job)

    def test_without_agreement_nothing_reaches_the_provider_and_withdrawal_ends_it(self):
        self.assertEqual(
            self.state(self.session),
            {"ok": True, "required": True, "version": NOTICE_VERSION, "agreed": False},
        )
        self.refused("before")

        status, answer = self.consent(self.session, agree=True, version=NOTICE_VERSION)
        self.assertEqual((status, answer["agreed"]), (200, True))
        self.assertRegex(answer["agreedAt"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")
        self.answered("agreed")

        self.provider.calls.clear()
        status, answer = self.consent(self.session, agree=False)
        self.assertEqual((status, answer["agreed"]), (200, False))
        self.refused("withdrawn")

    def test_a_raised_notice_version_asks_again(self):
        self.consent(self.session, agree=True, version=NOTICE_VERSION)
        consent = present(self.application.server_ai_consent)
        consent.notice_version = NOTICE_VERSION + 1

        self.assertFalse(self.state(self.session)["agreed"])
        self.refused("old notice")
        status, answer = self.consent(self.session, agree=True, version=NOTICE_VERSION)
        self.assertEqual((status, answer["error"]["code"]), (409, "assistant.consent_outdated"))
        self.refused("still old")
        self.consent(self.session, agree=True, version=NOTICE_VERSION + 1)
        self.answered("new notice")

    def test_the_agreement_is_the_accounts_own(self):
        self.consent(self.session, agree=True, version=NOTICE_VERSION)
        other = self._login("bob")
        self.assertFalse(self.state(other)["agreed"])

    def test_true_is_no_version(self):
        status, answer = self.consent(self.session, agree=True, version=True)
        self.assertEqual((status, answer["error"]["code"]), (409, "assistant.consent_outdated"))
        self.refused("true")

    def test_a_job_queued_before_the_withdrawal_sends_nothing(self):
        self.consent(self.session, agree=True, version=NOTICE_VERSION)
        gate = threading.Event()
        self.provider.gate = gate
        self.addCleanup(gate.set)
        _, first, _ = self.submit(self.session, self.world, "running")
        _, second, _ = self.submit(self.session, self.world, "queued")
        deadline = time.monotonic() + 30
        while not self.provider.calls and time.monotonic() < deadline:
            time.sleep(0.05)
        self.consent(self.session, agree=False)
        sent = len(self.provider.calls)
        gate.set()

        self.finished(self.session, self.world, first["job"]["id"])
        job = self.finished(self.session, self.world, second["job"]["id"])
        self.assertEqual((job["status"], job["errorType"]), ("failed", "consent_required"), job)
        self.assertEqual(len(self.provider.calls), sent)

    def test_the_client_agrees_to_the_notice_the_server_asks_for(self):
        source = ROOT / "packages/client/src/modules/assistant/useServerAiConsent.ts"
        found = re.search(r"SERVER_AI_NOTICE_VERSION = (\d+)", source.read_text(encoding="utf-8"))
        assert found is not None
        self.assertEqual(int(found[1]), NOTICE_VERSION)


class OwnModelTests(_Hosted):
    environment: ClassVar[dict[str, str]] = {"QUILTOR_AI_PROVIDER": ""}

    def test_a_model_of_the_operators_own_needs_no_agreement(self):
        session = self._login("alice")
        world = self._create_world(session)
        self.assertEqual(self.state(session), {"ok": True, "required": False})
        status, answer, _ = self.submit(session, world, "own")
        self.assertEqual(status, 202, answer)
        self.assertEqual(self.finished(session, world, answer["job"]["id"])["status"], "completed")


class ClientCannotChooseTests(_Hosted):
    def setUp(self) -> None:
        super().setUp()
        self.session = self._login("alice")
        self.world = self._create_world(self.session)
        self.consent(self.session, agree=True, version=NOTICE_VERSION)

    def test_provider_model_effort_and_key_in_the_body_change_nothing(self):
        status, answer, _ = self.submit(self.session, self.world, "plain")
        self.finished(self.session, self.world, answer["job"]["id"])
        plain = self.provider.calls[:]
        self.provider.calls.clear()

        names = ("provider", "model", "effort", "key", "apiKey", "engineModel")
        injected: dict[str, str] = dict.fromkeys(names, "injected-9f3a")
        status, answer, _ = self.call(
            "POST",
            "/api/assistant/jobs",
            self.session,
            {"worldId": self.world, "question": "Wer ist Mara?", "mode": "chat", **injected},
            **{"Idempotency-Key": "loaded"},
        )
        self.assertEqual(status, 202, answer)
        self.finished(self.session, self.world, answer["job"]["id"])
        self.assertNotIn("injected-9f3a", json.dumps(self.provider.calls))
        # The second question has the first in the world's log, not in its own request.
        self.assertEqual(
            [sorted(call) for call in self.provider.calls], [sorted(call) for call in plain]
        )

    def test_the_engine_takes_no_provider_model_effort_or_key(self):
        for field in ("provider", "model", "effort", "key"):
            with self.subTest(field=field):
                status, answer, _ = self.submit(
                    self.session, self.world, field, engine={"kind": "server", field: "x"}
                )
                self.assertEqual(
                    (status, answer["error"]["code"]), (400, "assistant.engine_invalid")
                )
        self.assertEqual(self.provider.calls, [])

    def test_no_route_reads_one_of_them_from_a_request(self):
        routes.load()
        read = re.compile(
            r"(?:payload|body|request)(?:\.get\(|\.param\(|\[)\s*"
            r"[\"'](?:provider|model|effort|key|apiKey|api_key)[\"']"
        )
        folder = Path(routes.__file__).parent
        found = [path.name for path in folder.glob("*.py") if read.search(path.read_text("utf-8"))]
        self.assertEqual(found, [])


class RateLimitTests(_Hosted):
    environment: ClassVar[dict[str, str]] = {
        "QUILTOR_AI_PROVIDER": "",
        "QUILTOR_TRUSTED_PROXIES": "127.0.0.1",
    }

    def setUp(self) -> None:
        super().setUp()
        self.now = 1000.0
        # Only the pace is under test here, not how many jobs an account may have open.
        self.application.assistant_max_open_jobs = 100
        self.limiter = present(self.application.job_limiter)
        self.limiter.clock = lambda: self.now
        self.alice = self._login("alice")
        self.bob = self._login("bob")
        self.worlds = {s: self._create_world(s) for s in (self.alice, self.bob)}
        self.number = 0

    def ask(self, session: str, address: str) -> tuple[int, Any, dict[str, str]]:
        self.number += 1
        body = {"worldId": self.worlds[session], "question": "Wer?", "mode": "chat"}
        return self.call(
            "POST",
            "/api/assistant/jobs",
            session,
            body,
            **{"Idempotency-Key": f"k{self.number}", "X-Forwarded-For": address},
        )

    def test_a_session_is_limited_and_told_when_to_come_again(self):
        self.limiter.per_session = 2
        self.assertEqual(self.ask(self.alice, "192.0.2.1")[0], 202)
        self.now += 10
        self.assertEqual(self.ask(self.alice, "192.0.2.2")[0], 202)
        status, answer, headers = self.ask(self.alice, "192.0.2.3")
        self.assertEqual((status, answer["error"]["code"]), (429, "assistant.rate_limited"))
        self.assertEqual(answer["error"]["params"], {"retryAfter": 50})
        self.assertEqual(headers["Retry-After"], "50")
        # Another session is not touched by it.
        self.assertEqual(self.ask(self.bob, "192.0.2.4")[0], 202)
        self.now += 49
        self.assertEqual(self.ask(self.alice, "192.0.2.5")[0], 429)
        self.now += 1
        self.assertEqual(self.ask(self.alice, "192.0.2.6")[0], 202)

    def test_an_address_is_limited_across_its_sessions(self):
        self.limiter.per_address = 2
        self.assertEqual(self.ask(self.alice, "192.0.2.7")[0], 202)
        self.assertEqual(self.ask(self.bob, "192.0.2.7")[0], 202)
        status, answer, headers = self.ask(self.bob, "192.0.2.7")
        self.assertEqual((status, answer["error"]["code"]), (429, "assistant.rate_limited"))
        self.assertEqual(headers["Retry-After"], "60")
        self.assertEqual(self.ask(self.bob, "192.0.2.8")[0], 202)


class CookieTests(_Hosted):
    def login_cookies(self) -> list[str]:
        claims: dict[str, Any] = {"sub": "carol", "iss": self.auth.issuer, "roles": ["premium"]}
        claims.update(aud=self.auth.client_id, exp=time.time() + 300)
        status, _, cookies = self._callback(claims, {"access_token": "at"})
        self.assertEqual(status, 302)
        return cookies

    def test_the_session_cookie_is_a_host_cookie_with_secure(self):
        [cookie] = [c for c in self.login_cookies() if c.startswith(f"{COOKIE}=")]
        parts = {part.strip().lower() for part in cookie.split(";")[1:]}
        self.assertLessEqual({"secure", "httponly", "path=/", "samesite=lax"}, parts)
        self.assertFalse([part for part in parts if part.startswith("domain")])

        _, session = _cookie_name_value(cookie)
        _, _, _, cleared = self._request("POST", "/logout", body={}, cookies={COOKIE: session})
        [gone] = [c for c in cleared if c.startswith(f"{COOKIE}=")]
        self.assertIn("Max-Age=0", gone)
        self.assertIn("Secure", gone)

    def test_a_session_under_the_old_name_is_not_taken(self):
        session = self._login("alice")
        status, _, _, _ = self._request("GET", "/api/whoami", cookies={"quiltor_session": session})
        self.assertEqual(status, 401)

    def test_a_sign_in_from_before_the_update_asks_once(self):
        # The old cookie names a session the restart of the update has ended.
        jar = {"quiltor_session": "from-before-the-update"}
        self.assertEqual(self._request("GET", "/api/whoami", cookies=jar)[0], 401)
        cookie = next(c for c in self.login_cookies() if c.startswith(f"{COOKIE}="))
        name, value = _cookie_name_value(cookie)
        jar[name] = value
        for path in ("/api/whoami", "/api/worlds", "/api/whoami"):
            self.assertEqual(self._request("GET", path, cookies=jar)[0], 200, path)


class OriginTests(_Hosted):
    def setUp(self) -> None:
        super().setUp()
        self.session = self._login("alice")
        # As deployed: behind a proxy, not on the loopback address.
        self.application.bound_to_loopback = False

    def write(self, origin: str | None) -> tuple[int, Any]:
        status, answer, _ = self.call(
            "POST",
            "/api/worlds/create",
            self.session,
            {"title": "Welt", "backupUrl": ""},
            **({} if origin is None else {"Origin": origin}),
        )
        return status, answer

    def test_a_write_without_or_with_a_foreign_origin_is_refused(self):
        for origin in (None, "", "null", "https://evil.example"):
            with self.subTest(origin=origin):
                status, answer = self.write(origin)
                self.assertEqual(
                    (status, answer["error"]["code"]), (403, "request.untrusted_origin")
                )

    def test_the_own_origin_writes_and_a_read_needs_none(self):
        self.assertEqual(self.write(PUBLIC)[0], 200)
        self.assertEqual(self.call("GET", "/api/whoami", self.session)[0], 200)


if __name__ == "__main__":
    unittest.main()
