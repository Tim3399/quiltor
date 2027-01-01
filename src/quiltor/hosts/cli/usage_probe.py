"""`quiltor usage probe`: two small real calls to Claude, to see that the engine works (T-712).

Runs inside the container as `python3 -m quiltor.hosts.cli.usage_probe`, with the settings of
the server (`QUILTOR_AI_PROVIDER`, `QUILTOR_AI_MODEL_NAME`, `QUILTOR_AI_EFFORT`,
`QUILTOR_AI_KEY_FILE`, `QUILTOR_ASSISTANT_LIMITS_FILE`). It sends the world-update schema and
the full chat-step schema with a tiny prompt, and prints the model and one line per schema with
the four token classes and their price; never the key. The provider bills the calls. They are not
recorded in the usage ledger, so they count against no account and no host limit.

Exit codes: 0 both answered; 1 the settings refuse the engine, or a call failed.
"""

from __future__ import annotations

import os
import sys
from collections.abc import Callable, Mapping, Sequence
from typing import Any, TextIO

from quiltor.infrastructure.inference.anthropic_engine import (
    API_URL,
    PROVIDER,
    PROVIDER_VARIABLE,
    AnthropicInferenceEngine,
    reply_schemas,
)
from quiltor.modules.assistant.ports import (
    IncompleteInferenceResponse,
    InferenceConnectionLostError,
    InferenceRefusedError,
)
from quiltor.modules.assistant.schemas import json_schema_format
from quiltor.modules.assistant.usage_cost import call_cost_micro
from quiltor.modules.assistant.usage_meter import UsageRefused, reported_usage

# A small question with a small answer: the call is for the connection and the schema, not
# for the text.
_ANSWER_TOKENS = 100
_PROMPT = "This is a connection test. Answer as briefly as the format allows, with empty lists."


class _Log:
    """The engine's log events, as lines for the person who runs the probe."""

    def __init__(self, err: TextIO) -> None:
        self._err = err

    def event(self, level: str, name: str, **fields: Any) -> None:
        if level == "info":
            return
        details = " ".join(f"{key}={value}" for key, value in fields.items() if value is not None)
        print(f"{level}: {name} {details}".rstrip(), file=self._err)


def run(
    argv: Sequence[str] | None = None,
    *,
    environ: Mapping[str, str] = os.environ,
    base_url: str = API_URL,
    out: TextIO | None = None,
    err: TextIO | None = None,
    engine_factory: Callable[..., AnthropicInferenceEngine] = AnthropicInferenceEngine,
) -> int:
    printed: TextIO = sys.stdout if out is None else out
    problems: TextIO = sys.stderr if err is None else err
    if argv if argv is not None else sys.argv[1:]:
        print("usage: quiltor usage probe (it takes no options)", file=problems)
        return 1
    if environ.get(PROVIDER_VARIABLE, "").strip() != PROVIDER:
        print(f"{PROVIDER_VARIABLE} is not {PROVIDER}: there is nothing to probe.", file=problems)
        return 1
    engine = engine_factory(None, _Log(problems), environ=environ, base_url=base_url)
    try:
        status = engine.status()
        if not status["available"]:
            print(status["reason"], file=problems)
            return 1
        print(f"model: {engine.model} (effort {engine.effort})", file=printed)
        # The two largest schemas the assistant sends: whether the API takes them for this
        # model is only seen in a call.
        accepted = [
            _probe(engine, title, schema, printed, problems) for title, schema in reply_schemas()
        ]
        print("Not recorded in the usage ledger.", file=printed)
        return 0 if all(accepted) else 1
    finally:
        engine.close()


def _probe(
    engine: AnthropicInferenceEngine,
    title: str,
    schema: dict[str, Any],
    printed: TextIO,
    problems: TextIO,
) -> bool:
    """One call with one of the assistant's schemas, and one line about it."""

    answer = "accepted"
    try:
        result = engine.invoke(
            {
                "max_tokens": _ANSWER_TOKENS,
                "messages": [{"role": "user", "content": _PROMPT}],
                "response_format": json_schema_format(schema),
            }
        )
        usage = reported_usage(result)
    except IncompleteInferenceResponse as error:
        # Served and billed: the schema was taken, only the answer did not fit.
        answer = "accepted (answer cut off)"
        usage = error.usage
    except (RuntimeError, UsageRefused, InferenceRefusedError, InferenceConnectionLostError) as e:
        print(f"{title} schema: failed: {e}", file=problems)
        return False
    price = engine.limits_source.current().price_for(engine.model)
    if usage is None or price is None:
        print(f"{title} schema: no usage, or no price is left for the model.", file=problems)
        return False
    cost = call_cost_micro(price, usage) / 1_000_000
    print(
        f"{title} schema: {answer}; input {usage.input_tokens}, output {usage.output_tokens}, "
        f"cache read {usage.cache_read}, cache write {usage.cache_write} tokens; "
        f"${cost:.6f} (price {price.version})",
        file=printed,
    )
    return True


def main() -> None:
    raise SystemExit(run())


if __name__ == "__main__":
    main()
