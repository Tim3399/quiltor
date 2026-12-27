"""The interface language a login passes on to the identity provider (T-175, T-227)."""

from __future__ import annotations

# The languages the provider is configured for.
LOGIN_UI_LOCALES = frozenset({"de", "en"})


def login_ui_locale(requested: str) -> str | None:
    """`requested` when the provider offers it; anything else is dropped, never forwarded."""

    locale = requested.strip().lower()
    return locale if locale in LOGIN_UI_LOCALES else None
