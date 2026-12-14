"""Signing in to a backup endpoint, end to end over real sockets.

Two fakes, both genuine HTTP servers: the issuer (tests/python/fake_issuer.py,
shared with the protocol tests) and a backup endpoint small enough to be nothing
but its RFC 9728 metadata document. Nothing here patches urllib -- the point of
these tests is the wiring between three parties, and a mocked transport would
let a client that never actually sends a header pass.
"""

import http.server
import json
import os
import socket
import stat
import subprocess
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from unittest.mock import patch

import _isolation  # noqa: F401
from cryptography.hazmat.primitives.asymmetric import rsa

from quiltor.application.backups import BackupAuthorization, BackupGatewayError
from quiltor.infrastructure.backup import login as login_module
from quiltor.infrastructure.backup import remote
from quiltor.infrastructure.backup.login import BackupLoginRuntime
from quiltor.infrastructure.persistence.sqlite import config
from quiltor.infrastructure.platform import system
from quiltor.infrastructure.platform.adapters.credentials import (
    InMemoryCredentialVault,
    MacOsKeychainCredentialVault,
    RestrictedFileCredentialVault,
    WindowsDpapiCredentialVault,
)
from quiltor.infrastructure.platform.ports import CredentialVaultBroken, CredentialVaultError
from tests.python.fake_issuer import FakeIssuer
from tests.python.narrowing import present

REDIRECT = "http://127.0.0.1:53682/backup/callback"
SCOPE = "quiltor.backup"


class FakeBackupEndpoint:
    """Just enough backup endpoint to be discovered and talked to.

    Records the Authorization header of every request, because half of what is
    under test is which requests carry a token and which must not.
    """

    def __init__(self, issuer_url: str, *, serve_metadata: bool = True) -> None:
        self.issuer_url = issuer_url
        self.serve_metadata = serve_metadata
        self.seen: list[tuple[str, str]] = []
        self.redirect_to = ""
        self.metadata_resource = ""
        self.metadata_content_type = "application/json"
        self.metadata_padding = ""
        endpoint = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                endpoint.seen.append((self.path, self.headers.get("Authorization", "")))
                if self.path == remote.METADATA_PATH and not endpoint.serve_metadata:
                    return self.send_error(404)
                if self.path == remote.METADATA_PATH:
                    if endpoint.redirect_to:
                        self.send_response(302)
                        self.send_header("Location", endpoint.redirect_to)
                        self.send_header("Content-Length", "0")
                        self.end_headers()
                        return
                    payload = {
                        "resource": endpoint.metadata_resource or endpoint.url,
                        "authorization_servers": [endpoint.issuer_url],
                        "scopes_supported": [SCOPE],
                        "bearer_methods_supported": ["header"],
                        "padding": endpoint.metadata_padding,
                    }
                else:
                    payload = {"worlds": []}
                body = json.dumps(payload).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", endpoint.metadata_content_type)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, format, *args) -> None:
                pass

        self._httpd = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(
            target=self._httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
        )
        self._thread.start()

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self._httpd.server_address[1]}"

    def header_for(self, path: str) -> str:
        return next(header for seen_path, header in self.seen if seen_path == path)

    def stop(self) -> None:
        self._httpd.shutdown()
        self._httpd.server_close()
        self._thread.join(timeout=5)


OTHER = "https://other.example.test"


class BackupLoginTestCase(unittest.TestCase):
    def setUp(self):
        global backup_login
        self.temp = tempfile.TemporaryDirectory()
        self.data = Path(self.temp.name)
        self.original_data = config.DATA
        config.DATA = self.data
        self.vault_path = self.data / "credential-vault.json"
        self.vault = RestrictedFileCredentialVault(self.vault_path)
        backup_login = BackupLoginRuntime(
            vault=self.vault,
            data_directory=self.data,
            allow_insecure_loopback=True,
        )

        self.issuer = FakeIssuer().start()
        self.endpoint = FakeBackupEndpoint(self.issuer.url)
        self.base = self.endpoint.url

        backup_login.forget_cache()

    def tearDown(self):
        config.DATA = self.original_data
        backup_login.close()
        self.endpoint.stop()
        self.issuer.stop()
        self.temp.cleanup()

    def _login(self) -> dict:
        """The whole flow once: authorize URL, browser, callback."""
        authorize_url = backup_login.begin(self.base, REDIRECT)
        code, state = self.issuer.authorize(authorize_url)
        return backup_login.complete(code, state, REDIRECT)

    def _stored(self) -> dict:
        secret = present(self.vault.read(backup_login.VAULT_SERVICE, backup_login.VAULT_ACCOUNT))
        return json.loads(secret)


class DiscoveryTests(BackupLoginTestCase):
    def test_the_issuer_and_scope_come_from_the_endpoints_own_metadata(self):
        """Nobody configures an issuer twice: the endpoint names the login it
        accepts, and that answer is the only one the client uses."""
        self.assertEqual(backup_login.issuer_for(self.base), (self.issuer.url, SCOPE))

    def test_an_endpoint_that_publishes_nothing_cannot_be_logged_into(self):
        silent = FakeBackupEndpoint(self.issuer.url, serve_metadata=False)
        self.addCleanup(silent.stop)
        with self.assertRaises(RuntimeError) as caught:
            backup_login.issuer_for(silent.url)
        self.assertIn("issuer", str(caught.exception))

    def test_an_unreachable_endpoint_yields_empty_metadata_rather_than_an_error(self):
        """remote.resource_metadata leaves the reading of a failure to its caller,
        which is what lets status() report it instead of crashing a page."""
        self.assertEqual(remote.resource_metadata("http://127.0.0.1:1"), {})

    def test_metadata_is_origin_bound_bounded_json_and_never_follows_redirects(self):
        target = FakeBackupEndpoint(self.issuer.url)
        self.addCleanup(target.stop)

        self.endpoint.metadata_resource = target.url
        self.assertEqual(remote.resource_metadata(self.base), {})
        self.endpoint.metadata_resource = ""

        self.endpoint.metadata_content_type = "text/plain"
        self.assertEqual(remote.resource_metadata(self.base), {})
        self.endpoint.metadata_content_type = "application/json"

        self.endpoint.metadata_padding = "x" * (remote.MAX_METADATA_BYTES + 1)
        self.assertEqual(remote.resource_metadata(self.base), {})
        self.endpoint.metadata_padding = ""

        self.endpoint.redirect_to = f"{target.url}{remote.METADATA_PATH}"
        before = list(target.seen)
        self.assertEqual(remote.resource_metadata(self.base), {})
        self.assertEqual(target.seen, before)


class BackupLoginTokenSecurityTests(BackupLoginTestCase):
    def _callback(self) -> tuple[str, str]:
        authorize_url = backup_login.begin(self.base, REDIRECT)
        return self.issuer.authorize(authorize_url)

    def test_forged_signature_wrong_nonce_unknown_kid_and_reserved_sub_are_rejected(self):
        attacks = (
            lambda: setattr(
                self.issuer,
                "signing_key_override",
                rsa.generate_private_key(public_exponent=65537, key_size=2048),
            ),
            lambda: self.issuer.claim_overrides.update(nonce="wrong"),
            lambda: setattr(self.issuer, "token_kid", "unknown-key"),
            lambda: self.issuer.claim_overrides.update(sub="quiltor-internal:local-owner"),
        )
        for attack in attacks:
            self.issuer.signing_key_override = None
            self.issuer.token_kid = self.issuer.kid
            self.issuer.claim_overrides.clear()
            attack()
            code, state = self._callback()
            with self.subTest(attack=attack), self.assertRaises(ValueError):
                backup_login.complete(code, state, REDIRECT)
            self.assertIsNone(
                self.vault.read(backup_login.VAULT_SERVICE, backup_login.VAULT_ACCOUNT)
            )

    def test_pending_login_store_is_bounded_and_fails_closed(self):
        with patch("quiltor.infrastructure.backup.login.MAX_PENDING", 2):
            backup_login.begin(self.base, REDIRECT)
            backup_login.begin(self.base, REDIRECT)
            with self.assertRaises(RuntimeError):
                backup_login.begin(self.base, REDIRECT)
        self.assertEqual(backup_login.pending_count, 2)


class LoginFlowTests(BackupLoginTestCase):
    def test_a_full_pkce_login_produces_a_token_the_endpoint_would_accept(self):
        result = self._login()

        self.assertTrue(result["signedIn"])
        self.assertEqual(result["account"], "tester")
        self.assertEqual(result["issuer"], self.issuer.url)

        token = backup_login.access_token(self.base)
        self.assertTrue(token)
        # The same token the issuer would call active, with the scope the backup
        # endpoint demands -- that is the whole handshake, verified from both ends.
        self.assertTrue(self.issuer.tokens[token]["active"])
        self.assertIn(SCOPE, self.issuer.tokens[token]["scope"])

    def test_the_authorization_request_pins_the_code_to_this_process(self):
        url = backup_login.begin(self.base, REDIRECT)
        self.assertIn("code_challenge_method=S256", url)
        self.assertIn("response_type=code", url)
        self.assertIn("offline_access", url, "without it there is no refresh token to renew with")
        self.assertNotIn(
            next(iter(backup_login._pending.values()))["verifier"],
            url,
            "the PKCE verifier must never leave this process",
        )

    def test_a_state_nobody_issued_is_refused(self):
        url = backup_login.begin(self.base, REDIRECT)
        code, _ = self.issuer.authorize(url)
        with self.assertRaises(ValueError):
            backup_login.complete(code, "state-from-somewhere-else", REDIRECT)
        self.assertFalse(backup_login.status(self.base)["signedIn"])

    def test_an_expired_state_is_refused(self):
        url = backup_login.begin(self.base, REDIRECT)
        code, state = self.issuer.authorize(url)
        for entry in backup_login._pending.values():
            entry["created_at"] = time.time() - backup_login.PENDING_TTL - 1
        with self.assertRaises(ValueError):
            backup_login.complete(code, state, REDIRECT)

    def test_a_state_works_exactly_once(self):
        """A replayed callback finds nothing the second time -- single-use by
        construction (pop), the same way auth.consume_pending_login is."""
        url = backup_login.begin(self.base, REDIRECT)
        code, state = self.issuer.authorize(url)
        backup_login.complete(code, state, REDIRECT)
        with self.assertRaises(ValueError):
            backup_login.complete(code, state, REDIRECT)

    def test_a_callback_on_a_different_redirect_is_refused(self):
        url = backup_login.begin(self.base, REDIRECT)
        code, state = self.issuer.authorize(url)
        with self.assertRaises(ValueError):
            backup_login.complete(code, state, "http://127.0.0.1:1/elsewhere")

    def test_status_separates_not_signed_in_from_no_issuer_to_sign_in_at(self):
        before = backup_login.status(self.base)
        self.assertFalse(before["signedIn"])
        self.assertTrue(before["issuerReachable"])

        self.issuer.stop()
        # Both caches, for the same reason: status() reuses its answer about the
        # endpoint for PROBE_TTL seconds, and this test moves the world faster
        # than a person ever could.
        backup_login.forget_cache()
        unreachable = backup_login.status(self.base)
        # False, not None: a refused connection is an answer, and the dialog may
        # act on it. None is reserved for "the lookup has not come back".
        self.assertIs(unreachable["issuerReachable"], False)


class StatusCacheTests(BackupLoginTestCase):
    """status() is what the backup dialog calls on every open, and behind it are
    two network requests. Caching them is not about speed but about an endpoint
    that has gone away not making the dialog unusable."""

    def test_a_second_look_costs_no_further_requests(self):
        backup_login.status(self.base)
        asked = len([1 for path, _ in self.endpoint.seen if path == remote.METADATA_PATH])
        backup_login.status(self.base)
        backup_login.status(self.base)
        self.assertEqual(
            len([1 for path, _ in self.endpoint.seen if path == remote.METADATA_PATH]),
            asked,
            "the endpoint was asked again within PROBE_TTL",
        )

    def test_signing_out_shows_at_once_although_the_endpoint_answer_is_cached(self):
        """Only the part that costs network calls is cached. The signed-in half
        comes off the disk every time, or the dialog would keep showing an
        account that was just put down."""
        self._login()
        self.assertTrue(backup_login.status(self.base)["signedIn"])
        backup_login.sign_out(self.base)
        self.assertFalse(backup_login.status(self.base)["signedIn"])

    def test_an_endpoint_that_never_answers_does_not_hang_the_dialog(self):
        """A socket that accepts and then says nothing -- the worst case, and the
        one a timeout alone would answer only after 15 seconds per request."""
        dead = socket.socket()
        dead.bind(("127.0.0.1", 0))
        dead.listen(1)
        self.addCleanup(dead.close)
        base = f"http://127.0.0.1:{dead.getsockname()[1]}"

        started = time.monotonic()
        first = backup_login.status(base)
        waited = time.monotonic() - started
        # None, not False, and the distinction is the whole point: nothing has
        # refused here, the question is simply still open. Answering False would
        # tell the dialog to hide the sign-in button over a verdict nobody
        # reached -- and this socket may yet turn out to be a slow live issuer.
        self.assertIsNone(first["issuerReachable"])
        self.assertLess(
            waited,
            backup_login.PROBE_PATIENCE + 2,
            "the first open waits for the probe, but only for PROBE_PATIENCE",
        )

        # And every open after it answers straight away: the probe from before is
        # still out there, and nobody waits on it twice.
        started = time.monotonic()
        self.assertIsNone(backup_login.status(base)["issuerReachable"])
        self.assertLess(time.monotonic() - started, 0.5)


class RefreshTests(BackupLoginTestCase):
    def test_an_expired_access_token_is_renewed_with_the_refresh_token(self):
        self.issuer.access_ttl = 0  # expired the moment it is issued
        self._login()
        first = self._stored()
        stored = first["endpoints"][self.base]["access_token"]

        grants = self.issuer.token_grants
        renewed = backup_login.access_token(self.base)

        self.assertTrue(renewed)
        self.assertNotEqual(renewed, stored, "the expired token was handed out again")
        self.assertGreater(self.issuer.token_grants, grants)
        self.assertTrue(self.issuer.tokens[renewed]["active"])
        after = self._stored()
        self.assertEqual(
            after["endpoints"][self.base]["access_token"],
            renewed,
            "the renewed token has to be kept, or every request repeats the refresh",
        )

    def test_a_valid_token_is_reused_rather_than_refreshed(self):
        self._login()
        grants = self.issuer.token_grants
        backup_login.access_token(self.base)
        backup_login.access_token(self.base)
        self.assertEqual(self.issuer.token_grants, grants)

    def test_a_refresh_token_the_issuer_rejects_signs_this_endpoint_out(self):
        """Dead is dead: keeping the record would mean every later upload repeats
        a call that cannot start working again."""
        self.issuer.access_ttl = 0
        self._login()
        self.issuer.refresh_tokens.clear()

        self.assertEqual(backup_login.access_token(self.base), "")
        self.assertFalse(backup_login.status(self.base)["signedIn"])

    def _expired_login(self) -> bytes:
        self.issuer.access_ttl = 0
        self._login()
        self.issuer.access_ttl = 300
        return self.vault_path.read_bytes()

    def _assert_outage_then_renewed(self, before: bytes) -> None:
        """The login is kept, nothing expired is handed out, and it works again afterwards."""
        with self.assertRaises(BackupGatewayError) as caught:
            backup_login.access_token(self.base)
        self.assertTrue(caught.exception.retryable)
        self.assertEqual(self.vault_path.read_bytes(), before)
        self.assertTrue(backup_login.status(self.base)["signedIn"])

        self.issuer.token_answer = None
        # Within the pause nobody asks the issuer again, unless a person starts it.
        grants = self.issuer.token_grants
        with self.assertRaises(BackupGatewayError):
            backup_login.access_token(self.base)
        self.assertEqual(self.issuer.token_grants, grants)
        later = time.time() + login_module.RENEWAL_PAUSE
        with patch.object(backup_login, "_clock", lambda: later):
            self.assertTrue(self.issuer.tokens[backup_login.access_token(self.base)]["active"])

    def test_a_person_does_not_wait_for_the_pause(self):
        self._expired_login()
        self.issuer.token_answer = ({}, 503)
        for _ in range(2):
            grants = self.issuer.token_grants
            with self.assertRaises(BackupGatewayError):
                backup_login.access_token(self.base, retry_now=True)
            self.assertEqual(self.issuer.token_grants, grants + 1)
        self.issuer.token_answer = None
        self.assertTrue(backup_login.access_token(self.base, retry_now=True))

    def test_an_outage_or_a_broken_answer_does_not_sign_out(self):
        """T-523: any failed renewal deleted the login, being offline included."""
        for name, answer in {
            "server error": ({"error": "temporarily_unavailable"}, 503),
            "client refused": ({"error": "invalid_client"}, 401),
            "refused without a reason": ({}, 400),
            "not allowed": ({"error": "invalid_grant"}, 403),
            "no token": ({}, 200),
            "not an object": ([], 200),
            "invalid lifetime": ({"access_token": "t", "expires_in": "soon"}, 200),
        }.items():
            with self.subTest(name):
                before = self._expired_login()
                self.issuer.token_answer = answer
                self._assert_outage_then_renewed(before)

    def test_an_unreachable_issuer_does_not_sign_out(self):
        for failure in (
            urllib.error.URLError("refused"),
            TimeoutError("timed out"),
            ConnectionResetError("reset"),
        ):
            with self.subTest(type(failure).__name__):
                before = self._expired_login()
                with patch.object(urllib.request.OpenerDirector, "open", side_effect=failure):
                    with self.assertRaises(BackupGatewayError):
                        backup_login.access_token(self.base)
                self.assertEqual(self.vault_path.read_bytes(), before)

    def test_a_login_made_during_a_renewal_survives_its_failure(self):
        for name, answer in {
            "refused": ({"error": "invalid_grant"}, 400),
            "outage": ({}, 503),
        }.items():
            with self.subTest(name):
                self._expired_login()
                original = backup_login._refresh

                workers: list[threading.Thread] = []
                exchanged = threading.Event()
                across = backup_login._across_processes

                def noting(*args, across=across, workers=workers, exchanged=exchanged, **kwargs):
                    if threading.current_thread() in workers:
                        exchanged.set()
                    return across(*args, **kwargs)

                def signed_in_again(
                    record, answer=answer, original=original, workers=workers, exchanged=exchanged
                ):
                    # The login exchanges its code, then waits for the renewal: both hold the
                    # logins' lock (T-529).
                    worker = threading.Thread(target=self._login)
                    workers.append(worker)
                    worker.start()
                    self.assertTrue(exchanged.wait(10))
                    self.issuer.token_answer = answer
                    return original(record)

                with (
                    patch.object(backup_login, "_refresh", side_effect=signed_in_again),
                    patch.object(backup_login, "_across_processes", side_effect=noting),
                ):
                    if name == "refused":
                        # Refused while the vault still holds the refused login: signed out.
                        self.assertEqual(backup_login.access_token(self.base), "")
                    else:
                        with self.assertRaises(BackupGatewayError):
                            backup_login.access_token(self.base)
                for worker in workers:
                    worker.join(timeout=60)
                self.issuer.token_answer = None
                token = self._stored()["endpoints"][self.base]["access_token"]
                self.assertTrue(self.issuer.tokens[token]["active"])

    def test_concurrent_access_refreshes_exactly_once(self):
        self.issuer.access_ttl = 0
        self._login()
        self.issuer.access_ttl = 300
        grants = self.issuer.token_grants
        results: list[str] = []
        threads = [
            threading.Thread(target=lambda: results.append(backup_login.access_token(self.base)))
            for _ in range(8)
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=10)
        self.assertEqual(len(set(results)), 1)
        self.assertTrue(results[0])
        self.assertEqual(self.issuer.token_grants, grants + 1)

    def test_sign_out_during_refresh_cannot_resurrect_the_record(self):
        """The sign-out waits for the renewal's lock, then removes what it stored (T-529)."""
        self.issuer.access_ttl = 0
        self._login()
        self.issuer.access_ttl = 300
        started = threading.Event()
        resume = threading.Event()
        original_refresh = backup_login._refresh
        failures: list[BaseException] = []

        def delayed(record):
            started.set()
            if not resume.wait(10):
                raise AssertionError("the renewal was never let go on")
            return original_refresh(record)

        def recorded(call, *args):
            def run():
                try:
                    call(*args)
                except BaseException as error:  # a failure here fails the test below
                    failures.append(error)

            return threading.Thread(target=run)

        with patch.object(backup_login, "_refresh", side_effect=delayed):
            renewal = recorded(backup_login.access_token, self.base)
            renewal.start()
            self.assertTrue(started.wait(10))
            sign_out = recorded(backup_login.sign_out, self.base)
            sign_out.start()
            sign_out.join(timeout=0.5)
            self.assertTrue(sign_out.is_alive(), "the sign-out waits for the renewal's lock")
            resume.set()
            renewal.join(timeout=30)
            sign_out.join(timeout=30)
        self.assertFalse(renewal.is_alive() or sign_out.is_alive())
        self.assertEqual(failures, [])
        self.assertFalse(backup_login.status(self.base)["signedIn"])
        self.assertIsNone(self.vault.read(backup_login.VAULT_SERVICE, backup_login.VAULT_ACCOUNT))


class StorageTests(BackupLoginTestCase):
    @unittest.skipIf(
        os.name == "nt",
        "Windows protects the user profile with ACLs; st_mode does not expose owner-only access",
    )
    def test_the_credential_file_is_readable_only_by_its_owner(self):
        self._login()
        mode = stat.S_IMODE(os.stat(self.vault_path).st_mode)
        self.assertEqual(mode, 0o600, f"credential file is {oct(mode)}")

    def test_a_restart_stays_signed_in(self):
        global backup_login
        self._login()
        expected = backup_login.access_token(self.base)
        grants = self.issuer.token_grants

        # A genuinely fresh module against the same data directory: nothing in
        # memory survives, so what answers below came off the disk.
        self.vault = RestrictedFileCredentialVault(self.vault_path)
        backup_login = BackupLoginRuntime(
            vault=self.vault,
            data_directory=self.data,
            allow_insecure_loopback=True,
        )

        self.assertTrue(backup_login.status(self.base)["signedIn"])
        self.assertEqual(backup_login.access_token(self.base), expected)
        self.assertEqual(
            self.issuer.token_grants, grants, "a restart must not need another trip to the issuer"
        )

    def test_the_legacy_plaintext_store_is_migrated_then_removed(self):
        self._login()
        expected = backup_login.access_token(self.base)
        legacy = self._stored()
        self.vault.delete(backup_login.VAULT_SERVICE, backup_login.VAULT_ACCOUNT)
        backup_login.path().write_text(json.dumps(legacy), encoding="utf-8")
        backup_login.forget_cache()

        self.assertEqual(backup_login.access_token(self.base), expected)
        self.assertFalse(backup_login.path().exists())
        self.assertEqual(
            json.loads(
                self.vault.read(backup_login.VAULT_SERVICE, backup_login.VAULT_ACCOUNT) or "{}"
            ),
            legacy,
        )

    def test_sign_out_removes_the_file(self):
        self._login()
        self.assertTrue(self.vault_path.exists())
        self.assertFalse(backup_login.path().exists(), "legacy plaintext must not be recreated")

        backup_login.sign_out(self.base)

        self.assertFalse(self.vault_path.exists())
        self.assertEqual(backup_login.access_token(self.base), "")
        self.assertFalse(backup_login.status(self.base)["signedIn"])

    def _restarted(self) -> None:
        """Only what is stored is left, as after a restart."""
        backup_login.forget_cache()

    @staticmethod
    def _held(held: Path):
        """Only this one file cannot be read, so no other read error can hide a missing one."""
        real = Path.open

        def opened(path, *args, **kwargs):
            if path == held:
                raise PermissionError(13, "held")
            return real(path, *args, **kwargs)

        return patch.object(Path, "open", opened)

    def _endpoints(self) -> set[str]:
        return set(self._stored()["endpoints"])

    @staticmethod
    def _record(token: str = "token") -> dict:
        return {
            "access_token": token,
            "refresh_token": "",
            "expires_at": time.time() + 3600,
            "issuer": "",
        }

    def test_a_login_during_a_read_error_keeps_the_logins_of_other_endpoints(self):
        """T-523: an unreadable store was taken for an empty one and then written over."""
        self._login()
        before = self.vault_path.read_bytes()
        self._restarted()

        with self._held(self.vault_path):
            for attempt in (
                lambda: backup_login.access_token(self.base),
                lambda: backup_login.status(self.base),
                lambda: backup_login._store(OTHER, self._record()),
                lambda: backup_login.sign_out(self.base),
            ):
                with self.assertRaises(PermissionError):
                    attempt()
        self.assertEqual(self.vault_path.read_bytes(), before)

        # The error is not remembered, and the next login joins the first one.
        self.assertTrue(backup_login.access_token(self.base))
        backup_login._store(OTHER, self._record())
        self.assertEqual(self._endpoints(), {self.base, OTHER})

    def _as_legacy_file(self) -> bytes:
        self._login()
        legacy = json.dumps(self._stored()).encode()
        self.vault.delete(backup_login.VAULT_SERVICE, backup_login.VAULT_ACCOUNT)
        backup_login.path().write_bytes(legacy)
        self._restarted()
        return legacy

    def test_an_unreadable_legacy_file_is_neither_ignored_nor_deleted(self):
        legacy = self._as_legacy_file()
        with self._held(backup_login.path()):
            with self.assertRaises(PermissionError):
                backup_login._store(OTHER, self._record())
        self.assertEqual(backup_login.path().read_bytes(), legacy)

        backup_login._store(OTHER, self._record())
        self.assertEqual(self._endpoints(), {self.base, OTHER})
        self.assertFalse(backup_login.path().exists())

    def test_the_legacy_file_stays_until_the_vault_holds_all_of_it(self):
        legacy = self._as_legacy_file()
        with patch.object(self.vault, "write"):  # accepts everything, keeps nothing
            with self.assertRaises(CredentialVaultError):
                backup_login.access_token(self.base)
        self.assertEqual(backup_login.path().read_bytes(), legacy)
        self.assertTrue(backup_login.access_token(self.base))
        self.assertFalse(backup_login.path().exists())

    def test_a_legacy_file_beside_a_filled_vault_is_taken_over_too(self):
        self._as_legacy_file()
        self.vault.write(
            backup_login.VAULT_SERVICE,
            backup_login.VAULT_ACCOUNT,
            json.dumps({"version": 1, "endpoints": {OTHER: self._record()}}),
        )
        self.assertTrue(backup_login.access_token(self.base))
        self.assertEqual(self._endpoints(), {self.base, OTHER})
        self.assertFalse(backup_login.path().exists())

    def test_broken_content_does_not_lock_anybody_out(self):
        self.vault_path.write_text("not json", encoding="utf-8")
        backup_login.path().write_text("not json", encoding="utf-8")
        self.assertTrue(self._login()["signedIn"])
        self.assertEqual(self._endpoints(), {self.base})

        # The same for a vault that is fine and an entry in it that is not.
        self.vault.write(backup_login.VAULT_SERVICE, backup_login.VAULT_ACCOUNT, "not json")
        self._restarted()
        self.assertFalse(backup_login.status(self.base)["signedIn"])
        self.assertTrue(self._login()["signedIn"])

    def test_a_broken_dpapi_vault_reads_as_signed_out_and_takes_a_new_login(self):
        """D-639. A temporary file and no real DPAPI."""
        vault = WindowsDpapiCredentialVault(self.data / "dpapi")
        vault.path.write_bytes(b"broken")
        self.enterContext(patch.object(vault, "_protect", side_effect=lambda payload: payload))
        self.enterContext(patch.object(vault, "_unprotect", side_effect=lambda payload: payload))
        self.enterContext(patch.object(backup_login, "_vault", vault))

        self.assertFalse(backup_login.status(self.base)["signedIn"])
        self.assertEqual(backup_login.access_token(self.base), "")
        with self.assertRaises(CredentialVaultBroken):
            backup_login.sign_out(self.base)
        self.assertEqual([path.name for path in self.data.iterdir()], ["dpapi"])

        self.assertTrue(self._login()["signedIn"])
        self.assertFalse(backup_login.status(OTHER)["signedIn"])
        self._restarted()
        self.assertTrue(backup_login.access_token(self.base))
        [aside] = self.data.glob("dpapi.broken-*")
        self.assertEqual(aside.read_bytes(), b"broken")

    def _broken_beside_legacy(self, *endpoints: str, expired: bool = False) -> dict[str, bytes]:
        """A broken vault file, and the old plaintext file with a login for each endpoint."""
        self.vault_path.write_bytes(b"broken")
        record = {**self._record(), "refresh_token": "r", "expires_at": 0 if expired else 1e12}
        backup_login.path().write_text(
            json.dumps({"version": 1, "endpoints": dict.fromkeys(endpoints, record)}),
            encoding="utf-8",
        )
        self._restarted()
        return self._data_files()

    def _data_files(self) -> dict[str, bytes]:
        return {path.name: path.read_bytes() for path in self.data.iterdir()}

    def test_signing_out_beside_a_broken_vault_fails_and_changes_nothing(self):
        """D-647: the file may hold this login, and may be readable again later."""
        before = self._broken_beside_legacy(self.base, OTHER)
        for endpoint in (self.base, OTHER, "https://third.example.test"):
            with self.subTest(endpoint), self.assertRaises(CredentialVaultBroken):
                backup_login.sign_out(endpoint)
        self.assertEqual(self._data_files(), before)
        self.assertEqual(backup_login.access_token(self.base), "token")

        # A new login puts the broken file aside, and then signing out works.
        self.assertTrue(self._login()["signedIn"])
        backup_login.sign_out(self.base)
        self._restarted()
        self.assertFalse(backup_login.status(self.base)["signedIn"])
        self.assertEqual(backup_login.access_token(OTHER), "token")

    def test_signing_out_of_a_vault_that_broke_meanwhile_changes_nothing(self):
        self._login()
        self.vault_path.write_bytes(b"broken")
        with self.assertRaises(CredentialVaultBroken):
            backup_login.sign_out(self.base)
        self.assertEqual(self._data_files(), {self.vault_path.name: b"broken"})
        self.assertTrue(backup_login.access_token(self.base))

    def test_a_refused_login_beside_a_broken_vault_reads_as_signed_out(self):
        before = self._broken_beside_legacy(self.base, expired=True)
        with patch.object(backup_login, "_refresh", return_value=None):
            self.assertEqual(backup_login.access_token(self.base), "")
        self.assertEqual(self._data_files(), before)

    def test_a_failed_sign_out_keeps_every_login(self):
        self._login()
        backup_login._store(OTHER, self._record())
        before = self._data_files()
        with patch.object(Path, "replace", side_effect=PermissionError(13, "held")):
            with self.assertRaises(PermissionError):
                backup_login.sign_out(self.base)
        self.assertEqual(self._data_files(), before)
        self.assertTrue(backup_login.access_token(self.base))

    def test_a_renewal_beside_a_broken_vault_is_stored(self):
        """It also ends the case in which signing out keeps failing (D-647)."""
        self._broken_beside_legacy(self.base, OTHER, expired=True)
        with self.assertRaises(CredentialVaultBroken):
            backup_login.sign_out(self.base)
        renewed = self._record("renewed")
        with patch.object(backup_login, "_refresh", return_value=renewed):
            self.assertEqual(backup_login.access_token(self.base), "renewed")
        self.assertEqual(self._endpoints(), {self.base, OTHER})
        [aside] = self.data.glob(f"{self.vault_path.name}.broken-*")
        self.assertEqual(aside.read_bytes(), b"broken")

        backup_login.sign_out(self.base)
        self._restarted()
        self.assertFalse(backup_login.status(self.base)["signedIn"])
        self.assertEqual(self._endpoints(), {OTHER})

    def test_a_vault_refused_for_a_while_is_not_replaced_by_what_was_known_meanwhile(self):
        """F-523-1: the part from the old file was remembered as the whole store."""
        third = "https://third.example.test"
        self.vault.write(
            backup_login.VAULT_SERVICE,
            backup_login.VAULT_ACCOUNT,
            json.dumps({"version": 1, "endpoints": {OTHER: self._record()}}),
        )
        whole = self.vault_path.read_bytes()
        self._broken_beside_legacy(self.base, expired=True)
        renewed = self._record("renewed")
        with (
            patch.object(backup_login, "_refresh", return_value=renewed),
            patch.object(self.vault, "write", side_effect=PermissionError(13, "held")),
            self.assertRaises(PermissionError),
        ):
            backup_login.access_token(self.base)
        # The renewed one is kept in memory, and the vault can be read again.
        self.assertEqual(backup_login.access_token(self.base), "renewed")
        self.vault_path.write_bytes(whole)
        backup_login._store(third, self._record())
        self.assertEqual(self._endpoints(), {self.base, OTHER, third})
        self.assertEqual(self._stored()["endpoints"][self.base]["access_token"], "renewed")

    def _named(self, name: str) -> str:
        record = {**self._record(), "name": name}
        return json.dumps({"version": 1, "endpoints": {self.base: record}}, ensure_ascii=False)

    def test_a_name_with_an_umlaut_survives_a_keychain_that_answers_in_hex(self):
        """F-523-2. A stand-in: what it does is reported of the macOS keychain."""

        class HexKeychain(InMemoryCredentialVault):
            def read(self, service, account):
                secret = super().read(service, account)
                return secret if secret is None or secret.isascii() else secret.encode().hex()

        vault = HexKeychain()
        self.enterContext(patch.object(backup_login, "_vault", vault))
        key = (backup_login.VAULT_SERVICE, backup_login.VAULT_ACCOUNT)

        # Stored by an older version.
        vault.write(*key, self._named("Jürgen"))
        self.assertNotIn("{", present(vault.read(*key)))
        self._restarted()
        self.assertEqual(backup_login.status(self.base)["name"], "Jürgen")

        # Stored by this one.
        backup_login._store(OTHER, {**self._record(), "name": "Jörg"})
        self.assertTrue(present(vault.read(*key)).startswith("{"))
        self._restarted()
        self.assertEqual(backup_login.status(self.base)["name"], "Jürgen")
        self.assertEqual(backup_login.status(OTHER)["name"], "Jörg")

    def test_hex_that_is_none_of_our_logins_reads_as_before(self):
        for secret in ("abc", "ff00", b"hello".hex(), b"[1]".hex(), b'{"other": 1}'.hex()):
            with self.subTest(secret):
                self.vault.write(backup_login.VAULT_SERVICE, backup_login.VAULT_ACCOUNT, secret)
                self._restarted()
                self.assertFalse(backup_login.status(self.base)["signedIn"])
                self.assertEqual(
                    self.vault.read(backup_login.VAULT_SERVICE, backup_login.VAULT_ACCOUNT), secret
                )

    @unittest.skipUnless(
        system.os_name() == "macos" and os.environ.get("GITHUB_ACTIONS") == "true",
        "creates a keychain, so only on the macOS runner",
    )
    def test_a_name_with_an_umlaut_survives_the_real_keychain(self):
        """In a keychain of its own; nothing here names or opens the login keychain."""
        keychain = self.data / "quiltor-test.keychain-db"

        def security(*arguments: str) -> None:
            subprocess.run(["security", *arguments], check=True, capture_output=True, timeout=60)

        security("create-keychain", "-p", "test", str(keychain))
        # Not addCleanup: that runs after tearDown, which has removed the folder by then.
        try:
            security("unlock-keychain", "-p", "test", str(keychain))
            vault = MacOsKeychainCredentialVault(keychain)
            self.enterContext(patch.object(backup_login, "_vault", vault))
            key = (backup_login.VAULT_SERVICE, backup_login.VAULT_ACCOUNT)

            vault.write(*key, self._named("Jürgen"))
            self._restarted()
            self.assertEqual(backup_login.status(self.base)["name"], "Jürgen")
            backup_login._store(OTHER, self._record())
            self._restarted()
            self.assertEqual(backup_login.status(self.base)["name"], "Jürgen")
            self.assertTrue(backup_login.status(OTHER)["signedIn"])
        finally:
            security("delete-keychain", str(keychain))

    def test_a_vault_that_can_be_decrypted_again_has_its_logins_back(self):
        self._login()
        self._restarted()
        with patch.object(self.vault, "read", side_effect=CredentialVaultBroken("refused")):
            self.assertFalse(backup_login.status(self.base)["signedIn"])
        self.assertTrue(backup_login.status(self.base)["signedIn"])

    def test_a_login_that_could_not_be_stored_is_not_believed(self):
        self._login()
        with patch.object(self.vault, "write", side_effect=PermissionError(13, "held")):
            with self.assertRaises(PermissionError):
                backup_login._store(OTHER, self._record())
        self.assertEqual(backup_login.access_token(OTHER), "")
        self.assertTrue(backup_login.access_token(self.base))

    def test_a_sign_out_that_could_not_be_stored_is_not_believed(self):
        self._login()
        with patch.object(self.vault, "delete", side_effect=PermissionError(13, "held")):
            with self.assertRaises(PermissionError):
                backup_login.sign_out(self.base)
        self.assertTrue(backup_login.status(self.base)["signedIn"])
        self._restarted()
        self.assertTrue(backup_login.status(self.base)["signedIn"])

    def test_a_legacy_file_that_cannot_go_stops_the_sign_out(self):
        """Left behind, it would sign the person in again at the next start."""
        self._as_legacy_file()
        with patch.object(Path, "unlink", side_effect=PermissionError(13, "held")):
            self.assertTrue(backup_login.access_token(self.base))
            with self.assertRaises(PermissionError):
                backup_login.sign_out(self.base)
        self.assertTrue(backup_login.status(self.base)["signedIn"])
        backup_login.sign_out(self.base)
        self._restarted()
        self.assertFalse(backup_login.status(self.base)["signedIn"])

    def test_a_renewed_token_that_could_not_be_stored_is_not_lost(self):
        """The issuer has spent the old refresh token, so the new one is the login."""
        self.issuer.access_ttl = 0
        self._login()
        self.issuer.access_ttl = 300
        with patch.object(self.vault, "write", side_effect=PermissionError(13, "held")):
            with self.assertRaises(PermissionError):
                backup_login.access_token(self.base)
        grants = self.issuer.token_grants
        self.assertTrue(backup_login.access_token(self.base))
        self.assertEqual(self.issuer.token_grants, grants)

    def test_two_endpoints_are_kept_apart(self):
        other = FakeBackupEndpoint(self.issuer.url)
        self.addCleanup(other.stop)
        self._login()
        self.issuer.sign_in_as("someone-else")
        second = backup_login.begin(other.url, REDIRECT)
        code, state = self.issuer.authorize(second)
        backup_login.complete(code, state, REDIRECT)

        self.assertNotEqual(
            backup_login.access_token(self.base), backup_login.access_token(other.url)
        )
        self.assertEqual(backup_login.status(other.url)["account"], "someone-else")

        backup_login.sign_out(other.url)
        self.assertTrue(
            backup_login.status(self.base)["signedIn"], "signing out of one hit the other"
        )


class EndpointAuthorizationTests(BackupLoginTestCase):
    def test_environment_token_is_bound_by_the_composed_authorizer(self):
        from quiltor.infrastructure.backup.authorization import (
            EndpointBoundBackupAuthorizer,
        )

        with patch.dict(os.environ, {"QUILTOR_BACKUP_TOKEN": "hand-issued"}):
            authorizer = EndpointBoundBackupAuthorizer(
                default_endpoint=self.base,
                environment_token=lambda: os.environ.get("QUILTOR_BACKUP_TOKEN", ""),
            )
            self.assertEqual(
                authorizer.authorize_local(self.base).bearer_token,
                "hand-issued",
            )

    def test_authorization_matches_exact_origin_port_and_path_prefix(self):
        from quiltor.infrastructure.backup.authorization import (
            EndpointBoundBackupAuthorizer,
        )

        configured = f"{self.base}/tenant/quiltor"
        authorizer = EndpointBoundBackupAuthorizer(
            default_endpoint=configured,
            environment_token="bound-secret",
        )
        self.assertEqual(
            authorizer.authorize_local(f"{configured}/").bearer_token,
            "bound-secret",
        )
        parsed = urllib.parse.urlsplit(self.base)
        different_port = f"http://{parsed.hostname}:{present(parsed.port) + 1}/tenant/quiltor"
        for endpoint in (different_port, f"{self.base}/tenant/other"):
            with self.subTest(endpoint=endpoint):
                with self.assertRaises(PermissionError):
                    authorizer.authorize_local(endpoint)

    def test_explicit_login_authorization_supplies_the_bearer_header(self):
        self._login()
        remote._request(
            "GET",
            self.base,
            "/v1/worlds",
            None,
            "",
            10,
            BackupAuthorization(self.base, backup_login.access_token(self.base)),
        )
        self.assertEqual(
            self.endpoint.header_for("/v1/worlds"), f"Bearer {backup_login.access_token(self.base)}"
        )

    def test_the_metadata_lookup_never_carries_a_token(self):
        """It is the document read *before* there is a token, so asking the token
        source for one here would call back into the login reading it."""
        self._login()
        self.assertTrue(remote.resource_metadata(self.base))
        self.assertEqual(self.endpoint.header_for(remote.METADATA_PATH), "")


if __name__ == "__main__":
    unittest.main()
