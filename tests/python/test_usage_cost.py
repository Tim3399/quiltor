from __future__ import annotations

import unittest
from dataclasses import replace
from fractions import Fraction
from typing import Any

import _isolation  # noqa: F401

from quiltor.modules.assistant.usage_cost import (
    PriceEntry,
    PriceTier,
    UsageTokens,
    call_cost_micro,
    hold_micro,
)

BASE = PriceEntry(
    version="2026-12-a",
    input_micro_per_mtok=3_000_000,
    output_micro_per_mtok=15_000_000,
    cache_read_micro_per_mtok=300_000,
    cache_write_micro_per_mtok=3_750_000,
    input_safety_factor=Fraction("1.2"),
    tiers=(
        PriceTier(
            above_prompt_tokens=200_000,
            input_micro_per_mtok=6_000_000,
            output_micro_per_mtok=22_500_000,
            cache_read_micro_per_mtok=600_000,
            cache_write_micro_per_mtok=7_500_000,
        ),
    ),
)


def priced(**overrides: Any) -> PriceEntry:
    """The base entry with some fields replaced; the entry checks itself again."""
    return replace(BASE, **overrides)


class CallCostTests(unittest.TestCase):
    def test_all_four_classes_are_summed_exactly_and_rounded_up_once(self) -> None:
        tokens = UsageTokens(
            input_tokens=1_234,
            output_tokens=567,
            cache_read_tokens=8_901,
            cache_write_tokens=2_345,
        )
        # 1234*3 + 567*15 + 8901*0.3 + 2345*3.75 = 23671.05 micro-dollars, rounded up once.
        self.assertEqual(call_cost_micro(priced(), tokens), 23_672)

    def test_a_prompt_above_the_threshold_pays_the_tier_for_every_class(self) -> None:
        tokens = UsageTokens(
            input_tokens=150_000,
            output_tokens=1_001,
            cache_read_tokens=40_000,
            cache_write_tokens=20_000,
        )
        # Prompt 210000 > 200000: 150000*6 + 1001*22.5 + 40000*0.6 + 20000*7.5 = 1096522.5.
        self.assertEqual(call_cost_micro(priced(), tokens), 1_096_523)

    def test_a_prompt_at_the_threshold_pays_the_base_rates(self) -> None:
        tokens = UsageTokens(input_tokens=200_000)
        self.assertEqual(call_cost_micro(priced(), tokens), 600_000)
        self.assertEqual(call_cost_micro(priced(), UsageTokens(input_tokens=200_001)), 1_200_006)

    def test_five_tokens_at_ten_cents_per_million_cost_one_micro_dollar(self) -> None:
        entry = priced(
            input_micro_per_mtok=100_000,
            output_micro_per_mtok=100_000,
            cache_read_micro_per_mtok=100_000,
            cache_write_micro_per_mtok=100_000,
            tiers=(),
        )
        self.assertEqual(call_cost_micro(entry, UsageTokens(input_tokens=5)), 1)
        self.assertEqual(call_cost_micro(entry, UsageTokens(output_tokens=5)), 1)
        self.assertEqual(call_cost_micro(entry, UsageTokens()), 0)

    def test_a_free_model_costs_nothing(self) -> None:
        entry = priced(
            input_micro_per_mtok=0,
            output_micro_per_mtok=0,
            cache_read_micro_per_mtok=0,
            cache_write_micro_per_mtok=0,
            tiers=(),
        )
        tokens = UsageTokens(input_tokens=10**9, output_tokens=10**9)
        self.assertEqual(call_cost_micro(entry, tokens), 0)
        self.assertEqual(hold_micro(entry, 10**9, 10**9), 0)


class HoldTests(unittest.TestCase):
    def test_hold_is_safe_input_at_the_input_price_plus_max_tokens_at_the_output_price(
        self,
    ) -> None:
        # 1000 * 1.2 * 3 + 4096 * 15 = 65040.
        self.assertEqual(hold_micro(priced(), 1_000, 4_096), 65_040)

    def test_hold_uses_the_tier_of_the_safe_input(self) -> None:
        # 170000 * 1.2 = 204000 > 200000: 204000*6 + 4096*22.5 = 1316160.
        self.assertEqual(hold_micro(priced(), 170_000, 4_096), 1_316_160)
        # 166667 * 1.2 = 200000.4 is above the threshold, though 166667 is not:
        # 200000.4*6 + 4096*22.5 = 1292162.4, rounded up once.
        self.assertEqual(hold_micro(priced(), 166_667, 4_096), 1_292_163)

    def test_a_decimal_string_factor_stays_exact(self) -> None:
        self.assertEqual(priced(input_safety_factor="1.2").input_safety_factor, Fraction(6, 5))


class PriceEntryTests(unittest.TestCase):
    def test_an_inexact_or_too_small_factor_is_refused(self) -> None:
        with self.assertRaises(ValueError):
            priced(input_safety_factor=1.2)
        with self.assertRaises(ValueError):
            priced(input_safety_factor=Fraction(9, 10))

    def test_negative_or_fractional_prices_and_counts_are_refused(self) -> None:
        with self.assertRaises(ValueError):
            priced(input_micro_per_mtok=-1)
        with self.assertRaises(ValueError):
            priced(output_micro_per_mtok=1.5)
        with self.assertRaises(ValueError):
            UsageTokens(input_tokens=-1)
        with self.assertRaises(ValueError):
            hold_micro(priced(), -1, 10)

    def test_tiers_are_ordered_and_a_repeated_threshold_is_refused(self) -> None:
        tier = {
            "input_micro_per_mtok": 1,
            "output_micro_per_mtok": 1,
            "cache_read_micro_per_mtok": 1,
            "cache_write_micro_per_mtok": 1,
        }
        entry = priced(
            tiers=(
                PriceTier(above_prompt_tokens=500, **tier),
                PriceTier(above_prompt_tokens=100, **tier),
            )
        )
        self.assertEqual([t.above_prompt_tokens for t in entry.tiers], [100, 500])
        with self.assertRaises(ValueError):
            priced(
                tiers=(
                    PriceTier(above_prompt_tokens=100, **tier),
                    PriceTier(above_prompt_tokens=100, **tier),
                )
            )

    def test_an_entry_without_a_version_is_refused(self) -> None:
        with self.assertRaises(ValueError):
            priced(version=" ")


if __name__ == "__main__":
    unittest.main()
