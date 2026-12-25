"""Which engine computes an assistant job (T-61).

The server engine is the operator's model and needs the premium role. A client engine is
the user's own: a model in the browser (WebLLM) or a provider called with the user's key.
The server builds the prompt and checks the answer in both cases (D-37); only who
computes differs. The values are a closed list: anything else is refused before the job
is stored, so a job can never sit in the queue under a kind no worker claims.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from quiltor.modules.assistant.ports import InferenceUnavailableError

SERVER = "server"
WEBLLM = "webllm"
CLOUD = "cloud"
ENGINE_KINDS = frozenset({SERVER, WEBLLM, CLOUD})
CLIENT_ENGINE_KINDS = frozenset({WEBLLM, CLOUD})
CLOUD_PROVIDERS = frozenset({"openai", "openrouter", "anthropic"})
#: The error codes a browser may answer a model call with (T-61 relay).
CLIENT_ERROR_CODES = frozenset(
    {"context_too_large", "engine_unavailable", "provider_error", "cancelled"}
)


#: The codes a job on a client engine can fail with, as the job reports them (D-T-61-30):
#: the browser's own codes, `client_unavailable` when no browser took the work and
#: `client_error` for a code outside the list. The client words each one; none is shown raw.
CLIENT_FAILURE_CODES = CLIENT_ERROR_CODES | {
    "client_unavailable",
    "client_error",
    "world_too_large",
}


#: The codes an extraction fails with on any engine (T-330). Each has its own words in the
#: client, so the job carries the code as an engine error whatever engine ran it.
#: Nothing in Python produces `world_too_large` since T-344: a world that does not fit is
#: chosen from. The code stays here and above for the client and the locales, which word it (D-741).
EXTRACTION_FAILURE_CODES = frozenset(
    {"world_too_large", "chapter_too_long", "extraction_incomplete", "extraction_part_failed"}
)


class ClientEngineFailure(InferenceUnavailableError):
    """A client engine could not answer. `code` is one of CLIENT_FAILURE_CODES; `detail` is
    the browser's own words, for the job's owner and the log, never for the conversation."""

    def __init__(self, code: str, detail: str | None = None) -> None:
        self.code = code if code in CLIENT_FAILURE_CODES else "client_error"
        self.detail = detail or None
        super().__init__(f"{self.code}: {detail}" if detail else self.code)


class InvalidEngine(ValueError):
    """The request named an engine outside the closed list."""


@dataclass(frozen=True, slots=True)
class EngineChoice:
    kind: str
    provider: str | None = None
    grammar: bool = False

    @property
    def is_client(self) -> bool:
        return self.kind in CLIENT_ENGINE_KINDS

    def public(self) -> dict[str, Any]:
        value: dict[str, Any] = {"kind": self.kind, "grammar": self.grammar}
        if self.provider is not None:
            value["provider"] = self.provider
        return value


def parse_engine(payload: dict[str, Any]) -> EngineChoice:
    """The engine a job request names. A request without the field means the server.

    Only the absent key defaults; `null`, a string, a list or a number is refused, so a
    malformed request never falls back to the paid engine by accident.
    """

    if "engine" not in payload:
        return EngineChoice(SERVER)
    value = payload["engine"]
    if not isinstance(value, dict):
        raise InvalidEngine("engine must be an object.")
    if set(value) - {"kind", "provider", "grammar"}:
        raise InvalidEngine("engine has unknown fields.")
    kind = value.get("kind")
    if not isinstance(kind, str) or kind not in ENGINE_KINDS:
        raise InvalidEngine("engine.kind is not supported.")
    provider = value.get("provider")
    if kind == CLOUD:
        if not isinstance(provider, str) or provider not in CLOUD_PROVIDERS:
            raise InvalidEngine("engine.provider is not supported.")
    elif "provider" in value:
        raise InvalidEngine("engine.provider is only valid for the cloud engine.")
    grammar = value.get("grammar", kind == WEBLLM)
    if not isinstance(grammar, bool):
        raise InvalidEngine("engine.grammar must be a boolean.")
    return EngineChoice(kind, provider if kind == CLOUD else None, grammar)


__all__ = [
    "CLIENT_ENGINE_KINDS",
    "CLIENT_ERROR_CODES",
    "CLOUD",
    "CLOUD_PROVIDERS",
    "ENGINE_KINDS",
    "SERVER",
    "WEBLLM",
    "EngineChoice",
    "InvalidEngine",
    "parse_engine",
]
