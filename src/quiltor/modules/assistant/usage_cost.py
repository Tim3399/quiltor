"""Price entries and the cost of one model call, in whole micro-dollars (T-584).

Pure functions, no I/O. All arithmetic is exact: integer token counts times integer prices
per million tokens, plus a `Fraction` safety factor; a call is rounded up once, at the end,
to the next micro-dollar. A call is therefore never cheaper than the provider bills it.

A price entry may carry tiers: above a prompt size (input plus cache-read plus cache-write
tokens) other per-million prices apply to every token class of that call, as with the
long-context prices of some models. The highest threshold the prompt exceeds wins.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from fractions import Fraction

#: Prices are given per million tokens.
TOKENS_PER_PRICE_UNIT = 1_000_000


def _require_count(name: str, value: object) -> None:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ValueError(f"{name} must be a non-negative integer.")


@dataclass(frozen=True)
class UsageTokens:
    """The four token classes of one call, as the provider reports them.

    A cache class the provider does not report separately is None (NULL in the ledger): its
    tokens are then part of `input_tokens`, and it adds nothing to the cost.
    """

    input_tokens: int = 0
    output_tokens: int = 0
    cache_read_tokens: int | None = 0
    cache_write_tokens: int | None = 0

    def __post_init__(self) -> None:
        for name in ("input_tokens", "output_tokens"):
            _require_count(name, getattr(self, name))
        for name in ("cache_read_tokens", "cache_write_tokens"):
            if getattr(self, name) is not None:
                _require_count(name, getattr(self, name))

    @property
    def cache_read(self) -> int:
        return self.cache_read_tokens or 0

    @property
    def cache_write(self) -> int:
        return self.cache_write_tokens or 0

    @property
    def prompt_tokens(self) -> int:
        """The prompt size a tier threshold is compared with."""
        return self.input_tokens + self.cache_read + self.cache_write


@dataclass(frozen=True, kw_only=True)
class PriceRates:
    """Prices of the four token classes, in micro-dollars per million tokens."""

    input_micro_per_mtok: int
    output_micro_per_mtok: int
    cache_read_micro_per_mtok: int
    cache_write_micro_per_mtok: int

    def __post_init__(self) -> None:
        for name in (
            "input_micro_per_mtok",
            "output_micro_per_mtok",
            "cache_read_micro_per_mtok",
            "cache_write_micro_per_mtok",
        ):
            _require_count(name, getattr(self, name))


@dataclass(frozen=True, kw_only=True)
class PriceTier(PriceRates):
    """Rates for every call whose prompt is larger than `above_prompt_tokens`."""

    above_prompt_tokens: int

    def __post_init__(self) -> None:
        super().__post_init__()
        _require_count("above_prompt_tokens", self.above_prompt_tokens)


@dataclass(frozen=True, kw_only=True)
class PriceEntry(PriceRates):
    """The price of one model: its version, base rates, input safety factor and tiers.

    `input_safety_factor` multiplies the estimated input tokens of a hold; it is kept as a
    `Fraction`, so `Fraction("1.2")` (or a decimal string such as `"1.2"`) stays exact.
    """

    version: str
    input_safety_factor: Fraction = field(default_factory=lambda: Fraction(1))
    tiers: tuple[PriceTier, ...] = ()

    def __post_init__(self) -> None:
        super().__post_init__()
        if not isinstance(self.version, str) or not self.version.strip():
            raise ValueError("version must be a non-empty string.")
        factor = self.input_safety_factor
        if isinstance(factor, (bool, float)):
            raise ValueError("input_safety_factor must be exact: a Fraction, an int or a string.")
        factor = Fraction(factor)
        if factor < 1:
            raise ValueError("input_safety_factor must be at least 1.")
        object.__setattr__(self, "input_safety_factor", factor)
        tiers = tuple(self.tiers)
        thresholds = [tier.above_prompt_tokens for tier in tiers]
        if len(set(thresholds)) != len(thresholds):
            raise ValueError("Two tiers have the same threshold.")
        object.__setattr__(
            self, "tiers", tuple(sorted(tiers, key=lambda tier: tier.above_prompt_tokens))
        )

    def rates_for(self, prompt_tokens: int | Fraction) -> PriceRates:
        """The rates of a call with this prompt size: the highest tier it exceeds, or the base."""
        chosen: PriceRates = self
        for tier in self.tiers:
            if prompt_tokens > tier.above_prompt_tokens:
                chosen = tier
        return chosen


def _round_up_micro(scaled: Fraction | int) -> int:
    """Micro-dollars of an amount given in micro-dollars times TOKENS_PER_PRICE_UNIT, rounded up."""
    value = Fraction(scaled) / TOKENS_PER_PRICE_UNIT
    return -((-value.numerator) // value.denominator)


def call_cost_micro(entry: PriceEntry, tokens: UsageTokens) -> int:
    """The cost of a call with known usage: the four classes summed exactly, rounded up once."""
    rates = entry.rates_for(tokens.prompt_tokens)
    scaled = (
        tokens.input_tokens * rates.input_micro_per_mtok
        + tokens.output_tokens * rates.output_micro_per_mtok
        + tokens.cache_read * rates.cache_read_micro_per_mtok
        + tokens.cache_write * rates.cache_write_micro_per_mtok
    )
    return _round_up_micro(scaled)


def hold_micro(entry: PriceEntry, estimated_input_tokens: int, max_tokens: int) -> int:
    """The worst case reserved before a call.

    The estimated input times the safety factor at the input price, plus `max_tokens` at the
    output price; the tier is chosen by the estimated input times the safety factor.
    """
    _require_count("estimated_input_tokens", estimated_input_tokens)
    _require_count("max_tokens", max_tokens)
    safe_input = estimated_input_tokens * entry.input_safety_factor
    rates = entry.rates_for(safe_input)
    scaled = safe_input * rates.input_micro_per_mtok + max_tokens * rates.output_micro_per_mtok
    return _round_up_micro(scaled)


__all__ = [
    "TOKENS_PER_PRICE_UNIT",
    "PriceEntry",
    "PriceRates",
    "PriceTier",
    "UsageTokens",
    "call_cost_micro",
    "hold_micro",
]
