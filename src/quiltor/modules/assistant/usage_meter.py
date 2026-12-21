"""Metering the server engine: hold before each call, settle after it (T-584).

On a hosted deployment the job runner wraps the server engine of each server-engine job in
`MeteredInference`. Per call it

1. asks the limits for the state (`unavailable` refuses, `active` without a price for the
   model refuses, `unmetered` records at cost 0);
2. computes the hold: the engine's `count_tokens` of the prompt times the price's safety
   factor at the input price, plus the payload's `max_tokens` at the output price;
3. reserves the hold in the ledger through the policy, which may refuse;
4. calls the engine and settles the row by the rules of T-584 p2:

   * a reply with usage: the reported tokens at the price, outcome `ok`;
   * a reply without usage: the hold, outcome `ok`, no tokens;
   * a reply cut off at its output limit: the hold, outcome `incomplete`;
   * a timeout: the hold, outcome `timeout`;
   * an error that proves the request was not served (the engine is unreachable, or the
     server answered with an HTTP error status): 0, outcome `error`;
   * any other failure: the hold, outcome `error` (tokens may have been processed).

A single local owner and client engines are never wrapped: the composition root passes no
meter for them, and the runner wraps server-engine jobs only.

This module knows the ledger and the limits only through the small protocols below; the
concrete adapters are `infrastructure/persistence/assistant_usage.py` (part a) and
`infrastructure/inference/usage_limits_file.py` (part d).

Interface (fixed by D-584-b; parts c and e build on it):

    class UsageRefused(Exception):
        code: str; params: Mapping[str, Any]; http_status: int
    QUOTA_EXCEEDED = "assistant.quota_exceeded"      # 429, params {scope: "day"|"month", resetAt}
    BUDGET_EXHAUSTED = "assistant.budget_exhausted"  # 429, params {resetAt}
    ACCOUNT_BLOCKED = "assistant.account_blocked"    # 403
    USAGE_UNAVAILABLE = "assistant.usage_unavailable"  # 503: limits unreadable, or no price

    class UsagePolicy(Protocol):
        def windows(self, now: datetime) -> UsageWindows
        def admit(self, owner_sub: str, totals: UsageTotals, limits: LimitsState,
                  in_job: bool) -> UsageRefused | None
"""

from __future__ import annotations

import threading
from collections.abc import Callable, Mapping
from datetime import UTC, datetime
from typing import Any, Protocol

from quiltor.modules.assistant.ports import (
    IncompleteInferenceResponse,
    InferenceContextTooLargeError,
    InferenceTimeoutError,
    InferenceUnavailableError,
)
from quiltor.modules.assistant.usage_cost import (
    PriceEntry,
    UsageTokens,
    call_cost_micro,
    hold_micro,
)

QUOTA_EXCEEDED = "assistant.quota_exceeded"
BUDGET_EXHAUSTED = "assistant.budget_exhausted"
ACCOUNT_BLOCKED = "assistant.account_blocked"
USAGE_UNAVAILABLE = "assistant.usage_unavailable"
USAGE_CODES = frozenset({QUOTA_EXCEEDED, BUDGET_EXHAUSTED, ACCOUNT_BLOCKED, USAGE_UNAVAILABLE})

_STATUS = {
    QUOTA_EXCEEDED: 429,
    BUDGET_EXHAUSTED: 429,
    ACCOUNT_BLOCKED: 403,
    USAGE_UNAVAILABLE: 503,
}

#: The price version of a row recorded without limits (state `unmetered`).
UNMETERED_PRICE_VERSION = "unmetered"


class UsageRefused(Exception):
    """A call or a job refused by the usage limits; `code` becomes the job's errorType.

    Not a RuntimeError on purpose: the planner and the tool loop catch RuntimeError from the
    engine and go on without it, and a refusal must end the job instead.
    """

    def __init__(
        self,
        code: str,
        params: Mapping[str, Any] | None = None,
        http_status: int | None = None,
    ) -> None:
        if code not in USAGE_CODES:
            raise ValueError(f"Unknown usage code {code!r}.")
        super().__init__(code)
        self.code = code
        self.params: Mapping[str, Any] = dict(params or {})
        self.http_status = http_status if http_status is not None else _STATUS[code]


class _Reservation(Protocol):
    @property
    def call_id(self) -> int | None: ...
    @property
    def refusal(self) -> Any: ...


class UsageLedger(Protocol):
    """The part of `AssistantUsageLedger` (part a) the meter uses."""

    def reserve(
        self,
        *,
        owner_sub: str,
        host: str,
        job_id: str,
        call_no: int,
        model: str,
        held_micro: int,
        price_version: str,
        runner: str,
        windows: Any,
        admit: Callable[[Any], Any],
    ) -> _Reservation: ...

    def settle(
        self, call_id: int, tokens: UsageTokens | None, cost_micro: int, outcome: str
    ) -> bool: ...

    def abandon_runner(self, runner: str) -> int: ...

    def abandon_open(self, alive_runner: str) -> int: ...


class LimitsState(Protocol):
    """The part of the limits state (part d) the meter uses."""

    @property
    def status(self) -> str: ...
    @property
    def host(self) -> str: ...
    def price_for(self, model: str) -> PriceEntry | None: ...


class LimitsSource(Protocol):
    def current(self) -> LimitsState: ...


class UsagePolicy(Protocol):
    """The admission point; part c replaces the default with the real limits."""

    def windows(self, now: datetime) -> Any: ...

    def admit(
        self, owner_sub: str, totals: Any, limits: LimitsState, in_job: bool
    ) -> UsageRefused | None: ...


class UsageMeter:
    """What a hosted deployment meters with: ledger, limits, policy and the model's id."""

    def __init__(
        self,
        *,
        ledger: UsageLedger,
        limits: LimitsSource,
        policy: UsagePolicy,
        model: str,
        clock: Callable[[], datetime] | None = None,
    ) -> None:
        self.ledger = ledger
        self.limits = limits
        self.policy = policy
        self.model = model
        self._clock = clock or (lambda: datetime.now(UTC))

    def wrap(self, inference: Any, *, owner_sub: str, job_id: str, runner: str) -> MeteredInference:
        return MeteredInference(self, inference, owner_sub=owner_sub, job_id=job_id, runner=runner)

    def now(self) -> datetime:
        return self._clock()


def _prompt_text(payload: Mapping[str, Any]) -> str:
    parts = []
    for message in payload.get("messages") or []:
        if isinstance(message, dict) and isinstance(message.get("content"), str):
            parts.append(message["content"])
    return "\n".join(parts)


def _count(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None


def reported_usage(result: Mapping[str, Any]) -> UsageTokens | None:
    """The usage an engine reported in `_runtime`, or None when it reported none.

    The OpenAI-compatible reply the engines read has prompt and completion tokens only; the
    prompt count includes any cached tokens, so the whole prompt is priced as input (never
    cheaper than the provider bills it). Cache classes are therefore 0.
    """
    metadata = result.get("_runtime")
    if not isinstance(metadata, dict):
        return None
    prompt = _count(metadata.get("promptTokens"))
    completion = _count(metadata.get("completionTokens"))
    if prompt is None or completion is None:
        return None
    return UsageTokens(input_tokens=prompt, output_tokens=completion)


def _not_served(exc: Exception) -> bool:
    """Whether a failure proves that the provider did not serve the request.

    The engine was unreachable, or the server answered with an HTTP error status: the
    contract's InferenceHTTPError carries it as `status`, and a context-window refusal is a 400.
    """
    if isinstance(exc, (InferenceUnavailableError, InferenceContextTooLargeError)):
        return True
    status = getattr(exc, "status", None)
    return isinstance(status, int) and not isinstance(status, bool) and status >= 400


class MeteredInference:
    """The server engine of one job, holding and settling every call in the ledger."""

    def __init__(
        self, meter: UsageMeter, inference: Any, *, owner_sub: str, job_id: str, runner: str
    ) -> None:
        self._meter = meter
        self._inference = inference
        self._owner_sub = owner_sub
        self._job_id = job_id
        self._runner = runner
        self._calls = 0
        self._lock = threading.Lock()

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inference, name)

    def _price(self, state: LimitsState) -> PriceEntry | None:
        if state.status == "unavailable":
            raise UsageRefused(USAGE_UNAVAILABLE)
        if state.status != "active":
            return None
        price = state.price_for(self._meter.model)
        if price is None:
            raise UsageRefused(USAGE_UNAVAILABLE)
        return price

    def invoke(self, payload: dict[str, Any]) -> dict[str, Any]:
        meter = self._meter
        state = meter.limits.current()
        price = self._price(state)
        if price is None:
            held, version = 0, UNMETERED_PRICE_VERSION
        else:
            estimated = self._inference.count_tokens(_prompt_text(payload))
            max_tokens = _count(payload.get("max_tokens")) or 0
            held, version = hold_micro(price, estimated, max_tokens), price.version
        with self._lock:
            self._calls += 1
            call_no = self._calls
        reservation = meter.ledger.reserve(
            owner_sub=self._owner_sub,
            host=state.host,
            job_id=self._job_id,
            call_no=call_no,
            model=meter.model,
            held_micro=held,
            price_version=version,
            runner=self._runner,
            windows=meter.policy.windows(meter.now()),
            admit=lambda totals: meter.policy.admit(self._owner_sub, totals, state, True),
        )
        if reservation.call_id is None:
            refusal = reservation.refusal
            raise refusal if isinstance(refusal, UsageRefused) else UsageRefused(USAGE_UNAVAILABLE)
        call_id = reservation.call_id
        try:
            result = self._inference.invoke(payload)
        except IncompleteInferenceResponse:
            meter.ledger.settle(call_id, None, held, "incomplete")
            raise
        except InferenceTimeoutError:
            meter.ledger.settle(call_id, None, held, "timeout")
            raise
        except Exception as exc:
            if _not_served(exc):
                meter.ledger.settle(call_id, None, 0, "error")
            else:
                meter.ledger.settle(call_id, None, held, "error")
            raise
        tokens = reported_usage(result)
        if tokens is None:
            meter.ledger.settle(call_id, None, held, "ok")
        else:
            cost = 0 if price is None else call_cost_micro(price, tokens)
            meter.ledger.settle(call_id, tokens, cost, "ok")
        return result


class AdmitAllPolicy:
    """The default admission point: admits every call; windows are the UTC day and month.

    Part c replaces it with the limits of the limits file and its anchor day.
    """

    def __init__(self, windows: Callable[[datetime, datetime, datetime], Any]) -> None:
        # Builds the ledger's window object (part a's UsageWindows) from the three starts.
        self._windows = windows

    def windows(self, now: datetime) -> Any:
        moment = now.astimezone(UTC)
        day = moment.replace(hour=0, minute=0, second=0, microsecond=0)
        month = day.replace(day=1)
        return self._windows(day, month, month)

    def admit(
        self, owner_sub: str, totals: Any, limits: LimitsState, in_job: bool
    ) -> UsageRefused | None:
        return None


__all__ = [
    "ACCOUNT_BLOCKED",
    "BUDGET_EXHAUSTED",
    "QUOTA_EXCEEDED",
    "UNMETERED_PRICE_VERSION",
    "USAGE_CODES",
    "USAGE_UNAVAILABLE",
    "AdmitAllPolicy",
    "LimitsSource",
    "LimitsState",
    "MeteredInference",
    "UsageLedger",
    "UsageMeter",
    "UsagePolicy",
    "UsageRefused",
    "reported_usage",
]
