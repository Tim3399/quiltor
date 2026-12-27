"""Endpoint-bound OAuth/OIDC login runtime for remote backups.

All mutable state is instance-owned and injected by the composition root. The
backup endpoint's protected-resource metadata selects one issuer; that issuer's
strict discovery and JWKS then verify the ID token before any account data or
credentials are stored.
"""

from __future__ import annotations

import hmac
import json
import math
import os
import secrets
import tempfile
import threading
import time
import urllib.parse
from collections.abc import Callable, Iterator
from contextlib import contextmanager, suppress
from pathlib import Path
from typing import Any, cast

from quiltor.application.backups import BackupGatewayError
from quiltor.infrastructure.backup import remote
from quiltor.infrastructure.identity.runtime import StdlibIdentityGateway, TokenEndpointRejected
from quiltor.infrastructure.platform import directories, system
from quiltor.infrastructure.platform.adapters.credentials import default_credential_vault
from quiltor.infrastructure.platform.ports import (
    CredentialVault,
    CredentialVaultBroken,
    CredentialVaultError,
    ProcessLocks,
    ProcessLockTimeout,
)
from quiltor.modules.identity.auth import IdentityConfiguration

DEFAULT_CLIENT_ID = "quiltor-desktop"
DEFAULT_SCOPE = "quiltor.backup"
# How long a started backup login waits for its callback (D-203). The callback is anonymous,
# so this window is how long a `state` could be guessed or replayed at all; it only has to
# cover one sign-in in the browser, a password manager included. Ten minutes, like the
# app's own login, and the record is removed on first use or once this has passed.
PENDING_TTL = 10 * 60
REFRESH_LEEWAY = 30
# After a renewal that failed, the next one waits this long, as for the app's own sign-in: each
# attempt can take the issuer's whole time-out. What a person starts themself does not wait.
RENEWAL_PAUSE = 60.0
# How long a refused renewal waits for another process to store the one it has just made,
# before it signs out (T-529).
SIGN_OUT_GRACE = 1.0
#: Beside the vault, in the config folder. Held by one process at a time around reading,
#: renewing and storing the logins (T-529). Only the lock adapter opens it.
LOGIN_LOCK = "backup-login.lock"
#: A renewal may take two requests of 10 s each; who waits holds no app.lock.
LOGIN_LOCK_WAIT = 30.0
PROBE_TTL = 5.0
PROBE_PATIENCE = 3.0
MAX_PENDING = 256
MAX_ENDPOINTS = 128
MAX_ISSUERS = 16
MAX_PROBES = 128
VAULT_SERVICE = "app.quiltor.backup"
VAULT_ACCOUNT = "endpoints"
# Replaced by every process that writes the stored logins, so the others see that what they
# remember is old with one stat instead of a read of the keychain (T-529). Not the lock file.
CHANGE_MARKER = "backup-login.changed"


def _expiry(record: dict[str, Any]) -> float:
    try:
        return float(record.get("expires_at", 0))
    except (TypeError, ValueError):
        return 0.0


class BackupLoginRuntime:
    """One process-scoped, endpoint-indexed backup login service."""

    VAULT_SERVICE = VAULT_SERVICE
    VAULT_ACCOUNT = VAULT_ACCOUNT
    PENDING_TTL = PENDING_TTL
    PROBE_PATIENCE = PROBE_PATIENCE

    def __init__(
        self,
        *,
        client_id: str = DEFAULT_CLIENT_ID,
        vault: CredentialVault | None = None,
        data_directory: Path | Callable[[], Path],
        clock: Callable[[], float] = time.time,
        allow_insecure_loopback: bool = False,
        gateway_factory: Callable[[str], StdlibIdentityGateway] | None = None,
        change_marker: Path | Callable[[], Path] | None = None,
        process_locks: ProcessLocks | None = None,
        login_lock: Path | Callable[[], Path] | None = None,
        report: Callable[[str], None] | None = None,
    ) -> None:
        if not client_id or len(client_id) > 255:
            raise ValueError("Invalid backup OAuth client id.")
        self.client_id = client_id
        self._vault = vault or default_credential_vault()
        self._data_directory = data_directory
        self._clock = clock
        self._allow_insecure_loopback = allow_insecure_loopback
        self._gateway_factory = gateway_factory
        self._change_marker = change_marker or (
            lambda: directories.current().config / CHANGE_MARKER
        )
        self._process_locks = process_locks or system.process_locks()
        self._login_lock = login_lock or (lambda: directories.current().config / LOGIN_LOCK)
        #: told the name of an event, never a path, a server or a token
        self._report = report or (lambda _event: None)
        #: how deep this thread is inside the lock across processes
        self._across = threading.local()
        #: how the change marker looked when `_cache` was read
        self._cache_marker: tuple[int, int, int] | None = None
        self._lock = threading.RLock()
        self._pending: dict[str, dict[str, Any]] = {}
        #: what the vault holds; None until it could be read as a whole
        self._cache: dict[str, Any] | None = None
        #: endpoint -> renewed record the vault did not take yet
        self._unstored: dict[str, dict[str, Any]] = {}
        self._probes: dict[str, tuple[float, tuple[str, str, bool]]] = {}
        self._probing: dict[str, threading.Thread] = {}
        self._gateways: dict[str, StdlibIdentityGateway] = {}
        self._endpoint_locks: dict[str, threading.Lock] = {}
        #: endpoint -> when its token could last not be renewed
        self._renewal_failed: dict[str, float] = {}

    def path(self) -> Path:
        return self.legacy_path

    @property
    def pending_count(self) -> int:
        with self._lock:
            self._purge_pending()
            return len(self._pending)

    @property
    def legacy_path(self) -> Path:
        root = self._data_directory() if callable(self._data_directory) else self._data_directory
        return root / "backup-login.json"

    def _gateway(self, issuer: str) -> StdlibIdentityGateway:
        with self._lock:
            existing = self._gateways.get(issuer)
            if existing is not None:
                return existing
            if len(self._gateways) >= MAX_ISSUERS:
                raise RuntimeError("Backup identity issuer capacity has been reached.")
            gateway = (
                self._gateway_factory(issuer)
                if self._gateway_factory is not None
                else StdlibIdentityGateway(
                    IdentityConfiguration(
                        issuer=issuer,
                        client_id=self.client_id,
                        allow_insecure_loopback=self._allow_insecure_loopback,
                    )
                )
            )
            self._gateways[issuer] = gateway
            return gateway

    def issuer_for(self, base_url: str) -> tuple[str, str]:
        base = remote.canonical_endpoint(base_url)
        document = remote.resource_metadata(base)
        if document.get("resource") != base:
            raise RuntimeError("The backup endpoint did not publish valid issuer metadata.")
        servers = document.get("authorization_servers")
        if (
            not isinstance(servers, list)
            or len(servers) != 1
            or not isinstance(servers[0], str)
            or not servers[0]
        ):
            raise RuntimeError("The backup endpoint did not publish exactly one issuer.")
        issuer = servers[0].rstrip("/")
        # Constructing the gateway is itself strict issuer URL validation.
        self._gateway(issuer)
        scopes = document.get("scopes_supported", [])
        if (
            not isinstance(scopes, list)
            or len(scopes) > 32
            or not all(isinstance(scope, str) and 0 < len(scope) <= 255 for scope in scopes)
        ):
            raise RuntimeError("The backup endpoint published invalid OAuth scopes.")
        return issuer, scopes[0] if scopes else DEFAULT_SCOPE

    def _run_probe(self, base: str) -> None:
        try:
            issuer, scope = self.issuer_for(base)
            # No retries: the status answer waits only PROBE_PATIENCE for this probe.
            self._gateway(issuer).discover(retry=False)
            result = (issuer, scope, True)
        except Exception:  # noqa: BLE001 - a failed discovery probe is cached as "not available"
            result = ("", "", False)
        with self._lock:
            self._probes[base] = (self._clock(), result)
            self._probing.pop(base, None)

    def _probe(self, base: str) -> tuple[str, str, bool | None]:
        now = self._clock()
        with self._lock:
            stamped = self._probes.get(base)
            if stamped is not None and now - stamped[0] < PROBE_TTL:
                return stamped[1]
            running = self._probing.get(base)
            ours = running is None or not running.is_alive()
            if ours:
                if base not in self._probing and len(self._probing) >= MAX_PROBES:
                    return ("", "", None)
                running = threading.Thread(
                    target=self._run_probe,
                    args=(base,),
                    name="quiltor-backup-login-probe",
                    daemon=True,
                )
                self._probing[base] = running
                running.start()
        if stamped is None and ours:
            # `ours` means the branch above just started this thread.
            cast(threading.Thread, running).join(PROBE_PATIENCE)
            with self._lock:
                stamped = self._probes.get(base)
        return stamped[1] if stamped is not None else ("", "", None)

    def _purge_pending(self) -> None:
        now = self._clock()
        for state in [
            state
            for state, entry in self._pending.items()
            if now - float(entry["created_at"]) > PENDING_TTL
        ]:
            self._pending.pop(state, None)

    def begin(self, base_url: str, redirect_uri: str, ui_locale: str | None = None) -> str:
        base = remote.canonical_endpoint(base_url)
        issuer, scope = self.issuer_for(base)
        gateway = self._gateway(issuer)
        document = gateway.discover()
        verifier, challenge = gateway.new_pkce_pair()
        state = gateway.new_state()
        nonce = gateway.new_state()
        with self._lock:
            self._purge_pending()
            if len(self._pending) >= MAX_PENDING:
                raise RuntimeError("Backup login capacity has been reached.")
            self._pending[state] = {
                "verifier": verifier,
                "redirect_uri": redirect_uri,
                "base_url": base,
                "issuer": issuer,
                "scope": scope,
                "nonce": nonce,
                "created_at": self._clock(),
            }
        params = {
            "response_type": "code",
            "client_id": self.client_id,
            "redirect_uri": redirect_uri,
            "scope": f"openid {scope} offline_access",
            "state": state,
            "nonce": nonce,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
        }
        if ui_locale:
            params["ui_locales"] = ui_locale
        return f"{document['authorization_endpoint']}?{urllib.parse.urlencode(params)}"

    def consume_pending(self, state: str) -> dict[str, Any] | None:
        with self._lock:
            self._purge_pending()
            matched = next(
                (candidate for candidate in self._pending if hmac.compare_digest(candidate, state)),
                None,
            )
            return self._pending.pop(matched, None) if matched is not None else None

    @staticmethod
    def _bounded_token(tokens: dict[str, Any], name: str) -> str:
        value = tokens.get(name, "")
        if not isinstance(value, str) or len(value) > 64 * 1024:
            raise ValueError("The issuer returned an invalid token response.")
        return value

    def _expiry(self, tokens: dict[str, Any]) -> float:
        value = tokens.get("expires_in", 0)
        if isinstance(value, bool):
            raise ValueError("The issuer returned an invalid token lifetime.")
        try:
            seconds = float(value or 0)
        except (TypeError, ValueError) as exc:
            raise ValueError("The issuer returned an invalid token lifetime.") from exc
        if not math.isfinite(seconds) or seconds < 0 or seconds > 24 * 60 * 60:
            raise ValueError("The issuer returned an invalid token lifetime.")
        return self._clock() + seconds

    def complete(self, code: str, state: str, redirect_uri: str) -> dict[str, Any]:
        pending = self.consume_pending(state)
        if pending is None:
            raise ValueError("Unknown or expired login attempt.")
        if not hmac.compare_digest(redirect_uri, pending["redirect_uri"]):
            raise ValueError("The login returned to a different redirect URI.")
        gateway = self._gateway(pending["issuer"])
        tokens = gateway.exchange_code(
            code,
            pending["verifier"],
            redirect_uri,
            client_id=self.client_id,
            client_secret="",
        )
        id_token = self._bounded_token(tokens, "id_token")
        claims = gateway.verify_id_token(id_token, pending["nonce"])
        access_token = self._bounded_token(tokens, "access_token")
        if not access_token:
            raise ValueError("The issuer returned no access token.")
        record = {
            "issuer": pending["issuer"],
            "scope": pending["scope"],
            "access_token": access_token,
            "refresh_token": self._bounded_token(tokens, "refresh_token"),
            "expires_at": self._expiry(tokens),
            "account": str(claims["sub"]),
            "email": str(claims.get("email", ""))[:320],
            "name": str(claims.get("name", ""))[:320],
        }
        base = pending["base_url"]
        # The code cannot be exchanged twice: a held lock never throws this login away.
        for attempt in range(2):
            try:
                with self._across_processes():
                    self._store(base, record)
                break
            except ProcessLockTimeout:
                if attempt == 0:
                    continue
                # Good for this process, stored by the next write under the lock (T-529).
                with self._lock:
                    self._unstored[base] = record
                self._report("backup.login_not_stored_yet")
        return self.status(base)

    def _refresh(self, record: dict[str, Any]) -> dict[str, Any] | None:
        """The renewed record; None when the login is over: refused, or nothing to renew with."""
        refresh_token = record.get("refresh_token")
        if not isinstance(refresh_token, str) or not refresh_token:
            return None
        try:
            tokens = self._gateway(str(record["issuer"])).refresh_tokens(
                refresh_token,
                client_id=self.client_id,
                client_secret="",
            )
            access = self._bounded_token(tokens, "access_token")
            if not access:
                raise ValueError("The issuer returned no access token.")
            updated = dict(record)
            updated["access_token"] = access
            updated["refresh_token"] = self._bounded_token(tokens, "refresh_token") or refresh_token
            updated["expires_at"] = self._expiry(tokens)
            # A refresh response's optional ID token is not used until it has
            # been verified and subject-bound; the already verified account is
            # intentionally retained.
            return updated
        except TokenEndpointRejected as rejected:
            if rejected.error == "invalid_grant":
                return None
            # invalid_client and the like: the server's settings, not this person's login.
            raise self._not_renewed() from rejected
        except Exception as failed:
            raise self._not_renewed() from failed

    @staticmethod
    def _not_renewed() -> BackupGatewayError:
        """Retryable, and neither a PermissionError nor a RuntimeError: those mean signed out."""
        return BackupGatewayError(params={"operation": "login"})

    def _usable(self, record: dict[str, Any]) -> bool:
        return float(record.get("expires_at", 0)) - REFRESH_LEEWAY > self._clock()

    def access_token(self, base_url: str, *, retry_now: bool = False) -> str:
        """A token that is still good; "" when nobody is signed in.

        `retry_now`: a person asked for this, so a renewal that just failed is tried again.

        A BackupGatewayError when it has expired and cannot be renewed right now: the login
        stays, only the issuer ends it (T-523).
        """
        base = remote.canonical_endpoint(base_url)
        # A login this process could not store yet is stored when the lock is free right now.
        self._keep_unstored(timeout=0)
        with self._lock:
            endpoint_lock = self._endpoint_locks.setdefault(base, threading.Lock())
        with endpoint_lock:
            record = self._read(base)
            if record is None:
                return ""
            if self._usable(record):
                return str(record.get("access_token", ""))
            try:
                with self._across_processes():
                    return self._renew(base, retry_now=retry_now)
            except ProcessLockTimeout as held:
                # Busy, try again later. Never signed out for it: the other process may be
                # renewing this very login (T-529).
                self._report("backup.login_busy")
                raise self._not_renewed() from held

    def _renew(self, base: str, *, retry_now: bool) -> str:
        """Renew the login of `base`, holding the lock across processes."""
        # Another process may have renewed it already, and spent the refresh token this one
        # remembers (T-529). Its renewed login is taken instead of being renewed again.
        record = self._read(base, fresh=True)
        if record is None:
            return ""
        if self._usable(record):
            return str(record.get("access_token", ""))
        failed_at = None if retry_now else self._renewal_failed.get(base)
        if failed_at is not None and 0 <= self._clock() - failed_at < RENEWAL_PAUSE:
            raise self._not_renewed()
        refreshed, failure = None, None
        try:
            refreshed = self._refresh(record)
        except BackupGatewayError as error:
            failure = error
        # One step with the check: a login that arrived meanwhile must not be removed by it.
        with self._lock:
            # From the vault, not from what this process remembers: another process may
            # have renewed meanwhile, and the issuer refused this one for that (T-529).
            current = self._read(base, fresh=True)
            if current is None:
                return ""
            if current != record:
                # Signed in again or renewed elsewhere meanwhile: what became of this
                # attempt no longer matters. A login that is not usable yet is renewed by
                # the next request, with what the vault holds now.
                if self._usable(current):
                    return str(current.get("access_token", ""))
                raise self._not_renewed()
            if failure is not None:
                self._renewal_failed[base] = self._clock()
                raise failure
            if refreshed is not None:
                try:
                    self._store(base, refreshed)
                except Exception:
                    # The issuer may have spent the old refresh token. Forgetting the new
                    # one because it could not be stored would end the login.
                    self._unstored[base] = refreshed
                    raise
                return str(refreshed["access_token"])
        # Refused while the vault still holds the refused login. Almost always another
        # process has just renewed it and is about to store that: it gets a moment, without
        # holding anyone else up, before this login counts as ended (T-529).
        time.sleep(SIGN_OUT_GRACE)
        with self._lock:
            current = self._read(base, fresh=True)
            if current is None:
                return ""
            if current != record:
                if self._usable(current):
                    return str(current.get("access_token", ""))
                raise self._not_renewed()
            # With a broken vault the record stays, and the issuer refuses it each time.
            with suppress(CredentialVaultBroken):
                self._sign_out(base, only=record)
            return ""

    def status(self, base_url: str) -> dict[str, Any]:
        base = remote.canonical_endpoint(base_url)
        record = self._read(base)
        issuer = str(record.get("issuer", "")) if record else ""
        scope = str(record.get("scope", "")) if record else ""
        probed_issuer, probed_scope, reachable = self._probe(base)
        if reachable:
            issuer, scope = probed_issuer, probed_scope
        return {
            "endpoint": base,
            "signedIn": bool(record and record.get("access_token")),
            "account": str(record.get("account", "")) if record else "",
            "email": str(record.get("email", "")) if record else "",
            "name": str(record.get("name", "")) if record else "",
            "issuer": issuer,
            "scope": scope,
            "issuerReachable": reachable,
        }

    def sign_out(self, base_url: str) -> None:
        try:
            with self._across_processes():
                self._sign_out(remote.canonical_endpoint(base_url))
        except ProcessLockTimeout as held:
            self._report("backup.login_busy")
            raise self._not_renewed() from held

    @contextmanager
    def _across_processes(self, timeout: float | None = None) -> Iterator[None]:
        """The lock of the backup logins across processes; raises ProcessLockTimeout.

        Taken before `self._lock`, never under it. Inside it, a thread takes it again for free:
        the adapter's lock is not reentrant. Where locks do not work, it goes on without, and
        the fresh reads protect as before (T-529).
        """
        depth = getattr(self._across, "depth", 0)
        if depth:
            self._across.depth = depth + 1
            try:
                yield
            finally:
                self._across.depth = depth
            return
        lock_file = self._login_lock() if callable(self._login_lock) else self._login_lock
        with suppress(OSError):
            lock_file.parent.mkdir(parents=True, exist_ok=True)
        wait = LOGIN_LOCK_WAIT if timeout is None else timeout
        with self._process_locks.hold(lock_file, 0, timeout=wait):
            self._across.depth = 1
            try:
                yield
            finally:
                self._across.depth = 0

    def _keep_unstored(self, *, timeout: float | None) -> None:
        """Store what this process could not store before, when the lock comes in time."""
        with self._lock:
            if not self._unstored:
                return
        with (
            suppress(ProcessLockTimeout, OSError, CredentialVaultError),
            self._across_processes(timeout),
            self._lock,
        ):
            if self._unstored:
                # Only over a vault that reads as a whole: one refused or broken for a while
                # still holds the other logins (F-523-1). Raises and leaves it then.
                self._stored()
                # The vault as it is now, with what this process holds where that is newer.
                self._save(self._fresh())

    def _sign_out(self, base: str, *, only: dict[str, Any] | None = None) -> None:
        """`only`: remove the login only while the vault holds exactly this record.

        A refused renewal signs out with it, so a login another process has renewed or made
        meanwhile stays (T-529). A person signing out removes whatever is there.
        """
        with self._lock:
            # A broken vault may hold this very login, and may be readable again later. So this
            # raises and changes nothing, instead of reporting a sign-out that is none (D-647).
            self._stored()
            data = self._fresh()
            if base not in data["endpoints"]:
                return
            if only is not None and data["endpoints"][base] != only:
                return
            # First, and it has to work: a leftover old file would sign the person in again.
            self.legacy_path.unlink(missing_ok=True)
            remaining = {key: value for key, value in data["endpoints"].items() if key != base}
            if remaining:
                self._save({**data, "endpoints": remaining})
            else:
                self._vault.delete(VAULT_SERVICE, VAULT_ACCOUNT)
                self._changed()
                self._cache = None
                self._unstored.clear()

    @staticmethod
    def _normalise(parsed: Any) -> dict[str, Any]:
        raw = parsed.get("endpoints") if isinstance(parsed, dict) else None
        endpoints: dict[str, dict[str, Any]] = {}
        if isinstance(raw, dict):
            for base, record in list(raw.items())[:MAX_ENDPOINTS]:
                if isinstance(base, str) and isinstance(record, dict):
                    try:
                        canonical = remote.canonical_endpoint(base)
                    except ValueError:
                        continue
                    if canonical == base:
                        endpoints[base] = dict(record)
        return {"version": 1, "endpoints": endpoints}

    def _stored(self) -> dict[str, Any]:
        secret = self._vault.read(VAULT_SERVICE, VAULT_ACCOUNT)
        try:
            return self._normalise(json.loads(secret) if secret else {})
        except ValueError:
            return self._normalise(self._from_hex(secret or ""))

    @staticmethod
    def _from_hex(secret: str) -> Any:
        """What a macOS keychain reportedly gives back for text that is not ASCII.

        `_write` stores ASCII only; this is for what older versions stored.
        """
        try:
            return json.loads(bytes.fromhex(secret).decode("utf-8"))
        except ValueError:
            return {}

    def _write(self, data: dict[str, Any]) -> None:
        self._vault.write(
            VAULT_SERVICE,
            VAULT_ACCOUNT,
            json.dumps(data, separators=(",", ":")),
        )
        self._changed()

    def _marker(self) -> Path:
        marker = self._change_marker
        return marker() if callable(marker) else marker

    def _marker_state(self) -> tuple[int, int, int] | None:
        """None: there is no marker, or it cannot be looked at."""
        try:
            seen = self._marker().stat()
        except OSError:
            return None
        return (seen.st_ino, seen.st_mtime_ns, seen.st_size)

    def _changed(self) -> None:
        """Tell the other processes that the stored logins changed. Without it they find out
        only when they write; nothing here fails a sign-in."""
        with suppress(OSError):
            marker = self._marker()
            marker.parent.mkdir(parents=True, exist_ok=True)
            handle, name = tempfile.mkstemp(prefix=f".{marker.name}.", dir=marker.parent)
            try:
                with os.fdopen(handle, "w", encoding="ascii") as stream:
                    stream.write(secrets.token_hex(8))
                os.replace(name, marker)
            except OSError:
                with suppress(OSError):
                    os.unlink(name)
                raise

    def _load(self) -> dict[str, Any]:
        """The stored logins. A read error is neither swallowed nor remembered (T-523).

        Taken for "no logins", it made the next login overwrite those of every other endpoint.
        """
        data = self._cache
        marker_now = self._marker_state() if data is not None else None
        if data is not None and (marker_now is None or marker_now != self._cache_marker):
            # Another process wrote since: what this one remembers may be a login signed out
            # there, or miss one made or renewed there (F-529-2). Without a marker nobody can
            # tell, so the copy is never believed (F-529-6).
            data = self._cache = None
        if data is None:
            marker = self._marker_state()
            try:
                data = self._stored()
            except CredentialVaultBroken:
                # Only what the old file holds, so this is not remembered: it is not the whole
                # store. Nothing is written either: the vault puts the broken file aside only to
                # keep a new or a renewed login (D-639).
                data = self._with(self._normalise({}), self._legacy())
            else:
                data = self._cache = self._take_over(data, self._legacy())
                self._cache_marker = marker if marker == self._marker_state() else None
        endpoints = dict(data["endpoints"])
        for base, unstored in self._unstored.items():
            # Not over a login another process stored since that is newer (F-529-3).
            stored = endpoints.get(base)
            if stored is None or _expiry(unstored) >= _expiry(stored):
                endpoints[base] = unstored
        return {**data, "endpoints": endpoints}

    def _legacy(self) -> dict[str, Any]:
        """What the old plaintext file still holds; empty without one or with a broken one."""
        try:
            return self._normalise(json.loads(self.legacy_path.read_text(encoding="utf-8")))
        except (FileNotFoundError, ValueError):
            return self._normalise({})

    @staticmethod
    def _with(data: dict[str, Any], legacy: dict[str, Any]) -> dict[str, Any]:
        return {**data, "endpoints": {**legacy["endpoints"], **data["endpoints"]}}

    def _take_over(self, data: dict[str, Any], legacy: dict[str, Any]) -> dict[str, Any]:
        """The old file goes only once the vault was read back and holds all of it."""
        merged = self._with(data, legacy)
        if merged != data:
            try:
                with self._across_processes(timeout=0):
                    return self._take_over_held(data, legacy, merged)
            except ProcessLockTimeout:
                # Another process holds the logins: it, or a later read, takes the old file over.
                return merged
        return self._take_over_held(data, legacy, merged)

    def _take_over_held(
        self, data: dict[str, Any], legacy: dict[str, Any], merged: dict[str, Any]
    ) -> dict[str, Any]:
        if merged != data:
            self._write(merged)
            if self._stored() != merged:
                raise CredentialVaultError("The credential vault did not keep the logins.")
        if legacy["endpoints"]:
            # If it cannot go yet, a later start tries again.
            with suppress(OSError):
                self.legacy_path.unlink(missing_ok=True)
        return merged

    def _save(self, data: dict[str, Any]) -> None:
        """Store `data`, and believe it only once it is stored."""
        if len(data["endpoints"]) > MAX_ENDPOINTS:
            raise RuntimeError("Backup login endpoint capacity has been reached.")
        self._write(data)
        self._cache = data
        # Not believed until it is read back: another process may write between this write
        # and the marker, and the marker after it then tells nothing (F-529-5).
        self._cache_marker = None
        self._unstored.clear()
        # `data` holds what `_load` found in the old file, which is only a leftover now.
        with suppress(OSError, CredentialVaultError):
            if self.legacy_path.exists() and self._stored() == data:
                self.legacy_path.unlink(missing_ok=True)

    def _fresh(self) -> dict[str, Any]:
        """What the vault holds now, not what this process read before (T-529).

        Another Quiltor process on this machine shares the vault: writing on top of a stale
        copy dropped the logins it had added or renewed meanwhile.
        """
        with self._lock:
            self._cache = None
            return self._load()

    def _read(self, base: str, *, fresh: bool = False) -> dict[str, Any] | None:
        with self._lock:
            record = (self._fresh() if fresh else self._load())["endpoints"].get(base)
            return dict(record) if isinstance(record, dict) else None

    def _store(self, base: str, record: dict[str, Any]) -> None:
        with self._lock:
            data = self._fresh()
            if base not in data["endpoints"] and len(data["endpoints"]) >= MAX_ENDPOINTS:
                raise RuntimeError("Backup login endpoint capacity has been reached.")
            self._save({**data, "endpoints": {**data["endpoints"], base: dict(record)}})
            self._renewal_failed.pop(base, None)

    def forget_cache(self) -> None:
        with self._lock:
            self._cache = None
            self._unstored.clear()
            self._renewal_failed.clear()
            self._probes.clear()
            self._probing.clear()
            for gateway in self._gateways.values():
                gateway.clear()
            self._gateways.clear()

    def close(self) -> None:
        # A last try with the full wait: otherwise a login made here would end with the process.
        self._keep_unstored(timeout=None)
        self.forget_cache()
        with self._lock:
            self._pending.clear()
            self._endpoint_locks.clear()


__all__ = [
    "DEFAULT_CLIENT_ID",
    "DEFAULT_SCOPE",
    "LOGIN_LOCK",
    "LOGIN_LOCK_WAIT",
    "PENDING_TTL",
    "VAULT_ACCOUNT",
    "VAULT_SERVICE",
    "BackupLoginRuntime",
]
