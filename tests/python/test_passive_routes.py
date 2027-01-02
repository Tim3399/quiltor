"""The polls of an open assistant drawer keep no login alive (T-584, F-584s3-3).

Routes registered `passive` answer with the session as it stands: no token refresh, no new
session. Every other request still refreshes a due token and ends a login the provider ended.
"""

from __future__ import annotations

import json
import time
from typing import cast
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.infrastructure.identity import runtime
from quiltor.infrastructure.identity.runtime import TokenEndpointRejected
from tests.python.narrowing import present
from tests.python.test_usage_routes import _UsageServer


class PassivePollTests(_UsageServer):
    def setUp(self) -> None:
        super().setUp()
        # The fixture's assistant is a mock; the status route sends what it answers.
        runtime = cast(MagicMock, self.application.assistant)
        runtime.status.return_value = {"available": True, "reason": ""}
        self.world_id = self.world()
        self.polls = ("/api/assistant/usage", f"/api/assistant/status?world={self.world_id}")

    def get(self, path: str, session: str | None = None):
        status, _, raw, cookies = self._request(
            "GET", path, cookies={"__Host-quiltor_session": session or self.session}
        )
        return status, json.loads(raw), cookies

    def expire_access_token(self) -> None:
        self.auth.store_session_tokens(
            self.session, {"access_token": "a", "refresh_token": "r", "expires_in": 1}
        )

    def test_the_polls_neither_refresh_the_tokens_nor_extend_the_session(self):
        self.expire_access_token()
        before = present(self.auth.get_session(self.session))
        with patch.object(
            self.auth, "refresh_tokens", return_value={"access_token": "b", "expires_in": 3600}
        ) as refresh:
            for path in self.polls:
                with self.subTest(path=path):
                    status, body, cookies = self.get(path)
                    self.assertEqual((status, body["ok"]), (200, True))
                    self.assertEqual(refresh.call_count, 0)
                    self.assertEqual(cookies, [])
                    after = present(self.auth.get_session(self.session))
                    self.assertEqual(after.expires_at, before.expires_at)
                    self.assertEqual(after.access_expires_at, before.access_expires_at)
            # The same session on any other request is refreshed: the token was due.
            self.get("/api/worlds")
            self.assertEqual(refresh.call_count, 1)

    def test_a_head_refreshes_nothing(self):
        self.expire_access_token()
        with patch.object(
            self.auth, "refresh_tokens", return_value={"access_token": "b", "expires_in": 3600}
        ) as refresh:
            self._request("HEAD", "/api/worlds", cookies={"__Host-quiltor_session": self.session})
            self.assertEqual(refresh.call_count, 0)

    def test_an_ended_login_meets_the_sign_in_on_the_next_real_request(self):
        self.expire_access_token()
        ended = TokenEndpointRejected("invalid_grant")
        with patch.object(self.auth, "refresh_tokens", side_effect=ended):
            # A poll cannot notice: it does not ask the provider.
            self.assertEqual(self.get(self.polls[1])[0], 200)
            self.assertEqual(self.get("/api/capabilities")[0], 401)
        for path in self.polls:
            with self.subTest(path=path):
                self.assertEqual(self.get(path)[0], 401)

    def stale_roles(self):
        """As after a pause longer than the bound: nobody has confirmed the roles lately."""
        return patch.object(runtime, "ROLE_FRESH_SECONDS", -1)

    def test_stale_roles_answer_unknown_until_another_request_confirms_them(self):
        self.auth.store_session_tokens(
            self.session, {"access_token": "a", "refresh_token": "r", "expires_in": 3600}
        )
        with self.stale_roles(), patch.object(self.auth, "refresh_tokens") as refresh:
            for path in self.polls:
                with self.subTest(path=path):
                    self.assertEqual(self.get(path)[:2], (200, {"ok": True, "state": "unknown"}))
            self.assertEqual(refresh.call_count, 0)

    def test_a_submit_with_stale_roles_is_refused_and_stores_no_job(self):
        """Only a confirmed role opens a route that spends, never an unknown one (D-722)."""
        self.expire_access_token()
        # The provider answers the refresh without an ID token, so it confirms no role.
        no_id_token = {"access_token": "b", "expires_in": 3600}
        with (
            self.stale_roles(),
            patch.object(self.auth, "refresh_tokens", return_value=no_id_token) as refresh,
        ):
            status, body = self.submit(self.world_id, "stale")
            self.assertEqual(refresh.call_count, 1)
            session = present(self.auth.get_session(self.session))
            self.assertTrue(session.roles_stale)
        self.assertEqual(
            (status, body.get("error", {}).get("code")), (403, "assistant.premium_required")
        )
        # The same request with the role confirmed lately: the refusal was about its age. The
        # job store opens with the first accepted job, so the count is taken after it.
        status, body = self.submit(self.world_id, "fresh")
        self.assertEqual(status, 202, body)
        self.assertEqual(self.stored_jobs(), 1)

    def test_an_account_without_the_role_is_still_told_so(self):
        free = self._login("user-free", roles=())
        self.assertEqual(self.get(self.polls[0], free)[1], {"ok": True, "metered": False})

    def test_roles_nobody_can_confirm_any_more_are_not_unknown(self):
        # Without a refresh token no later request brings them back.
        session = self.auth.create_session("alice", "", "")
        self.assertEqual(self.get(self.polls[0], session)[1], {"ok": True, "metered": False})

    def test_the_polls_refuse_an_unknown_and_an_expired_session(self):
        expired = self.auth.create_session("alice", "", "", ttl=0.01)
        time.sleep(0.05)
        for path in self.polls:
            for session in ("no-such-session", expired):
                with self.subTest(path=path, session=session):
                    self.assertEqual(self.get(path, session)[0], 401)
