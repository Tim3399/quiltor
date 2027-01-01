"""`quiltor usage probe`: one small real call to Claude, to see that the engine works (T-712).

Runs inside the container as `python3 -m quiltor.hosts.cli.usage_probe`, with the settings of
the server (`QUILTOR_AI_PROVIDER`, `QUILTOR_AI_MODEL_NAME`, `QUILTOR_AI_EFFORT`,
`QUILTOR_AI_KEY_FILE`, `QUILTOR_ASSISTANT_LIMITS_FILE`). It prints the model, the four token
classes and their price; never the key. The provider bills the call. It is not recorded in the
usage ledger, so it counts against no account and no host limit.

Exit codes: 0 answered; 1 the settings refuse the engine, or the call failed.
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
)
from quiltor.modules.assistant.ports import InferenceRefusedError
from quiltor.modules.assistant.schemas import json_schema_format
from quiltor.modules.assistant.usage_cost import call_cost_micro
from quiltor.modules.assistant.usage_meter import UsageRefused, reported_usage

# A small question with a small answer: the call is for the connection, not for the text.
_ANSWER_TOKENS = 50
_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["ok"],
    "properties": {"ok": {"type": "boolean"}},
}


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
        try:
            result = engine.invoke(
                {
                    "max_tokens": _ANSWER_TOKENS,
                    "messages": [{"role": "user", "content": 'Answer with "ok": true.'}],
                    "response_format": json_schema_format(_SCHEMA),
                }
            )
        except (RuntimeError, UsageRefused, InferenceRefusedError) as error:
            print(f"The call failed: {error}", file=problems)
            return 1
        usage = reported_usage(result)
        price = engine.limits_source.current().price_for(engine.model)
        if usage is None or price is None:
            print("The call gave no usage or no price is left for the model.", file=problems)
            return 1
        print(f"model:              {engine.model} (effort {engine.effort})", file=printed)
        print(f"input tokens:       {usage.input_tokens}", file=printed)
        print(f"output tokens:      {usage.output_tokens}", file=printed)
        print(f"cache read tokens:  {usage.cache_read}", file=printed)
        print(f"cache write tokens: {usage.cache_write}", file=printed)
        cost = call_cost_micro(price, usage) / 1_000_000
        print(f"cost:               ${cost:.6f} (price {price.version})", file=printed)
        print("Not recorded in the usage ledger.", file=printed)
        return 0
    finally:
        engine.close()


def main() -> None:
    raise SystemExit(run())


if __name__ == "__main__":
    main()
