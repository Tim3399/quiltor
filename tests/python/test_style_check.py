"""The style run (T-199): LanguageTool's style rules, asked for by name in a run of its own, and
the rule groups an author switches off in the grammar check (T-201)."""

from __future__ import annotations

import contextlib
import json
import os
import tempfile
import threading
import time
import unittest
import urllib.parse
from collections.abc import Callable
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
        # What a check waits for before it is answered, by what it was asked.
        self.before: Callable[[dict[str, str]], object] = lambda asked: None
        # Which checks are answered with a body shorter than its Content-Length says.
        self.cut: Callable[[dict[str, str]], bool] = lambda asked: False
        self.checks: list[dict[str, str]] = []
        self.rule_questions: list[str] = []
        stub = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: object) -> None:
                pass

            def _answer(self, status: int, document: object, cut: bool = False) -> None:
                body = json.dumps(document).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(body) + (50 if cut else 0)))
                self.end_headers()
                self.wfile.write(body)
                self.close_connection = True

            def do_GET(self) -> None:
                stub.rule_questions.append(self.path)
                if stub.rules is None:
                    return self._answer(404, {})
                self._answer(200, {"rules": [{"ruleId": rule} for rule in stub.rules]})

            def do_POST(self) -> None:
                length = int(self.headers["Content-Length"])
                body = self.rfile.read(length).decode()
                asked = dict(urllib.parse.parse_qsl(body, keep_blank_values=True))
                stub.checks.append(asked)
                status = stub.before(asked) or (500 if stub.broken else 200)
                with contextlib.suppress(OSError):  # The other side may have given up.
                    self._answer(int(str(status)), {"matches": stub.wanted(asked)}, stub.cut(asked))

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self._server.server_port}"
        self._thread = threading.Thread(target=self._server.serve_forever)
        self._thread.start()

    def wanted(self, asked: dict[str, str]) -> list[dict]:
        """The matches of the rules asked for. One no rule stands for comes with the words."""
        if "enabledRules" not in asked:
            return self.matches
        rules = asked["enabledRules"].split(",")
        known = set(style_rules([]))
        return [
            found
            for found in self.matches
            if found["rule"]["id"] in rules or (found["rule"]["id"] not in known and rules[1:])
        ]

    def asked(self) -> list[str]:
        """The rules of all checks so far."""
        return [rule for check in self.checks for rule in check["enabledRules"].split(",")]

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
    # Switched off, these leave one request for each section.
    ONE_REQUEST = ("longSentence", "simpleText", "shortSentences")

    def style(self, text: str = "Es war eben so.", off=(), thresholds=None) -> dict:
        return self.manager.check_style("de-DE", text, list(off), thresholds or {})

    def test_only_the_style_rules_are_asked_for(self) -> None:
        self.style()
        self.assertCountEqual(self.stub.asked(), style_rules([]))
        for asked in self.stub.checks:
            self.assertEqual(asked["enabledOnly"], "true")

    def test_a_rule_that_marks_a_whole_sentence_is_asked_for_alone(self) -> None:
        # LanguageTool drops one of two finds that overlap: a repeated word hid the long sentence.
        self.style()
        asked = [asked["enabledRules"] for asked in self.stub.checks]
        self.assertEqual(len(asked), 4)
        alone = {
            "TOO_LONG_SENTENCE_DE",
            "READABILITY_RULE_SIMPLE_DE",
            "STYLE_REPEATED_SHORT_SENTENCES",
        }
        self.assertLess(alone, set(asked))
        self.stub.checks.clear()
        self.stub.matches = [
            match(0, 15, "TOO_LONG_SENTENCE_DE"),
            match(3, 3, "STYLE_REPEATED_WORD_RULE_DE"),
        ]
        off = ["simpleText", "shortSentences"]
        issues = self.style(off=off, thresholds={"longSentence": 25})["issues"]
        self.assertEqual([issue["category"] for issue in issues], ["longSentence", "repeatedWord"])
        self.assertEqual(len(self.stub.checks), 2)
        self.assertIn(
            "TOO_LONG_SENTENCE_DE:25", [asked["ruleValues"] for asked in self.stub.checks]
        )

    def test_the_rule_for_long_sentences_gets_the_level_it_needs(self) -> None:
        # Measured with LanguageTool 6.6: without this level it finds no sentence of any length.
        self.style(off=[name for name in STYLE_RULES if name != "longSentence"])
        (asked,) = self.stub.checks
        self.assertEqual((asked["enabledRules"], asked["level"]), ("TOO_LONG_SENTENCE_DE", "picky"))

    def test_a_rule_without_a_threshold_of_its_own_shows_every_place(self) -> None:
        for category, sent in (
            ("weakVerb", "NON_SIGNIFICANT_VERB_DE:0"),
            ("modalVerb", "SENTENCE_WITH_MODAL_VERB_DE:0"),
            ("indefiniteMan", "SENTENCE_WITH_MAN_DE:0"),
            ("conjunctionBeginning", "SENTENCE_BEGINNING_WITH_CONJUNCTION_DE:0"),
            ("overusedWord", None),
            ("repeatedBeginning", None),
            ("simpleText", None),
            ("shortSentences", None),
        ):
            with self.subTest(category):
                self.style(off=[name for name in STYLE_RULES if name != category])
                self.assertEqual(self.stub.checks[-1].get("ruleValues"), sent)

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
        self.assertCountEqual(
            self.stub.asked(),
            [
                *STYLE_RULES["longSentence"],
                *STYLE_RULES["fillerWord"],
                *STYLE_RULES["phrase"],
                *(rule for category in list(STYLE_RULES)[5:] for rule in STYLE_RULES[category]),
            ],
        )

    def test_with_every_group_off_nothing_is_sent(self) -> None:
        self.assertEqual(self.style(off=STYLE_RULES)["issues"], [])
        self.assertEqual(self.stub.checks, [])

    def test_thresholds_are_sent_within_the_range_of_the_rule(self) -> None:
        self.style(
            off=["phrase", *list(STYLE_RULES)[5:]],
            thresholds={
                "longSentence": 30,
                "fillerWord": 999,
                "passive": -1,
                "repeatedWord": "3",
                "phrase": 4,
                "later": 1,
            },
        )
        self.assertCountEqual(
            [asked["ruleValues"] for asked in self.stub.checks],
            ["TOO_LONG_SENTENCE_DE:30", "FILLER_WORDS_DE:100,PASSIVE_SENTENCE_DE:0"],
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
        self.assertCountEqual(self.stub.asked(), known * 2)
        for asked in self.stub.checks:
            self.assertNotIn("PASSIVE", asked.get("ruleValues", ""))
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
                self.assertCountEqual(self.stub.asked(), style_rules([]))

    def test_a_long_text_goes_in_sections_with_places_in_the_whole(self) -> None:
        first = "😀 " + "a" * (GRAMMAR_SECTION_LIMIT - 10) + ".\n\n"
        self.stub.matches = [match(0, 4, "FILLER_WORDS_DE")]
        issues = self.style(first + "Eben war es so.", off=self.ONE_REQUEST)["issues"]
        self.assertEqual(len(self.stub.checks), 2)
        # The emoji counts twice: places are UTF-16 code units, as the client counts.
        self.assertEqual([issue["from"] for issue in issues], [0, len(first) + 1])

    def pieces(self, *numbers: int) -> str:
        """Sections of the length of a request, each a paragraph that begins with its number."""
        return "\n\n".join(f"{n} " + "a" * (GRAMMAR_SECTION_LIMIT - 10) + "." for n in numbers)

    def test_the_requests_run_side_by_side_and_never_more_than_two(self) -> None:
        together, most, now = threading.Barrier(2, timeout=10), 0, 0
        lock = threading.Lock()

        def before(asked: dict[str, str]) -> None:
            nonlocal most, now
            with lock:
                now += 1
                most = max(most, now)
            together.wait()  # breaks when a request is alone on its way
            time.sleep(0.05)
            with lock:
                now -= 1

        self.stub.before = before
        self.stub.matches = [match(0, 1, "STYLE_REPEATED_WORD_RULE_DE")]
        result = self.style(self.pieces(0, 1), off=["simpleText", "shortSentences"])
        self.assertEqual((len(self.stub.checks), most), (4, 2))
        self.assertEqual(result["paragraphs"], {"checked": 2, "total": 2})
        places = [issue["from"] for issue in result["issues"]]
        self.assertEqual(places, sorted(places))

    def test_a_run_ends_at_its_limit_and_says_how_far_it_came(self) -> None:
        held = threading.Event()
        self.addCleanup(held.set)
        self.stub.matches = [match(0, 1, "FILLER_WORDS_DE")]
        text = "Kurz.\n\n" + self.pieces(1, 2, 3, 4, 5)
        self.stub.before = lambda asked: (
            None if asked["text"][0] in "K1" else held.wait(20) and None
        )
        started = time.monotonic()
        with patch(f"{_LOG}.STYLE_RUN_LIMIT", 1.0):
            result = self.style(text, off=self.ONE_REQUEST)
        self.assertLess(time.monotonic() - started, 5)
        self.assertEqual(result["paragraphs"], {"checked": 2, "total": 6})
        self.assertEqual(len(result["issues"]), 2)
        # Two were on their way, the others are never sent.
        held.set()
        time.sleep(0.3)
        self.assertEqual(len(self.stub.checks), 4)

    def test_the_limit_holds_also_when_a_request_outlasts_its_own(self) -> None:
        # A time-out counts from one piece of an answer to the next; a server can send slowly.
        held = threading.Event()
        self.addCleanup(held.set)

        def slow(_url, _language, text, _parameters, _seconds):
            if text[0] != "1":
                held.wait(20)
            return [match(0, 1, "FILLER_WORDS_DE")]

        started = time.monotonic()
        with (
            patch(f"{_LOG}.STYLE_RUN_LIMIT", 1.0),
            patch.object(self.manager, "_check_section", slow),
        ):
            result = self.style(self.pieces(1, 2, 3), off=self.ONE_REQUEST)
        self.assertLess(time.monotonic() - started, 5)
        self.assertEqual(result["paragraphs"], {"checked": 1, "total": 3})

    def test_a_request_that_fails_costs_only_its_own_part(self) -> None:
        self.stub.before = lambda asked: 500 if asked["text"][0] == "1" else None
        self.stub.matches = [match(0, 1, "FILLER_WORDS_DE")]
        result = self.style(self.pieces(1, 2, 3), off=self.ONE_REQUEST)
        self.assertEqual(result["paragraphs"], {"checked": 2, "total": 3})
        self.assertEqual(len(result["issues"]), 2)
        # Half a look at a paragraph keeps its finds and does not count as checked.
        self.stub.before = lambda asked: 500 if "TOO_LONG" in asked["enabledRules"] else None
        result = self.style("Es war.", off=["simpleText"])
        self.assertEqual(result["paragraphs"], {"checked": 0, "total": 1})
        self.assertEqual(len(result["issues"]), 1)

    def test_an_answer_cut_short_costs_only_its_own_request(self) -> None:
        # IncompleteRead is neither OSError nor ValueError (F-199s2-1).
        self.stub.cut = lambda asked: asked["text"][0] == "1"
        self.stub.matches = [match(0, 1, "FILLER_WORDS_DE")]
        result = self.style(self.pieces(1, 2, 3), off=self.ONE_REQUEST)
        self.assertEqual(result["paragraphs"], {"checked": 2, "total": 3})
        self.assertEqual(len(result["issues"]), 2)

    def test_an_answer_of_an_odd_shape_costs_only_its_own_request(self) -> None:
        original = self.manager._check_section

        def check(url, language, text, parameters, seconds):
            return [1] if text[0] == "1" else original(url, language, text, parameters, seconds)

        self.stub.matches = [match(0, 1, "FILLER_WORDS_DE")]
        with patch.object(self.manager, "_check_section", side_effect=check):
            result = self.style(self.pieces(1, 2, 3), off=self.ONE_REQUEST)
        self.assertEqual(result["paragraphs"], {"checked": 2, "total": 3})

    def test_a_run_that_fails_sends_nothing_more(self) -> None:
        original = self.manager._check_section
        calls = []

        def check(url, language, text, parameters, seconds):
            calls.append(text)
            if len(calls) == 1:
                raise RuntimeError("a defect")
            time.sleep(0.3)
            return original(url, language, text, parameters, seconds)

        with (
            patch.object(self.manager, "_check_section", side_effect=check),
            self.assertRaisesRegex(RuntimeError, "a defect"),
        ):
            self.style(self.pieces(*range(1, 10)), off=self.ONE_REQUEST)
        # The server sees what was sent; the patch is gone by now, so `calls` would not.
        sent = len(self.stub.checks)
        time.sleep(1)
        # At most the two requests that were on their way; the other six are not sent.
        self.assertLessEqual(len(self.stub.checks), sent + 2)
        self.assertLess(len(self.stub.checks), 9)

    def test_the_failed_requests_of_a_run_are_in_the_log(self) -> None:
        self.stub.before = lambda asked: 500 if asked["text"][0] == "1" else None
        with self.assertLogs(_LOG, "WARNING") as logged:
            self.style(self.pieces(1, 2, 3), off=self.ONE_REQUEST)
        self.assertEqual(len(logged.records), 1)
        self.assertIn("1 of the style run's requests", logged.output[0])

    def test_a_paragraph_longer_than_a_request_counts_once_and_only_as_a_whole(self) -> None:
        text = "1 " + "a" * GRAMMAR_SECTION_LIMIT + "\n\n\n\nKurz.\n\n  \n\n"
        self.assertEqual(self.style(text)["paragraphs"], {"checked": 2, "total": 2})
        self.stub.before = lambda asked: 500 if asked["text"][0] == "1" else None
        result = self.style("Kurz.\n\n" + text, off=self.ONE_REQUEST)
        self.assertEqual(result["paragraphs"], {"checked": 2, "total": 3})

    def test_a_run_without_any_answer_by_its_limit_is_unavailable(self) -> None:
        held = threading.Event()
        self.addCleanup(held.set)
        self.stub.before = lambda asked: held.wait(20) and None
        with (
            patch(f"{_LOG}.STYLE_RUN_LIMIT", 0.5),
            self.assertRaises(GrammarUnavailable),
        ):
            self.style()

    def test_a_defect_in_a_request_is_not_taken_for_a_silent_server(self) -> None:
        with (
            patch.object(self.manager, "_check_section", side_effect=RuntimeError("a defect")),
            self.assertRaisesRegex(RuntimeError, "a defect"),
        ):
            self.style()

    def test_a_replaced_run_sends_nothing_more(self) -> None:
        replaced = threading.Event()
        self.stub.before = lambda asked: replaced.set()
        self.manager.check_style(
            "de-DE", self.pieces(1, 2, 3, 4, 5), list(self.ONE_REQUEST), {}, replaced.is_set
        )
        self.assertLessEqual(len(self.stub.checks), 2)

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
