"""Metering the server engine: hold before each call, settle after it (T-584).

On a hosted deployment the job runner wraps the server engine of each server-engine job in
`MeteredInference`. Per call it

1. asks the limits for the state (`unavailable` refuses, `active` without a price for the
   model refuses, `unmetered` records at cost 0);
2. computes the hold: the engine's `count_tokens` of the prompt times the price's safety
   factor at the input price, plus the payload's `max_tokens` at the output price;
3. reserves the hold in the ledger through the policy, which may refuse (`unmetered`: only
   records the call);
4. calls the engine and settles the row by the rules of T-584 p2:

   * a reply with usage: the reported tokens at the price, outcome `ok`;
   * a reply without usage: the hold, outcome `ok`, no tokens;
   * a reply cut off at its output limit: the hold, outcome `incomplete`;
   * a timeout: the hold, outcome `timeout`;
   * an error that proves the request was not served (the engine is unreachable, or the
     server answered with an HTTP error status): 0, outcome `error`;
   * any other failure, also an error object inside an HTTP 200 answer: the hold, outcome
     `error` (tokens may have been processed).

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

    UsageMeter.check_admission(owner_sub) -> UsageRefused | None   # D-584-c: claim and submit
"""

from __future__ import annotations

import threading
from collections.abc import Callable, Mapping
from datetime import UTC, datetime, timedelta
from typing import Any, Protocol

from quiltor.modules.assistant.budget import prompt_text
from quiltor.modules.assistant.ports import (
    IncompleteInferenceResponse,
    InferenceContextTooLargeError,
    InferenceRefusedError,
    InferenceTimeoutError,
    InferenceUnavailableError,
)
from quiltor.modules.assistant.usage_cost import (
    PriceEntry,
    UsageTokens,
    call_cost_micro,
    hold_micro,
)
from quiltor.modules.assistant.usage_period import day_bounds, period_bounds, reset_text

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

    def __init__(self, code: str, params: Mapping[str, Any] | None = None) -> None:
        if code not in USAGE_CODES:
            raise ValueError(f"Unknown usage code {code!r}.")
        super().__init__(code)
        self.code = code
        self.params: Mapping[str, Any] = dict(params or {})
        self.http_status = _STATUS[code]


class _Reservation(Protocol):
    @property
    def call_id(self) -> int | None: ...
    @property
    def refusal(self) -> Any: ...


class UsageLedger(Protocol):
    """The part of `AssistantUsageLedger` (part a) the meter uses."""

    @property
    def problem(self) -> str | None:
        """Why the ledger cannot be used; None while it can."""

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

    def totals(self, owner_sub: str, host: str, windows: Any) -> Any: ...

    def user_totals(
        self, owner_sub: str, day_start: datetime, period_start: datetime
    ) -> tuple[int, int]: ...

    def fold(
        self,
        before_period_start: datetime,
        keep_totals_months: int,
        now: datetime,
        period_start_of: Callable[[datetime], datetime],
    ) -> Any: ...


class LimitsState(Protocol):
    """The part of the limits state (part d) the meter uses."""

    @property
    def status(self) -> str: ...
    @property
    def host(self) -> str: ...
    @property
    def anchor_day(self) -> int: ...
    @property
    def detail_periods(self) -> int: ...
    @property
    def keep_totals_months(self) -> int: ...
    def price_for(self, model: str) -> PriceEntry | None: ...
    def limits_for(self, owner_sub: str) -> Any: ...


class LimitsSource(Protocol):
    def current(self) -> LimitsState: ...


class UsagePolicy(Protocol):
    """The admission point: `usage_policy.LimitsPolicy` in the product."""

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
        # The period whose fold has run: (anchor day, period start).
        self._folded: tuple[int, datetime] | None = None
        self._fold_lock = threading.Lock()

    def wrap(self, inference: Any, *, owner_sub: str, job_id: str, runner: str) -> MeteredInference:
        return MeteredInference(self, inference, owner_sub=owner_sub, job_id=job_id, runner=runner)

    def now(self) -> datetime:
        return self._clock()

    def check_admission(self, owner_sub: str) -> UsageRefused | None:
        """Whether a new server-engine job of `owner_sub` may start now (`in_job` False).

        Used at claim, next to the premium re-check, and at submit (part e). Limits that
        cannot be read, or no price for the model, refuse as a call would. Without a limits
        file there is nothing to compare, so the ledger is not summed; a ledger that cannot be
        used refuses all the same, because no call could be recorded.
        """
        if self.ledger.problem is not None:
            return UsageRefused(USAGE_UNAVAILABLE)
        state = self.limits.current()
        try:
            price = _price_of(state, self.model)
        except UsageRefused as refused:
            return refused
        if price is None:
            return None
        totals = self.ledger.totals(owner_sub, state.host, self.policy.windows(self.now()))
        return self.policy.admit(owner_sub, totals, state, False)

    def usage(self, owner_sub: str) -> dict[str, Any]:
        """The share of the day and month limit `owner_sub` has used, for GET
        /api/assistant/usage (T-584, D-584-e). Never an amount.

        `{"metered": False}` without a limits file; `{"metered": True, "day": {percent,
        resetAt}, "month": {percent, resetAt}}` with one. Percent counts open calls with
        their hold, is rounded down and capped at 100; a limit of 0 is 100. Raises
        UsageRefused for a blocked account (403) and for unreadable limits (503).
        """
        state = self.limits.current()
        if state.status == "unavailable":
            raise UsageRefused(USAGE_UNAVAILABLE)
        if state.status != "active":
            return {"metered": False}
        account = state.limits_for(owner_sub)
        if account.blocked:
            raise UsageRefused(ACCOUNT_BLOCKED)
        now = self.now()
        day_start, day_end = day_bounds(now)
        period_start, period_end = period_bounds(now, state.anchor_day)
        day_micro, period_micro = self.ledger.user_totals(owner_sub, day_start, period_start)
        return {
            "metered": True,
            "day": {
                "percent": _percent(day_micro, account.day_micro),
                "resetAt": reset_text(day_end),
            },
            "month": {
                "percent": _percent(period_micro, account.month_micro),
                "resetAt": reset_text(period_end),
            },
        }

    def fold_due(self) -> bool:
        """Fold the detail rows older than the kept periods, once per period (T-584 p2, F-584-6).

        Runs at the runner's start and at each server-engine claim; it does work only on the
        first of them in a new period. Skipped while the limits are unavailable: their anchor
        day is unknown. True when it folded.
        """
        state = self.limits.current()
        if state.status == "unavailable":
            return False
        anchor = state.anchor_day
        now = self.now()
        start, _ = period_bounds(now, anchor)
        with self._fold_lock:
            if self._folded == (anchor, start):
                return False
            before = start
            for _ in range(max(1, state.detail_periods) - 1):
                before, _ = period_bounds(before - timedelta(microseconds=1), anchor)
            self.ledger.fold(
                before,
                state.keep_totals_months,
                now,
                lambda moment: period_bounds(moment, anchor)[0],
            )
            self._folded = (anchor, start)
        return True


def _count(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None


def reported_usage(result: Mapping[str, Any]) -> UsageTokens | None:
    """The usage an engine reported in `_runtime`, or None when it reported none.

    An engine that names its cache classes (the Claude API, T-712) counts them inside
    `promptTokens`; they are taken out of the input here. The OpenAI-compatible reply the
    engines read has prompt and completion tokens only; the prompt count includes any cached
    tokens, so the whole prompt is priced as input (never cheaper than the provider bills it).
    The cache classes are not reported separately, so they are None (NULL in the ledger),
    not 0.
    """
    metadata = result.get("_runtime")
    if not isinstance(metadata, dict):
        return None
    prompt = _count(metadata.get("promptTokens"))
    completion = _count(metadata.get("completionTokens"))
    if prompt is None or completion is None:
        return None
    read = _count(metadata.get("cacheReadTokens"))
    write = _count(metadata.get("cacheWriteTokens"))
    return UsageTokens(
        input_tokens=max(0, prompt - (read or 0) - (write or 0)),
        output_tokens=completion,
        cache_read_tokens=read,
        cache_write_tokens=write,
    )


def _percent(spent: int, limit: int) -> int:
    """The share of `limit` used, rounded down, 0 to 100; a limit of 0 is used up."""
    if limit <= 0:
        return 100
    return min(100, max(0, spent) * 100 // limit)


def _price_of(state: LimitsState, model: str) -> PriceEntry | None:
    """The price of a call: None when unmetered; refused when unavailable or unpriced."""
    if state.status == "unavailable":
        raise UsageRefused(USAGE_UNAVAILABLE)
    if state.status != "active":
        return None
    price = state.price_for(model)
    if price is None:
        raise UsageRefused(USAGE_UNAVAILABLE)
    return price


def _not_served(exc: Exception) -> bool:
    """Whether a failure proves that the provider did not serve the request.

    The engine was unreachable, or the server answered with an HTTP error status: the
    contract's InferenceHTTPError carries it as `status`, and a context-window refusal is a 400.
    An error object inside an HTTP 200 answer proves nothing: its status is made up, and the
    server had accepted the request.
    """
    if isinstance(exc, (InferenceUnavailableError, InferenceContextTooLargeError)):
        return True
    if getattr(exc, "inside_success", False):
        return False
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

    def invoke(self, payload: dict[str, Any]) -> dict[str, Any]:
        meter = self._meter
        state = meter.limits.current()
        price = _price_of(state, meter.model)
        if price is None:
            held, version = 0, UNMETERED_PRICE_VERSION
        else:
            estimated = self._inference.count_tokens(prompt_text(payload))
            # An engine that asks for more than the payload says so (room to think, T-712).
            sent = getattr(self._inference, "sent_max_tokens", None)
            max_tokens = sent(payload) if callable(sent) else payload.get("max_tokens")
            max_tokens = _count(max_tokens) or 0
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
            # Without limits the call is recorded only: no sum, and `admit` is not asked.
            windows=None if price is None else meter.policy.windows(meter.now()),
            admit=lambda totals: meter.policy.admit(self._owner_sub, totals, state, True),
        )
        if reservation.call_id is None:
            refusal = reservation.refusal
            raise refusal if isinstance(refusal, UsageRefused) else UsageRefused(USAGE_UNAVAILABLE)
        call_id = reservation.call_id

        def billed(exc: Exception, outcome: str) -> None:
            # A served answer is settled with what it used, where the engine reports it
            # (T-712); else with the hold.
            usage = getattr(exc, "usage", None)
            if not isinstance(usage, UsageTokens):
                meter.ledger.settle(call_id, None, held, outcome)
                return
            cost = 0 if price is None else call_cost_micro(price, usage)
            meter.ledger.settle(call_id, usage, cost, outcome)

        try:
            result = self._inference.invoke(payload)
        except IncompleteInferenceResponse as exc:
            billed(exc, "incomplete")
            raise
        except InferenceRefusedError as exc:
            billed(exc, "error")
            raise
        except UsageRefused:
            # The provider takes nothing more: the call was not served.
            meter.ledger.settle(call_id, None, 0, "error")
            raise
        except InferenceTimeoutError:
            meter.ledger.settle(call_id, None, held, "timeout")
            raise
        except Exception as exc:
            if _not_served(exc):
                meter.ledger.settle(call_id, None, 0, "error")
            else:
                billed(exc, "error")
            raise
        tokens = reported_usage(result)
        if tokens is None:
            meter.ledger.settle(call_id, None, held, "ok")
        else:
            cost = 0 if price is None else call_cost_micro(price, tokens)
            meter.ledger.settle(call_id, tokens, cost, "ok")
        return result


__all__ = [
    "ACCOUNT_BLOCKED",
    "BUDGET_EXHAUSTED",
    "QUOTA_EXCEEDED",
    "UNMETERED_PRICE_VERSION",
    "USAGE_CODES",
    "USAGE_UNAVAILABLE",
    "LimitsSource",
    "LimitsState",
    "MeteredInference",
    "UsageLedger",
    "UsageMeter",
    "UsagePolicy",
    "UsageRefused",
    "reported_usage",
]
