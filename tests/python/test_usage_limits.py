from __future__ import annotations

import copy
import json
import unittest
from fractions import Fraction
from pathlib import Path
from typing import Any

import _isolation  # noqa: F401

from quiltor.modules.assistant.usage_cost import UsageTokens, call_cost_micro
from quiltor.modules.assistant.usage_limits import (
    AccountLimits,
    HostLimits,
    LimitsInvalid,
    UsageLimits,
    parse_usage_limits,
)

ROOT = Path(__file__).resolve().parents[2]
EXAMPLE = ROOT / "assistant-limits.example.json"
FIXTURE = ROOT / "contracts/fixtures/operations/assistant-limits.v1.json"

VALID: dict[str, Any] = {
    "version": 1,
    "host": "host-a",
    "periodAnchorDay": 4,
    "retention": {"detailPeriods": 2, "keepTotalsMonths": 13},
    "userDefaults": {"dayMicro": 500000, "monthMicro": 5000000, "overrunAllowanceMicro": 50000},
    "hostLimits": {"admissionMicro": 170000000, "hardMicro": 180000000},
    "accounts": {
        "sub-blocked": {"blocked": True},
        "sub-big": {"monthMicro": 20000000},
    },
    "prices": {
        "local": {
            "version": "local-1",
            "inputMicroPerMTok": 0,
            "outputMicroPerMTok": 0,
            "cacheReadMicroPerMTok": 0,
            "cacheWriteMicroPerMTok": 0,
            "inputSafetyFactor": 1,
        },
        "claude-x": {
            "version": "2026-12",
            "inputMicroPerMTok": 1000000,
            "outputMicroPerMTok": 5000000,
            "cacheReadMicroPerMTok": 100000,
            "cacheWriteMicroPerMTok": 1250000,
            "inputSafetyFactor": 1.2,
            "tiers": [
                {
                    "abovePromptTokens": 200000,
                    "inputMicroPerMTok": 5000000,
                    "outputMicroPerMTok": 25000000,
                    "cacheReadMicroPerMTok": 500000,
                    "cacheWriteMicroPerMTok": 6250000,
                }
            ],
        },
    },
}


def text(document: Any) -> str:
    return json.dumps(document)


def changed(path: tuple[str, ...], value: Any) -> str:
    document = copy.deepcopy(VALID)
    target: Any = document
    for key in path[:-1]:
        target = target[key]
    target[path[-1]] = value
    return text(document)


def without(*keys: str) -> str:
    document = copy.deepcopy(VALID)
    for key in keys:
        del document[key]
    return text(document)


class ValidFileTests(unittest.TestCase):
    def test_a_valid_file_gives_every_lookup(self) -> None:
        limits = parse_usage_limits(text(VALID))
        assert isinstance(limits, UsageLimits), limits
        self.assertEqual(limits.host, "host-a")
        self.assertEqual(limits.period_anchor_day, 4)
        self.assertEqual((limits.detail_periods, limits.keep_totals_months), (2, 13))
        self.assertEqual(limits.host_limits(), HostLimits(170000000, 180000000))
        self.assertEqual(
            limits.limits_for("sub-anyone"), AccountLimits(False, 500000, 5000000, 50000)
        )
        self.assertEqual(
            limits.limits_for("sub-big"), AccountLimits(False, 500000, 20000000, 50000)
        )
        self.assertTrue(limits.limits_for("sub-blocked").blocked)
        self.assertIsNone(limits.price_for("unknown-model"))

    def test_prices_become_part_a_price_entries_exactly(self) -> None:
        limits = parse_usage_limits(text(VALID))
        assert isinstance(limits, UsageLimits)
        entry = limits.price_for("claude-x")
        assert entry is not None
        self.assertEqual(entry.version, "2026-12")
        self.assertEqual(entry.input_safety_factor, Fraction(6, 5))
        self.assertEqual([tier.above_prompt_tokens for tier in entry.tiers], [200000])
        self.assertEqual(call_cost_micro(entry, UsageTokens(input_tokens=200001)), 1000005)
        local = limits.price_for("local")
        assert local is not None
        self.assertEqual(call_cost_micro(local, UsageTokens(input_tokens=10**6)), 0)

    def test_retention_and_accounts_are_optional(self) -> None:
        limits = parse_usage_limits(without("retention", "accounts"))
        assert isinstance(limits, UsageLimits), limits
        self.assertEqual((limits.detail_periods, limits.keep_totals_months), (2, 13))
        self.assertEqual(dict(limits.accounts), {})

    def test_the_result_cannot_be_changed(self) -> None:
        limits = parse_usage_limits(text(VALID))
        assert isinstance(limits, UsageLimits)
        prices: Any = limits.prices
        with self.assertRaises(TypeError):
            prices["new"] = prices["local"]

    def test_the_shipped_example_is_the_contract_fixture_and_valid(self) -> None:
        example = EXAMPLE.read_text(encoding="utf-8")
        self.assertEqual(json.loads(example), json.loads(FIXTURE.read_text(encoding="utf-8")))
        limits = parse_usage_limits(example)
        assert isinstance(limits, UsageLimits), limits
        self.assertEqual(limits.period_anchor_day, 4)
        self.assertEqual(
            limits.limits_for("sub-anyone"), AccountLimits(False, 500000, 5000000, 50000)
        )
        self.assertEqual(limits.host_limits().hard_micro, 180000000)
        self.assertLess(limits.host_limits().admission_micro, 180000000)
        self.assertEqual(sorted(limits.prices), ["local"])


class InvalidFileTests(unittest.TestCase):
    def assert_refused(self, raw: str, pointer: str) -> LimitsInvalid:
        result = parse_usage_limits(raw)
        assert isinstance(result, LimitsInvalid), result
        self.assertIn(pointer, [error.pointer for error in result.errors], result.errors)
        return result

    def test_anchor_day_zero_and_twenty_nine_are_refused(self) -> None:
        self.assert_refused(changed(("periodAnchorDay",), 0), "/periodAnchorDay")
        self.assert_refused(changed(("periodAnchorDay",), 29), "/periodAnchorDay")
        for day in (1, 28):
            self.assertIsInstance(
                parse_usage_limits(changed(("periodAnchorDay",), day)), UsageLimits
            )

    def test_negative_money_is_refused(self) -> None:
        self.assert_refused(changed(("userDefaults", "dayMicro"), -1), "/userDefaults/dayMicro")
        self.assert_refused(
            changed(("accounts", "sub-big", "monthMicro"), -5), "/accounts/sub-big/monthMicro"
        )

    def test_money_with_a_decimal_point_is_refused(self) -> None:
        for raw in ("500000.0", "5e5", "0.5"):
            document = text(VALID).replace('"dayMicro": 500000', f'"dayMicro": {raw}')
            self.assert_refused(document, "/userDefaults/dayMicro")
        self.assert_refused(
            changed(("prices", "local", "outputMicroPerMTok"), 0.5),
            "/prices/local/outputMicroPerMTok",
        )

    def test_admission_above_hard_is_refused(self) -> None:
        self.assert_refused(
            changed(("hostLimits", "admissionMicro"), 180000001), "/hostLimits/admissionMicro"
        )

    def test_an_unknown_top_level_key_is_refused(self) -> None:
        self.assert_refused(changed(("dayLimit",), 1), "/dayLimit")

    def test_a_price_with_an_invalid_tier_is_refused(self) -> None:
        tier = VALID["prices"]["claude-x"]["tiers"][0]
        self.assert_refused(
            changed(("prices", "claude-x", "tiers"), [{**tier, "abovePromptTokens": -1}]),
            "/prices/claude-x/tiers/0/abovePromptTokens",
        )
        missing = {key: value for key, value in tier.items() if key != "outputMicroPerMTok"}
        self.assert_refused(
            changed(("prices", "claude-x", "tiers"), [missing]),
            "/prices/claude-x/tiers/0/outputMicroPerMTok",
        )
        self.assert_refused(
            changed(("prices", "claude-x", "tiers"), [tier, tier]), "/prices/claude-x/tiers"
        )

    def test_a_missing_price_section_is_refused(self) -> None:
        self.assert_refused(without("prices"), "/prices")

    def test_an_empty_price_section_is_valid_and_prices_nothing(self) -> None:
        limits = parse_usage_limits(changed(("prices",), {}))
        assert isinstance(limits, UsageLimits), limits
        self.assertIsNone(limits.price_for("local"))

    def test_every_error_is_reported_and_there_is_no_partial_result(self) -> None:
        document = copy.deepcopy(VALID)
        document["periodAnchorDay"] = 0
        document["userDefaults"]["monthMicro"] = -1
        document["prices"]["local"]["inputSafetyFactor"] = 0.5
        result = self.assert_refused(text(document), "/periodAnchorDay")
        self.assertEqual(
            {error.pointer for error in result.errors},
            {"/periodAnchorDay", "/userDefaults/monthMicro", "/prices/local/inputSafetyFactor"},
        )

    def test_other_refusals(self) -> None:
        self.assert_refused("{", "/")
        self.assert_refused("[]", "/")
        self.assert_refused('{"version": NaN}', "/")
        self.assert_refused(changed(("version",), 2), "/version")
        self.assert_refused(changed(("host",), " "), "/host")
        self.assert_refused(changed(("retention", "detailPeriods"), 1), "/retention/detailPeriods")
        self.assert_refused(
            changed(("accounts", "sub-x"), {"blocked": False}), "/accounts/sub-x/blocked"
        )
        self.assert_refused(
            changed(("accounts", "sub-x"), {"blocked": True, "dayMicro": 1}), "/accounts/sub-x"
        )
        self.assert_refused(changed(("accounts", "sub-x"), {}), "/accounts/sub-x")
        self.assert_refused(
            changed(("prices", "local", "inputSafetyFactor"), True),
            "/prices/local/inputSafetyFactor",
        )
        self.assert_refused(without("userDefaults"), "/userDefaults")


if __name__ == "__main__":
    unittest.main()
