"""The limits file of the server engine: limits, blocks and prices per host (T-584).

Pure: JSON text in, a frozen `UsageLimits` or a `LimitsInvalid` with every error out. There
is no partial result: one wrong value refuses the whole file, so an operator's typo never
lifts a limit. Reading the file, noticing that it changed and the three start states live in
`quiltor.infrastructure.inference.usage_limits_file`.

Money is whole micro-dollars and must be a JSON integer: `500000.0` and `5e5` are refused,
so no amount is ever rounded. `inputSafetyFactor` is read exactly (`1.2` is 6/5).

A key written twice in one object refuses the file: JSON readers keep the last value, so a
second entry for an account would silently lift its block.

The file (contract `operations.assistant-limits`,
`contracts/operations/assistant-limits/v1.schema.json`):

    {
      "version": 1,
      "host": "quiltor-main",
      "periodAnchorDay": 4,                                   # 1 to 28, UTC
      "retention": {"detailPeriods": 2, "keepTotalsMonths": 13},   # optional, these defaults
      "userDefaults": {"dayMicro": 500000, "monthMicro": 5000000,
                       "overrunAllowanceMicro": 50000},
      "hostLimits": {"admissionMicro": 170000000, "hardMicro": 180000000},
      "accounts": {"<sub>": {"blocked": true} | {"dayMicro"?: int, "monthMicro"?: int}},
      "prices": {"<model>": {"version": "...", "inputMicroPerMTok": 0, "outputMicroPerMTok": 0,
                             "cacheReadMicroPerMTok": 0, "cacheWriteMicroPerMTok": 0,
                             "inputSafetyFactor": 1.2,
                             "tiers"?: [{"abovePromptTokens": 200000, <the four rates>}]}}
    }

`accounts` is optional; `prices` is required (it may be `{}`: then every server engine is
refused, which is the safe reading of a file that names no price).

Lookups (fixed by D-584-d; parts b, c, e and g read the limits only through these):

    parse_usage_limits(text: str) -> UsageLimits | LimitsInvalid
    UsageLimits.price_for(model: str) -> PriceEntry | None
    UsageLimits.limits_for(owner_sub: str) -> AccountLimits
    UsageLimits.host_limits() -> HostLimits
    UsageLimits.host / .period_anchor_day / .detail_periods / .keep_totals_months
"""

from __future__ import annotations

import json
from collections import Counter
from collections.abc import Mapping
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from fractions import Fraction
from types import MappingProxyType
from typing import Any

from quiltor.modules.assistant.usage_cost import PriceEntry, PriceRates, PriceTier
from quiltor.modules.assistant.usage_period import MAX_ANCHOR_DAY

FILE_FORMAT_VERSION = 1
#: Detail rows are kept for the running and the previous period (T-584 p2, F-584-6).
DEFAULT_DETAIL_PERIODS = 2
#: Period totals are kept this many months (T-584 p2, F-584-6).
DEFAULT_KEEP_TOTALS_MONTHS = 13
#: The most periods or months `retention` may name: a hundred years. Far larger values leave
#: the calendar, and then no fold would ever succeed.
MAX_RETENTION = 1200
#: The bounds of `inputSafetyFactor`. They also bound the work of reading it: an exponent such
#: as 1e3000000 is refused before it is turned into an exact fraction.
MAX_SAFETY_FACTOR = 100
MAX_SAFETY_FACTOR_DECIMALS = 6

_TOP_LEVEL = frozenset(
    {
        "version",
        "host",
        "periodAnchorDay",
        "retention",
        "userDefaults",
        "hostLimits",
        "accounts",
        "prices",
    }
)
_RATES = (
    ("inputMicroPerMTok", "input_micro_per_mtok"),
    ("outputMicroPerMTok", "output_micro_per_mtok"),
    ("cacheReadMicroPerMTok", "cache_read_micro_per_mtok"),
    ("cacheWriteMicroPerMTok", "cache_write_micro_per_mtok"),
)


@dataclass(frozen=True)
class LimitError:
    """One reason the file was refused: a JSON pointer into the file and what is wrong."""

    pointer: str
    message: str


@dataclass(frozen=True)
class LimitsInvalid:
    errors: tuple[LimitError, ...]


@dataclass(frozen=True)
class UserLimits:
    """Per user, in micro-dollars: the day and month limits and the overrun allowance."""

    day_micro: int
    month_micro: int
    overrun_allowance_micro: int


@dataclass(frozen=True)
class HostLimits:
    """Per host and period, in micro-dollars: new jobs stop at admission, running ones at hard."""

    admission_micro: int
    hard_micro: int


@dataclass(frozen=True)
class AccountOverride:
    blocked: bool = False
    day_micro: int | None = None
    month_micro: int | None = None


@dataclass(frozen=True)
class AccountLimits:
    """The limits of one account: blocked, or the defaults with the account's own values."""

    blocked: bool
    day_micro: int
    month_micro: int
    overrun_allowance_micro: int


@dataclass(frozen=True)
class UsageLimits:
    host: str
    period_anchor_day: int
    detail_periods: int
    keep_totals_months: int
    user_defaults: UserLimits
    hosts: HostLimits
    accounts: Mapping[str, AccountOverride]
    prices: Mapping[str, PriceEntry]

    def price_for(self, model: str) -> PriceEntry | None:
        """The price entry of a model; None when the file names no price for it."""
        return self.prices.get(model)

    def limits_for(self, owner_sub: str) -> AccountLimits:
        defaults = self.user_defaults
        override = self.accounts.get(owner_sub, AccountOverride())
        return AccountLimits(
            blocked=override.blocked,
            day_micro=defaults.day_micro if override.day_micro is None else override.day_micro,
            month_micro=(
                defaults.month_micro if override.month_micro is None else override.month_micro
            ),
            overrun_allowance_micro=defaults.overrun_allowance_micro,
        )

    def host_limits(self) -> HostLimits:
        return self.hosts


class _Object(dict[str, Any]):
    """A JSON object that remembers the keys written more than once."""

    def __init__(self, pairs: list[tuple[str, Any]]) -> None:
        super().__init__(pairs)
        counts = Counter(key for key, _value in pairs)
        self.repeated = sorted(key for key, count in counts.items() if count > 1)


class _Reader:
    """Collects every error of one file instead of stopping at the first."""

    def __init__(self) -> None:
        self.errors: list[LimitError] = []

    def error(self, pointer: str, message: str) -> None:
        self.errors.append(LimitError(pointer or "/", message))

    def object(
        self,
        value: Any,
        pointer: str,
        *,
        required: frozenset[str] = frozenset(),
        allowed: frozenset[str] | None = None,
    ) -> dict[str, Any] | None:
        if not isinstance(value, _Object):
            self.error(pointer, "must be an object")
            return None
        for key in value.repeated:
            self.error(f"{pointer}/{key}", "is written more than once")
        for key in sorted(required - value.keys()):
            self.error(f"{pointer}/{key}", "is required")
        if allowed is not None:
            for key in sorted(value.keys() - allowed):
                self.error(f"{pointer}/{key}", "is not a known field")
        return value

    def integer(
        self, value: Any, pointer: str, *, minimum: int = 0, maximum: int | None = None
    ) -> int | None:
        if isinstance(value, bool) or not isinstance(value, int):
            self.error(pointer, "must be a whole number, without a decimal point")
            return None
        if value < minimum:
            self.error(pointer, f"must be at least {minimum}")
            return None
        if maximum is not None and value > maximum:
            self.error(pointer, f"must be at most {maximum}")
            return None
        return value

    def money(self, value: Any, pointer: str) -> int | None:
        """Whole micro-dollars: a JSON number with a decimal point or exponent is a Decimal."""
        return self.integer(value, pointer)

    def text(self, value: Any, pointer: str) -> str | None:
        if not isinstance(value, str) or not value.strip():
            self.error(pointer, "must be a non-empty string")
            return None
        return value


def _money_fields(
    reader: _Reader, value: dict[str, Any], pointer: str, names: tuple[str, ...]
) -> dict[str, int] | None:
    """The named amounts, or None when one is missing or invalid (each error is recorded)."""
    found: dict[str, int] = {}
    for name in names:
        if name not in value:
            continue
        amount = reader.money(value[name], f"{pointer}/{name}")
        if amount is not None:
            found[name] = amount
    return found if len(found) == len(names) else None


def _rates(reader: _Reader, value: dict[str, Any], pointer: str) -> PriceRates | None:
    money = _money_fields(reader, value, pointer, tuple(name for name, _ in _RATES))
    if money is None:
        return None
    return PriceRates(
        input_micro_per_mtok=money["inputMicroPerMTok"],
        output_micro_per_mtok=money["outputMicroPerMTok"],
        cache_read_micro_per_mtok=money["cacheReadMicroPerMTok"],
        cache_write_micro_per_mtok=money["cacheWriteMicroPerMTok"],
    )


def _tier(reader: _Reader, value: Any, pointer: str) -> PriceTier | None:
    rate_names = frozenset(name for name, _ in _RATES)
    tier = reader.object(
        value,
        pointer,
        required=rate_names | {"abovePromptTokens"},
        allowed=rate_names | {"abovePromptTokens"},
    )
    if tier is None:
        return None
    threshold = (
        reader.integer(tier["abovePromptTokens"], f"{pointer}/abovePromptTokens")
        if "abovePromptTokens" in tier
        else None
    )
    rates = _rates(reader, tier, pointer)
    if threshold is None or rates is None:
        return None
    return PriceTier(
        above_prompt_tokens=threshold,
        input_micro_per_mtok=rates.input_micro_per_mtok,
        output_micro_per_mtok=rates.output_micro_per_mtok,
        cache_read_micro_per_mtok=rates.cache_read_micro_per_mtok,
        cache_write_micro_per_mtok=rates.cache_write_micro_per_mtok,
    )


def _safety_factor(reader: _Reader, raw: Any, pointer: str) -> Fraction | None:
    if isinstance(raw, bool) or not isinstance(raw, int | Decimal):
        reader.error(pointer, "must be a number")
        return None
    if raw < 1:
        reader.error(pointer, "must be at least 1")
        return None
    if raw > MAX_SAFETY_FACTOR:
        reader.error(pointer, f"must be at most {MAX_SAFETY_FACTOR}")
        return None
    if isinstance(raw, Decimal):
        exponent = raw.as_tuple().exponent
        if isinstance(exponent, int) and exponent < -MAX_SAFETY_FACTOR_DECIMALS:
            reader.error(pointer, f"must have at most {MAX_SAFETY_FACTOR_DECIMALS} decimal places")
            return None
    return Fraction(raw)


def _price(reader: _Reader, value: Any, pointer: str) -> PriceEntry | None:
    rate_names = frozenset(name for name, _ in _RATES)
    before = len(reader.errors)
    entry = reader.object(
        value,
        pointer,
        required=rate_names | {"version", "inputSafetyFactor"},
        allowed=rate_names | {"version", "inputSafetyFactor", "tiers"},
    )
    if entry is None:
        return None
    version = reader.text(entry["version"], f"{pointer}/version") if "version" in entry else None
    rates = _rates(reader, entry, pointer)
    factor = (
        _safety_factor(reader, entry["inputSafetyFactor"], f"{pointer}/inputSafetyFactor")
        if "inputSafetyFactor" in entry
        else None
    )
    tiers: list[PriceTier] = []
    raw_tiers = entry.get("tiers", [])
    if not isinstance(raw_tiers, list):
        reader.error(f"{pointer}/tiers", "must be a list")
        raw_tiers = []
    for index, raw_tier in enumerate(raw_tiers):
        tier = _tier(reader, raw_tier, f"{pointer}/tiers/{index}")
        if tier is not None:
            tiers.append(tier)
    if len(reader.errors) != before or version is None or factor is None or rates is None:
        return None
    try:
        return PriceEntry(
            version=version,
            input_safety_factor=factor,
            tiers=tuple(tiers),
            input_micro_per_mtok=rates.input_micro_per_mtok,
            output_micro_per_mtok=rates.output_micro_per_mtok,
            cache_read_micro_per_mtok=rates.cache_read_micro_per_mtok,
            cache_write_micro_per_mtok=rates.cache_write_micro_per_mtok,
        )
    except ValueError as error:
        reader.error(f"{pointer}/tiers", str(error))
        return None


def _account(reader: _Reader, value: Any, pointer: str) -> AccountOverride | None:
    account = reader.object(
        value, pointer, allowed=frozenset({"blocked", "dayMicro", "monthMicro"})
    )
    if account is None:
        return None
    if "blocked" in account:
        if account["blocked"] is not True:
            reader.error(f"{pointer}/blocked", "must be true; leave it out to unblock")
            return None
        if len(account) > 1:
            reader.error(pointer, "a blocked account has no limits of its own")
            return None
        return AccountOverride(blocked=True)
    if not account:
        reader.error(pointer, "names neither a block nor a limit")
        return None
    names = tuple(name for name in ("dayMicro", "monthMicro") if name in account)
    money = _money_fields(reader, account, pointer, names)
    if money is None:
        return None
    return AccountOverride(day_micro=money.get("dayMicro"), month_micro=money.get("monthMicro"))


def _parse(document: Any, reader: _Reader) -> UsageLimits | None:
    root = reader.object(
        document,
        "",
        required=frozenset(
            {"version", "host", "periodAnchorDay", "userDefaults", "hostLimits", "prices"}
        ),
        allowed=_TOP_LEVEL,
    )
    if root is None:
        return None
    if "version" in root and root["version"] != FILE_FORMAT_VERSION:
        reader.error("/version", f"must be {FILE_FORMAT_VERSION}")
    host = reader.text(root["host"], "/host") if "host" in root else None
    anchor: int | None = None
    if "periodAnchorDay" in root:
        anchor = reader.integer(
            root["periodAnchorDay"], "/periodAnchorDay", minimum=1, maximum=MAX_ANCHOR_DAY
        )

    detail_periods: int | None = DEFAULT_DETAIL_PERIODS
    keep_months: int | None = DEFAULT_KEEP_TOTALS_MONTHS
    if "retention" in root:
        retention = reader.object(
            root["retention"],
            "/retention",
            allowed=frozenset({"detailPeriods", "keepTotalsMonths"}),
        )
        if retention is not None:
            if "detailPeriods" in retention:
                detail_periods = reader.integer(
                    retention["detailPeriods"],
                    "/retention/detailPeriods",
                    minimum=DEFAULT_DETAIL_PERIODS,
                    maximum=MAX_RETENTION,
                )
            if "keepTotalsMonths" in retention:
                keep_months = reader.integer(
                    retention["keepTotalsMonths"],
                    "/retention/keepTotalsMonths",
                    minimum=1,
                    maximum=MAX_RETENTION,
                )

    user_names = ("dayMicro", "monthMicro", "overrunAllowanceMicro")
    users: UserLimits | None = None
    if "userDefaults" in root:
        raw = reader.object(
            root["userDefaults"],
            "/userDefaults",
            required=frozenset(user_names),
            allowed=frozenset(user_names),
        )
        if raw is not None:
            money = _money_fields(reader, raw, "/userDefaults", user_names)
            if money is not None:
                users = UserLimits(
                    day_micro=money["dayMicro"],
                    month_micro=money["monthMicro"],
                    overrun_allowance_micro=money["overrunAllowanceMicro"],
                )

    host_names = ("admissionMicro", "hardMicro")
    hosts: HostLimits | None = None
    if "hostLimits" in root:
        raw = reader.object(
            root["hostLimits"],
            "/hostLimits",
            required=frozenset(host_names),
            allowed=frozenset(host_names),
        )
        if raw is not None:
            money = _money_fields(reader, raw, "/hostLimits", host_names)
            if money is not None:
                admission, hard = money["admissionMicro"], money["hardMicro"]
                if admission > hard:
                    reader.error(
                        "/hostLimits/admissionMicro", "must not be above hostLimits.hardMicro"
                    )
                else:
                    hosts = HostLimits(admission_micro=admission, hard_micro=hard)

    accounts: dict[str, AccountOverride] = {}
    if "accounts" in root:
        raw_accounts = reader.object(root["accounts"], "/accounts")
        for sub, value in (raw_accounts or {}).items():
            pointer = f"/accounts/{sub}"
            if not sub.strip():
                reader.error(pointer, "an account needs its sub as the key")
                continue
            account = _account(reader, value, pointer)
            if account is not None:
                accounts[sub] = account

    prices: dict[str, PriceEntry] = {}
    if "prices" in root:
        raw_prices = reader.object(root["prices"], "/prices")
        for model, value in (raw_prices or {}).items():
            pointer = f"/prices/{model}"
            if not model.strip():
                reader.error(pointer, "a price needs its model id as the key")
                continue
            entry = _price(reader, value, pointer)
            if entry is not None:
                prices[model] = entry

    if (
        reader.errors
        or host is None
        or anchor is None
        or detail_periods is None
        or keep_months is None
        or users is None
        or hosts is None
    ):
        return None
    return UsageLimits(
        host=host,
        period_anchor_day=anchor,
        detail_periods=detail_periods,
        keep_totals_months=keep_months,
        user_defaults=users,
        hosts=hosts,
        accounts=MappingProxyType(accounts),
        prices=MappingProxyType(prices),
    )


def parse_usage_limits(text: str) -> UsageLimits | LimitsInvalid:
    """The limits of a file's text, or every reason it is refused."""
    try:
        document = json.loads(
            text,
            object_pairs_hook=_Object,
            parse_float=_decimal,
            parse_constant=_refuse_constant,
        )
    except RecursionError:
        return LimitsInvalid((LimitError("/", "is nested too deeply"),))
    except ValueError as error:
        return LimitsInvalid((LimitError("/", f"is not valid JSON: {error}"),))
    reader = _Reader()
    limits = _parse(document, reader)
    if limits is None:
        if not reader.errors:  # pragma: no cover - every None path records an error
            reader.error("/", "is not a valid limits file")
        return LimitsInvalid(tuple(reader.errors))
    return limits


def _decimal(literal: str) -> Decimal:
    try:
        return Decimal(literal)
    except InvalidOperation:  # an exponent outside what Decimal can hold; not a ValueError
        raise ValueError("a number is out of range") from None


def _refuse_constant(name: str) -> Any:
    raise ValueError(f"{name} is not a number")


__all__ = [
    "DEFAULT_DETAIL_PERIODS",
    "DEFAULT_KEEP_TOTALS_MONTHS",
    "FILE_FORMAT_VERSION",
    "MAX_RETENTION",
    "MAX_SAFETY_FACTOR",
    "MAX_SAFETY_FACTOR_DECIMALS",
    "AccountLimits",
    "AccountOverride",
    "HostLimits",
    "LimitError",
    "LimitsInvalid",
    "UsageLimits",
    "UserLimits",
    "parse_usage_limits",
]
