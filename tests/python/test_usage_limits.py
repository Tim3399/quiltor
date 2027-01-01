from __future__ import annotations

import copy
import json
import unittest
from fractions import Fraction
from pathlib import Path
from typing import Any
from unittest import mock

import _isolation  # noqa: F401

from quiltor.modules.assistant import usage_limits
from quiltor.modules.assistant.usage_cost import UsageTokens, call_cost_micro
from quiltor.modules.assistant.usage_limits import (
    AccountLimits,
    HostLimits,
    LimitsInvalid,
    UsageLimits,
    parse_usage_limits,
)
from quiltor.modules.assistant.usage_period import MAX_ANCHOR_DAY
from tests.python.narrowing import present

ROOT = Path(__file__).resolve().parents[2]
EXAMPLE = ROOT / "assistant-limits.example.json"
SCHEMA = ROOT / "contracts/operations/assistant-limits/v1.schema.json"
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

    def test_each_rate_of_the_file_reaches_its_own_field(self) -> None:
        def rates(first: int) -> dict[str, int]:
            names = ("input", "output", "cacheRead", "cacheWrite")
            return {f"{name}MicroPerMTok": first + index for index, name in enumerate(names)}

        price: dict[str, Any] = {"version": "1", "inputSafetyFactor": 1, **rates(1)}
        price["tiers"] = [{"abovePromptTokens": 100, **rates(11)}]
        limits = parse_usage_limits(changed(("prices", "claude-x"), price))
        assert isinstance(limits, UsageLimits), limits
        entry = limits.price_for("claude-x")
        assert entry is not None
        for found, first in ((entry, 1), (entry.tiers[0], 11)):
            self.assertEqual(
                (
                    found.input_micro_per_mtok,
                    found.output_micro_per_mtok,
                    found.cache_read_micro_per_mtok,
                    found.cache_write_micro_per_mtok,
                ),
                (first, first + 1, first + 2, first + 3),
            )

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
        self.assertEqual(sorted(limits.prices), ["claude-haiku-5-5", "claude-sonnet-5-6", "local"])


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

    def test_a_repeated_key_is_refused_wherever_it_stands(self) -> None:
        """JSON readers keep the last value, which would lift the block (F-584s1-2)."""
        source = text(VALID)
        for before, after, pointer in (
            (
                '"accounts": {',
                '"accounts": {"sub-blocked": {"dayMicro": 9}, ',
                "/accounts/sub-blocked",
            ),
            ('"prices": {', '"accounts": {}, "prices": {', "/accounts"),
            ('"prices": {', '"prices": {"local": {}, ', "/prices/local"),
            ('"dayMicro": 500000', '"dayMicro": 1, "dayMicro": 500000', "/userDefaults/dayMicro"),
            ('"hardMicro"', '"hardMicro": 180000001, "hardMicro"', "/hostLimits/hardMicro"),
            ('"detailPeriods"', '"detailPeriods": 3, "detailPeriods"', "/retention/detailPeriods"),
        ):
            with self.subTest(pointer=pointer):
                self.assertEqual(source.count(before), 1)
                result = self.assert_refused(source.replace(before, after), pointer)
                self.assertEqual(
                    [(error.pointer, error.message) for error in result.errors],
                    [(pointer, "is written more than once")],
                )

    def test_deep_nesting_is_refused(self) -> None:
        for source in ("[" * 100_000, '{"host":' * 100_000):
            result = self.assert_refused(source, "/")
            self.assertEqual(result.errors[0].message, "is nested too deeply")

    def test_the_safety_factor_is_bounded_before_it_is_computed(self) -> None:
        """An exponent such as 1e3000000 took seconds and was accepted (F-584s2-6)."""
        pointer = "/prices/claude-x/inputSafetyFactor"
        source = text(VALID)
        for literal in ("1e3000000", "100.1", "101", "1.0000001", "1e-3000000"):
            with (
                self.subTest(literal=literal),
                mock.patch.object(usage_limits, "Fraction", side_effect=AssertionError("computed")),
            ):
                # The local model's factor 1 is an int, and stays out of this file.
                document = json.loads(source)
                del document["prices"]["local"]
                raw = text(document).replace(
                    '"inputSafetyFactor": 1.2', f'"inputSafetyFactor": {literal}'
                )
                self.assert_refused(raw, pointer)
        self.assert_refused(
            source.replace('"inputSafetyFactor": 1.2', f'"inputSafetyFactor": 1e{"9" * 30}'), "/"
        )
        for literal, factor in (("100", Fraction(100)), ("1.000001", Fraction(1000001, 1000000))):
            limits = parse_usage_limits(
                source.replace('"inputSafetyFactor": 1.2', f'"inputSafetyFactor": {literal}')
            )
            assert isinstance(limits, UsageLimits), limits
            self.assertEqual(present(limits.price_for("claude-x")).input_safety_factor, factor)

    def test_retention_is_bounded(self) -> None:
        """A value outside the calendar made every fold fail (F-584s2-5)."""
        for name in ("detailPeriods", "keepTotalsMonths"):
            with self.subTest(name=name):
                self.assert_refused(changed(("retention", name), 1201), f"/retention/{name}")
                self.assertIsInstance(
                    parse_usage_limits(changed(("retention", name), 1200)), UsageLimits
                )

    def test_the_contract_schema_names_the_same_bounds(self) -> None:
        schema = json.loads(SCHEMA.read_text(encoding="utf-8"))["properties"]
        retention = schema["retention"]["properties"]
        self.assertEqual(retention["detailPeriods"]["maximum"], usage_limits.MAX_RETENTION)
        self.assertEqual(retention["keepTotalsMonths"]["maximum"], usage_limits.MAX_RETENTION)
        self.assertEqual(schema["periodAnchorDay"]["maximum"], MAX_ANCHOR_DAY)
        price = schema["prices"]["additionalProperties"]["properties"]
        self.assertEqual(price["inputSafetyFactor"]["maximum"], usage_limits.MAX_SAFETY_FACTOR)


if __name__ == "__main__":
    unittest.main()
