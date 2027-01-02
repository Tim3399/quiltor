"""What a grammar backend has to provide.

There are two, and which one is used is an edition decision rather than a user
preference -- see this package's __init__.
"""

from __future__ import annotations

from collections.abc import Callable, Collection, Mapping
from typing import Protocol, runtime_checkable

LANGUAGETOOL_VERSION = "6.6"
LANGUAGETOOL_URL = f"https://languagetool.org/download/LanguageTool-{LANGUAGETOOL_VERSION}.zip"
LANGUAGETOOL_SHA256 = "53600506b399bb5ffe1e4c8dec794fd378212f14aaf38ccef9b6f89314d11631"
JAVA_MINIMUM = 17


@runtime_checkable
class GrammarBackend(Protocol):
    def status(self) -> dict:
        """Serialised by /api/writing-assistance/status. Must
        always answer, including when the backend cannot do anything: the UI
        decides what to show from this, so an exception here would take the
        whole status route down with it."""
        ...

    def install(self) -> dict:
        """Set the backend up, or raise explaining why that is not possible."""
        ...

    def check(
        self, language: str, text: str, custom_words: list[str], groups_off: Collection[object] = ()
    ) -> dict:
        """Proofread `text` without the rules of `groups_off`, keys of `GRAMMAR_GROUPS`, or
        raise."""
        ...

    def check_style(
        self,
        language: str,
        text: str,
        groups_off: Collection[object],
        thresholds: Mapping[str, object],
        stopped: Callable[[], bool] = lambda: False,
    ) -> dict:
        """Look at the style of `text` in a run of its own, or raise. The `category` of an issue
        is a key of `STYLE_RULES`, `paragraphs` says how many were `checked` of how many in
        all. Once `stopped` answers yes nothing more is looked at."""
        ...

    def close(self) -> None:
        """Release anything held. Must tolerate being called when nothing was
        ever started."""
