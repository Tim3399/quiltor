"""The server engine on Claude, over the native Messages API (T-712).

Chosen with QUILTOR_AI_PROVIDER=anthropic, beside the local and the OpenAI-compatible engine.
It takes the same request payload as they do and answers in the same form:

- the address is fixed (``API_URL``); the key comes from QUILTOR_AI_KEY_FILE only;
- `output_config` carries the effort and the reply's JSON schema. No `temperature` is sent and
  no `thinking` field: Claude Sonnet 5.6 always thinks and refuses to be told otherwise;
- thinking counts towards `max_tokens`, so the request asks for the payload's answer room plus
  room to think (`sent_max_tokens`), which is also what the usage ledger holds;
- the system prompt (with the tool instructions appended to it) is marked for the prompt cache;
  what changes per call stands behind it, in the messages;
- the SDK never retries, so every request is one call in the ledger.

A configuration that cannot serve does not stop the start: the engine is then refused, and its
status names the variable. Nothing the provider writes is quoted into an error, a status or a
log line, so a key it echoes back goes nowhere.

The `anthropic` package is imported only here and only when this provider is set.
"""

from __future__ import annotations

import json
import logging
import os
import re
import time
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from quiltor.application.capabilities import Feature, FeatureAvailability
from quiltor.application.observability import StructuredLogger
from quiltor.infrastructure.inference.endpoint import (
    MAX_MODEL_NAME_LENGTH,
    InferenceEndpoint,
    read_key_file,
)
from quiltor.infrastructure.inference.shared.contract import (
    InferenceHTTPError,
    chat_timeout_seconds,
    estimate_tokens,
)
from quiltor.infrastructure.inference.usage_limits_file import (
    LIMITS_FILE_VARIABLE,
    UsageLimitsSource,
)
from quiltor.modules.assistant.ports import (
    IncompleteInferenceResponse,
    InferenceContextTooLargeError,
    InferenceRefusedError,
    InferenceTimeoutError,
    InferenceUnavailableError,
    InferenceValidationError,
    ProviderBusyError,
)
from quiltor.modules.assistant.usage_cost import UsageTokens
from quiltor.modules.assistant.usage_meter import BUDGET_EXHAUSTED, UsageRefused

PROVIDER = "anthropic"
PROVIDER_VARIABLE = "QUILTOR_AI_PROVIDER"
EFFORT_VARIABLE = "QUILTOR_AI_EFFORT"
API_URL = "https://api.anthropic.com"

# Room to think, added to the answer room of the payload, per effort level. The model spends
# only what it needs; the whole of it is held in the ledger until the call is settled.
THINKING_ROOM = {"low": 2_000, "medium": 4_000, "high": 8_000, "xhigh": 16_000, "max": 32_000}
DEFAULT_EFFORT = "medium"

# When an answer says it is busy without saying for how long.
DEFAULT_RETRY_SECONDS = 60
MAX_RETRY_SECONDS = 3600

# JSON schema keywords the structured outputs of the API refuse with a 400. The full schema
# still checks the reply on this side (`SchemaFormat.check_schema`).
_REFUSED_KEYWORDS = frozenset(
    {
        "exclusiveMaximum",
        "exclusiveMinimum",
        "maxItems",
        "maxLength",
        "maximum",
        "minLength",
        "minimum",
        "multipleOf",
        "uniqueItems",
    }
)
# Keys whose values are names or data, not further schemas.
_NAMED_SCHEMAS = frozenset({"$defs", "definitions", "properties"})
_DATA_KEYWORDS = frozenset({"const", "default", "enum", "required"})

_ERROR_NAME = re.compile(r"[a-z_]{1,60}")
# What the API says when the account cannot pay: prepaid credit used up, or a spend limit of
# the organization or workspace reached. Only matched, never passed on.
_OUT_OF_CREDIT = ("credit balance is too low", "reached your specified")
_SPEND_LIMIT_CODE = "enforced_spend_limit_reached"


def claude_schema(schema: Any) -> Any:
    """``schema`` without what the Messages API refuses."""

    if isinstance(schema, list):
        return [claude_schema(item) for item in schema]
    if not isinstance(schema, dict):
        return schema
    wire: dict[str, Any] = {}
    for key, value in schema.items():
        if key in _REFUSED_KEYWORDS or (key == "minItems" and value > 1):
            continue
        if key in _NAMED_SCHEMAS:
            wire[key] = {name: claude_schema(item) for name, item in value.items()}
        elif key in _DATA_KEYWORDS:
            wire[key] = value
        else:
            wire[key] = claude_schema(value)
    if schema.get("maxItems") == 0:
        # The list that has to stay empty can no longer say so by its length.
        wire.setdefault("items", {"type": "string"})
        wire["description"] = "Always an empty array."
    return wire


def messages_request(payload: Mapping[str, Any], *, model: str, effort: str) -> dict[str, Any]:
    """The Messages request of one payload of the assistant."""

    system: list[dict[str, Any]] = []
    messages: list[dict[str, str]] = []
    for message in payload.get("messages") or []:
        content = message.get("content")
        if not content:
            continue
        if message.get("role") == "system":
            system.append({"type": "text", "text": content})
        else:
            messages.append({"role": message["role"], "content": content})
    output_config: dict[str, Any] = {"effort": effort}
    response_format = payload.get("response_format")
    if isinstance(response_format, Mapping) and "json_schema" in response_format:
        output_config["format"] = {
            "type": "json_schema",
            "schema": claude_schema(response_format["json_schema"]["schema"]),
        }
    request: dict[str, Any] = {
        "model": model,
        "max_tokens": payload["max_tokens"] + THINKING_ROOM[effort],
        "messages": messages,
        "output_config": output_config,
    }
    if system:
        # The breakpoint on the last system block caches everything up to it. Below the
        # model's minimum length (512 tokens on Claude Sonnet 5.6) it is ignored.
        system[-1] = {**system[-1], "cache_control": {"type": "ephemeral"}}
        request["system"] = system
    return request


@dataclass(frozen=True)
class AnthropicSettings:
    model: str
    effort: str
    api_key: str = field(repr=False)
    #: Why these settings cannot serve, naming the variable; "" when they can.
    problem: str = ""
    variable: str = ""


def read_settings(environ: Mapping[str, str]) -> AnthropicSettings:
    """The settings of the Claude engine. Nothing raises: a fault is named in `problem`."""

    model = environ.get("QUILTOR_AI_MODEL_NAME", "").strip()
    effort = environ.get(EFFORT_VARIABLE, "").strip() or DEFAULT_EFFORT
    key = ""
    problem = variable = ""
    if environ.get(PROVIDER_VARIABLE, "").strip() not in ("", PROVIDER):
        variable = PROVIDER_VARIABLE
        problem = f"{PROVIDER_VARIABLE} must be anthropic or unset."
    for name in () if problem else ("QUILTOR_AI_URL", "QUILTOR_AI_KEY"):
        if environ.get(name, ""):
            variable = name
            problem = f"{name} must not be set together with {PROVIDER_VARIABLE}=anthropic."
            break
    if not problem and (not model or model == "local" or len(model) > MAX_MODEL_NAME_LENGTH):
        variable = "QUILTOR_AI_MODEL_NAME"
        problem = "QUILTOR_AI_MODEL_NAME must name a Claude model, for example claude-sonnet-5-6."
    if not problem and effort not in THINKING_ROOM:
        variable = EFFORT_VARIABLE
        problem = f"{EFFORT_VARIABLE} must be one of {', '.join(THINKING_ROOM)}."
    if not problem:
        variable = "QUILTOR_AI_KEY_FILE"
        path = environ.get(variable, "")
        if not path:
            problem = "QUILTOR_AI_KEY_FILE must name a file that holds the API key."
        else:
            try:
                key = read_key_file(Path(path))
            except RuntimeError as error:
                problem = str(error)
    if not problem:
        variable = ""
    return AnthropicSettings(
        model=model if len(model) <= MAX_MODEL_NAME_LENGTH else "",
        effort=effort if effort in THINKING_ROOM else DEFAULT_EFFORT,
        api_key=key,
        problem=problem,
        variable=variable,
    )


class AnthropicInferenceEngine:
    """The `InferenceEngine` of the Claude API."""

    def __init__(
        self,
        # None: nothing withholds inference (the operator's probe).
        capabilities: FeatureAvailability | None,
        logger: StructuredLogger,
        *,
        environ: Mapping[str, str] = os.environ,
        # Only tests pass another address; the product keeps the fixed one.
        base_url: str = API_URL,
    ) -> None:
        self.capabilities = capabilities
        self._logger = logger
        settings = read_settings(environ)
        self.model = settings.model
        self.effort = settings.effort
        self._problem = settings.problem
        variable = settings.variable
        self._access_reported = False
        self.limits_source = UsageLimitsSource.from_environment(environ, logger)
        #: The meter takes the price of a call under this model name.
        self.endpoint = InferenceEndpoint(url=API_URL, external=True, model_name=self.model)
        self._client: Any = None
        self._timeout = chat_timeout_seconds()
        if not self._problem:
            try:
                import anthropic
            except ImportError:
                variable = PROVIDER_VARIABLE
                self._problem = (
                    f"{PROVIDER_VARIABLE}=anthropic needs the anthropic package, "
                    "which this installation does not include."
                )
            else:
                # Their debug lines quote what was sent and answered -- the author's text and
                # whatever the provider echoes. Also with ANTHROPIC_LOG set, they stay quiet.
                for name in ("anthropic", "httpx2", "httpcore2"):
                    logging.getLogger(name).setLevel(logging.WARNING)
                self._client = anthropic.Anthropic(
                    api_key=settings.api_key,
                    base_url=base_url,
                    max_retries=0,
                    timeout=self._timeout,
                )
        if not self._problem:
            self._problem = self._limits_problem()
            variable = LIMITS_FILE_VARIABLE if self._problem else ""
        if self._problem:
            logger.event(
                "error", "assistant.engine_refused", variable=variable, reason=self._problem
            )

    def _limits_problem(self) -> str:
        """Why the limits file lets no call through now; "" when it does. Read at every call,
        so a corrected file applies without a restart."""

        state = self.limits_source.current()
        if state.status != "active":
            return f"{LIMITS_FILE_VARIABLE} must name a valid limits file."
        if state.price_for(self.model) is None:
            return f"{LIMITS_FILE_VARIABLE} has no price entry for the model {self.model}."
        return ""

    def _refusal(self) -> str:
        if self.capabilities and not self.capabilities.is_available(Feature.LOCAL_INFERENCE):
            return "Inference is unavailable for this build."
        # Without a client the fault is in the environment, which stays until a restart.
        return self._problem if self._client is None else self._limits_problem()

    @property
    def identity(self) -> str:
        return API_URL

    @property
    def model_identity(self) -> str:
        return f"{API_URL} {self.model}"

    def reload(self) -> None:
        return

    def status(self) -> dict[str, Any]:
        reason = self._refusal()
        status: dict[str, Any] = {"available": not reason, "mode": "external", "reason": reason}
        if not reason:
            status.update(backend=PROVIDER, model=self.model)
        return status

    def count_tokens(self, text: str) -> int:
        return estimate_tokens(text)

    def sent_max_tokens(self, payload: Mapping[str, Any]) -> int:
        """The `max_tokens` of the request made of ``payload``."""

        return payload["max_tokens"] + THINKING_ROOM[self.effort]

    def invoke(self, payload: dict[str, Any]) -> dict[str, Any]:
        reason = self._refusal()
        if reason:
            raise InferenceUnavailableError(reason)
        import anthropic

        request = messages_request(payload, model=self.model, effort=self.effort)
        started = time.monotonic()
        try:
            message = self._client.messages.create(**request)
        except anthropic.APITimeoutError:
            raise InferenceTimeoutError(self._timeout) from None
        except anthropic.APIConnectionError:
            raise InferenceUnavailableError("The Claude API cannot be reached.") from None
        except anthropic.APIStatusError as error:
            raise self._failure(error) from None
        except Exception as error:  # noqa: BLE001 -- an unreadable answer, never quoted
            raise InferenceValidationError(
                f"The Claude API sent an unreadable answer ({type(error).__name__})."
            ) from None
        self._access_reported = False
        return self._answer(message, round((time.monotonic() - started) * 1000))

    def _answer(self, message: Any, duration_ms: int) -> dict[str, Any]:
        try:
            reported = message.usage
            usage = UsageTokens(
                input_tokens=reported.input_tokens,
                output_tokens=reported.output_tokens,
                cache_read_tokens=reported.cache_read_input_tokens or 0,
                cache_write_tokens=reported.cache_creation_input_tokens or 0,
            )
            stop_reason = message.stop_reason
            text = "".join(block.text for block in message.content if block.type == "text")
        except (AttributeError, TypeError, ValueError):
            raise InferenceValidationError(
                "The Claude API sent an answer without content or usage."
            ) from None
        # Every outcome below was served and is billed: it carries its usage to the ledger.
        if stop_reason == "refusal":
            raise InferenceRefusedError(usage=usage)
        if stop_reason in ("max_tokens", "model_context_window_exceeded"):
            incomplete = IncompleteInferenceResponse(text, "length")
            incomplete.usage = usage
            raise incomplete
        parsed: Any = None
        if stop_reason in ("end_turn", "stop_sequence"):
            try:
                parsed = json.loads(text)
            except ValueError:
                parsed = None
        if not isinstance(parsed, dict):
            name = stop_reason if _ERROR_NAME.fullmatch(str(stop_reason)) else "unknown"
            invalid = InferenceValidationError(
                f"Claude did not give a structured answer (stop reason {name})."
            )
            invalid.usage = usage
            raise invalid
        prompt = usage.prompt_tokens
        parsed["_runtime"] = {
            "finishReason": "stop",
            "promptTokens": prompt,
            "completionTokens": usage.output_tokens,
            "totalTokens": prompt + usage.output_tokens,
            "durationMs": duration_ms,
            "cacheReadTokens": usage.cache_read,
            "cacheWriteTokens": usage.cache_write,
        }
        return parsed

    def _failure(self, error: Any) -> Exception:
        """The named error of an HTTP error answer. Only its status and type names are kept."""

        status = error.status_code
        body = error.body if isinstance(error.body, dict) else {}
        named = body.get("error")
        detail: dict[str, Any] = named if isinstance(named, dict) else {}
        kind = str(detail.get("type") or "")
        kind = kind if _ERROR_NAME.fullmatch(kind) else ""
        message = str(detail.get("message") or "").casefold()
        details = detail.get("details")
        code = details.get("error_code") if isinstance(details, dict) else None
        if (
            status == 402
            or code == _SPEND_LIMIT_CODE
            or (status == 400 and any(words in message for words in _OUT_OF_CREDIT))
        ):
            self._logger.event("error", "assistant.provider_out_of_credit", status=status)
            return UsageRefused(BUDGET_EXHAUSTED)
        if status in (429, 529):
            seconds = _retry_seconds(error.response.headers.get("retry-after"))
            return ProviderBusyError(
                f"The Claude API is busy (HTTP {status}); try again in {seconds} seconds.",
                datetime.now(UTC) + timedelta(seconds=seconds),
            )
        if status in (401, 403):
            if not self._access_reported:
                self._access_reported = True
                self._logger.event(
                    "error",
                    "assistant.provider_access_refused",
                    status=status,
                    variable="QUILTOR_AI_KEY_FILE",
                )
            return InferenceUnavailableError(
                f"The Claude API refused the access of this server (HTTP {status})."
            )
        if status == 413 or (status == 400 and "prompt is too long" in message):
            return InferenceContextTooLargeError("The request is too large for the model.")
        return InferenceHTTPError(
            f"The Claude API answered HTTP {status} {kind}".rstrip() + ".",
            status,
            "",
            error_type=kind,
        )

    def close(self) -> None:
        if self._client is not None:
            self._client.close()


def _retry_seconds(header: str | None) -> int:
    try:
        seconds = int(float(header or ""))
    except (ValueError, OverflowError):
        return DEFAULT_RETRY_SECONDS
    return min(max(seconds, 1), MAX_RETRY_SECONDS)


__all__ = [
    "API_URL",
    "PROVIDER",
    "PROVIDER_VARIABLE",
    "THINKING_ROOM",
    "AnthropicInferenceEngine",
    "AnthropicSettings",
    "claude_schema",
    "messages_request",
    "read_settings",
]
