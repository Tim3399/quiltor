"""Capabilities required by identity without choosing their storage adapters."""

from __future__ import annotations

from typing import Any, Protocol, runtime_checkable

from quiltor.modules.identity.auth import SessionData


@runtime_checkable
class OwnerIdentityStore(Protocol):
    @property
    def local_owner_id(self) -> str: ...


@runtime_checkable
class RenderTokenStore(Protocol):
    @property
    def ttl_seconds(self) -> int: ...

    def issue(self, subject: str, world_id: str = "") -> str: ...

    def redeem(self, token: str) -> str | None: ...

    def redeem_grant(self, token: str) -> tuple[str, str] | None: ...


@runtime_checkable
class IdentityGateway(Protocol):
    """Process-scoped sessions and OIDC operations supplied by infrastructure."""

    @property
    def issuer(self) -> str: ...

    @property
    def client_id(self) -> str: ...

    @property
    def enabled(self) -> bool: ...

    @property
    def session_ttl(self) -> int: ...

    def discover(self, issuer: str | None = None) -> dict[str, Any]: ...

    def start_login(
        self,
        redirect_uri: str,
        *,
        issuer: str | None = None,
        ui_locales: str | None = None,
        client: str = "",
        restarted: bool = False,
    ) -> tuple[str, str]: ...

    def login_was_restarted(self, state: str) -> bool: ...

    def consume_pending_login(self, state: str) -> dict[str, Any] | None: ...

    def exchange_code(
        self,
        code: str,
        code_verifier: str,
        redirect_uri: str,
        *,
        issuer: str | None = None,
        client_id: str | None = None,
        client_secret: str | None = None,
    ) -> dict[str, Any]: ...

    def refresh_tokens(
        self,
        refresh_token: str,
        *,
        issuer: str | None = None,
        client_id: str | None = None,
        client_secret: str | None = None,
    ) -> dict[str, Any]: ...

    def validate_claims(
        self, claims: dict[str, Any], issuer: str | None = None, client_id: str | None = None
    ) -> None: ...

    def verify_id_token(
        self,
        id_token: str,
        expected_nonce: str | None,
        *,
        issuer: str | None = None,
        client_id: str | None = None,
    ) -> dict[str, Any]: ...

    def create_session(
        self,
        sub: str,
        email: str,
        name: str,
        *,
        ttl: float | None = None,
        render_world: str | None = None,
    ) -> str: ...

    def get_session(self, session_id: str | None) -> SessionData | None: ...

    def check_token_answer(self, tokens: dict[str, Any]) -> None:
        """Raise ValueError or OverflowError for a token answer `store_session_tokens`
        would refuse. Needs no session and changes none."""
        ...

    def store_session_tokens(
        self,
        session_id: str,
        tokens: dict[str, Any],
        *,
        verified_id_token: str | None = None,
        verified_claims: dict[str, Any] | None = None,
    ) -> SessionData | None: ...

    def refresh_session(self, session_id: str, *, leeway: float = 30) -> SessionData | None: ...

    def destroy_session(self, session_id: str | None) -> None: ...

    def sign_out(self, session_id: str | None) -> str | None:
        """End the session and return its ID token, the hint the provider's own sign-out needs.

        Asked again for a moment after that, it returns the same hint: the first answer may have
        been lost, and the provider's session is still open then."""
        ...

    def premium_confirmed(self, sub: str, role: str) -> bool:
        """True only while a session of `sub` holds `role`, confirmed by the provider
        within the last ROLE_FRESH_SECONDS. A stale confirmation is refreshed first, so a
        healthy provider never costs a premium account its role. No session, logout, expiry or restart: False."""
        ...

    def owner_session(self, sub: str) -> tuple[str, SessionData]: ...

    def end_session_url(
        self,
        id_token_hint: str | None = None,
        post_logout_redirect_uri: str | None = None,
    ) -> str | None: ...


__all__ = ["IdentityGateway", "OwnerIdentityStore", "RenderTokenStore"]
