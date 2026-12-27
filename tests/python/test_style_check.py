"""The style run (T-199): LanguageTool's style rules, asked for by name in a run of its own, and
the rule groups an author switches off in the grammar check (T-201)."""

from __future__ import annotations

import json
import os
import tempfile
import threading
import unittest
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.infrastructure.writing_assistance import LanguageToolManager
from quiltor.infrastructure.writing_assistance.languagetool import GRAMMAR_SECTION_LIMIT
from quiltor.modules.writing_assistance.errors import GrammarUnavailable
from quiltor.modules.writing_assistance.grammar.groups import GRAMMAR_GROUPS, categories_of
from quiltor.modules.writing_assistance.grammar.style import (
    STYLE_RULES,
    STYLE_THRESHOLDS,
    style_rules,
)

FIXTURE = Path(__file__).parents[2] / "contracts" / "fixtures" / "writing-style.v1.json"
_LOG = "quiltor.infrastructure.writing_assistance.languagetool"


class StubLanguageTool:
    """Answers `configinfo` with `rules` and `check` with `matches`; keeps what it was asked."""

    def __init__(self) -> None:
        self.rules: list[str] | None = style_rules([])
        self.matches: list[dict] = []
        self.broken = False
        self.checks: list[dict[str, str]] = []
        self.rule_questions: list[str] = []
        stub = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: object) -> None:
                pass

            def _answer(self, status: int, document: object) -> None:
                body = json.dumps(document).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self) -> None:
                stub.rule_questions.append(self.path)
                if stub.rules is None:
                    return self._answer(404, {})
                self._answer(200, {"rules": [{"ruleId": rule} for rule in stub.rules]})

            def do_POST(self) -> None:
                length = int(self.headers["Content-Length"])
                body = self.rfile.read(length).decode()
                stub.checks.append(dict(urllib.parse.parse_qsl(body)))
                self._answer(500 if stub.broken else 200, {"matches": stub.matches})

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self._server.server_port}"
        self._thread = threading.Thread(target=self._server.serve_forever)
        self._thread.start()

    def close(self) -> None:
        self._server.shutdown()
        self._thread.join()
        self._server.server_close()


def match(offset: int, length: int, rule: str, category: str = "") -> dict:
    found = {"id": rule, "category": {"id": category, "name": category.title()}}
    return {"offset": offset, "length": length, "message": rule, "rule": found}


class StubbedTests(unittest.TestCase):
    def setUp(self) -> None:
        self.stub = StubLanguageTool()
        self.addCleanup(self.stub.close)
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        environment = patch.dict(
            os.environ,
            {
                "QUILTOR_LANGUAGETOOL_URL": self.stub.url,
                "QUILTOR_LANGUAGETOOL_EXTERNAL_OPT_IN": "1",
            },
        )
        environment.start()
        self.addCleanup(environment.stop)
        self.manager = LanguageToolManager(Path(temporary.name))
        self.addCleanup(self.manager.close)


class GrammarGroupTests(StubbedTests):
    def groups(self, off: list[object]) -> list[str]:
        self.stub.matches = [
            match(0, 2, "COMMA_RULE", "PUNCTUATION"),
            match(0, 2, "SPELLER", "TYPOS"),
            match(0, 2, "KONGRUENZ", "GRAMMAR"),
            match(0, 2, "DOPPELT", "REDUNDANCY"),
            match(0, 2, "LATER", "A_LATER_CATEGORY"),
        ]
        result = self.manager.check("de-DE", "Es war eben so.", [], off)
        return [issue["ruleId"] for issue in result["issues"]]

    def test_the_groups_are_those_the_client_knows(self) -> None:
        fixture = json.loads(FIXTURE.read_text(encoding="utf-8"))
        self.assertEqual(fixture["grammarGroups"], list(GRAMMAR_GROUPS))

    def test_no_category_stands_in_two_groups(self) -> None:
        names = categories_of(GRAMMAR_GROUPS)
        self.assertEqual(len(names), len(set(names)))

    def test_all_groups_are_on_unless_switched_off(self) -> None:
        everything = ["COMMA_RULE", "SPELLER", "KONGRUENZ", "DOPPELT", "LATER"]
        self.assertEqual(self.groups([]), everything)
        self.assertEqual(self.groups(["dialogue", 7, None]), everything)
        for asked in self.stub.checks:
            self.assertNotIn("disabledCategories", asked)

    def test_a_group_switched_off_is_neither_asked_for_nor_shown(self) -> None:
        # This stub answers with every category all the same, as an older server may.
        for group, left in (
            ("punctuation", ["SPELLER", "KONGRUENZ", "DOPPELT", "LATER"]),
            ("spelling", ["COMMA_RULE", "KONGRUENZ", "DOPPELT", "LATER"]),
            ("style", ["COMMA_RULE", "SPELLER", "KONGRUENZ", "LATER"]),
            # What this version cannot name goes with the grammar group.
            ("grammar", ["COMMA_RULE", "SPELLER", "DOPPELT"]),
        ):
            with self.subTest(group):
                self.assertEqual(self.groups([group]), left)
                self.assertEqual(
                    self.stub.checks[-1]["disabledCategories"].split(","),
                    list(GRAMMAR_GROUPS[group]),
                )

    def test_with_every_group_off_nothing_is_sent(self) -> None:
        self.assertEqual(self.groups(list(GRAMMAR_GROUPS)), [])
        self.assertEqual(self.stub.checks, [])


class StyleRunTests(StubbedTests):
    def style(self, text: str = "Es war eben so.", off=(), thresholds=None) -> dict:
        return self.manager.check_style("de-DE", text, list(off), thresholds or {})

    def test_only_the_style_rules_are_asked_for(self) -> None:
        self.style()
        (asked,) = self.stub.checks
        self.assertEqual(asked["enabledRules"].split(","), style_rules([]))
        self.assertEqual(asked["enabledOnly"], "true")
        self.assertNotIn("ruleValues", asked)

    def test_the_grammar_check_asks_for_no_style_rule(self) -> None:
        self.manager.check("de-DE", "Es war eben so.", [])
        self.assertEqual(self.stub.checks, [{"language": "de-DE", "text": "Es war eben so."}])

    def test_every_rule_comes_back_under_its_category(self) -> None:
        self.stub.matches = [match(0, 2, rule) for rule in [*style_rules([]), "NEW_RULE"]]
        issues = self.style()["issues"]
        found = {issue["ruleId"]: issue["category"] for issue in issues}
        wanted = {rule: category for category, rules in STYLE_RULES.items() for rule in rules}
        self.assertEqual(found, {**wanted, "NEW_RULE": "other"})
        self.assertEqual(len({issue["id"] for issue in issues}), len(issues))

    def test_a_finding_of_both_runs_has_two_ids(self) -> None:
        self.stub.matches = [match(3, 3, "FILLER_WORDS_DE")]
        style, grammar = self.style(), self.manager.check("de-DE", "Es war eben so.", [])
        self.assertNotEqual(style["issues"][0]["id"], grammar["issues"][0]["id"])

    def test_groups_switched_off_are_not_asked_for(self) -> None:
        self.style(off=["passive", "repeatedWord", "a group of a later version", 7])
        self.assertEqual(
            self.stub.checks[0]["enabledRules"].split(","),
            [
                *STYLE_RULES["longSentence"],
                *STYLE_RULES["fillerWord"],
                *STYLE_RULES["phrase"],
                *STYLE_RULES["other"],
            ],
        )

    def test_with_every_group_off_nothing_is_sent(self) -> None:
        self.assertEqual(self.style(off=STYLE_RULES)["issues"], [])
        self.assertEqual(self.stub.checks, [])

    def test_thresholds_are_sent_within_the_range_of_the_rule(self) -> None:
        self.style(
            off=["phrase"],
            thresholds={
                "longSentence": 30,
                "fillerWord": 999,
                "passive": -1,
                "repeatedWord": "3",
                "phrase": 4,
                "later": 1,
            },
        )
        self.assertEqual(
            self.stub.checks[0]["ruleValues"],
            "TOO_LONG_SENTENCE_DE:30,FILLER_WORDS_DE:100,PASSIVE_SENTENCE_DE:0",
        )

    def test_categories_and_ranges_are_those_the_client_knows(self) -> None:
        categories = json.loads(FIXTURE.read_text(encoding="utf-8"))["categories"]
        self.assertEqual([entry["name"] for entry in categories], list(STYLE_RULES))
        self.assertEqual(
            {
                entry["name"]: (entry["threshold"]["min"], entry["threshold"]["max"])
                for entry in categories
                if "threshold" in entry
            },
            {category: (low, high) for category, (_, low, high) in STYLE_THRESHOLDS.items()},
        )

    def test_each_threshold_belongs_to_a_rule_of_its_category(self) -> None:
        for category, (rule, low, high) in STYLE_THRESHOLDS.items():
            with self.subTest(category):
                self.assertIn(rule, STYLE_RULES[category])
                self.assertLess(low, high)

    def test_a_rule_the_server_does_not_know_is_named_in_the_log_and_left_out(self) -> None:
        known = [rule for rule in style_rules([]) if rule != "PASSIVE_SENTENCE_DE"]
        self.stub.rules = known
        self.stub.matches = [match(0, 2, "FILLER_WORDS_DE")]
        with self.assertLogs(_LOG, "WARNING") as log:
            result = self.style(thresholds={"passive": 5})
            self.style()
        self.assertEqual(len(result["issues"]), 1)
        self.assertEqual(self.stub.checks[0]["enabledRules"].split(","), known)
        self.assertNotIn("ruleValues", self.stub.checks[0])
        self.assertEqual(len(log.output), 1)
        self.assertIn("PASSIVE_SENTENCE_DE", log.output[0])
        self.assertNotIn("eben", log.output[0])
        self.assertEqual(self.stub.rule_questions, ["/v2/configinfo?language=de-DE"])

    def test_a_server_that_does_not_name_its_rules_is_asked_for_all(self) -> None:
        for rules in (None, []):
            with self.subTest(rules=rules):
                self.stub.rules = rules
                self.stub.checks.clear()
                self.style()
                self.assertEqual(self.stub.checks[0]["enabledRules"].split(","), style_rules([]))

    def test_a_long_text_goes_in_sections_with_places_in_the_whole(self) -> None:
        first = "😀 " + "a" * (GRAMMAR_SECTION_LIMIT - 10) + ".\n\n"
        self.stub.matches = [match(0, 4, "FILLER_WORDS_DE")]
        issues = self.style(first + "Eben war es so.")["issues"]
        self.assertEqual(len(self.stub.checks), 2)
        # The emoji counts twice: places are UTF-16 code units, as the client counts.
        self.assertEqual([issue["from"] for issue in issues], [0, len(first) + 1])

    def test_a_failing_server_is_unavailable(self) -> None:
        self.stub.broken = True
        with self.assertRaises(GrammarUnavailable):
            self.style()

    def test_the_text_is_held_to_the_limits_of_the_grammar_check(self) -> None:
        for language, text in (("en-US", "text"), ("de-DE", ""), ("de-DE", "x" * 200_001)):
            with self.subTest(language=language, length=len(text)), self.assertRaises(ValueError):
                self.manager.check_style(language, text, [], {})
        self.assertEqual((self.stub.checks, self.stub.rule_questions), ([], []))

    def test_without_the_consent_nothing_is_sent(self) -> None:
        os.environ["QUILTOR_LANGUAGETOOL_EXTERNAL_OPT_IN"] = "0"
        with self.assertRaises(PermissionError):
            self.style()
        self.assertEqual((self.stub.checks, self.stub.rule_questions), ([], []))


if __name__ == "__main__":
    unittest.main()
