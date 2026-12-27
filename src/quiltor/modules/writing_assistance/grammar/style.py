"""Which LanguageTool rules make up a style run, and what Quiltor calls their findings.

LanguageTool keeps its style rules off unless each is asked for by name (`enabledRules`). This
table is the one place that names them. The categories are part of the answer the client reads
(`packages/client/src/modules/manuscript/writingStyle.ts`).
"""

from __future__ import annotations

from collections.abc import Collection, Mapping

OTHER = "other"

STYLE_RULES: Mapping[str, tuple[str, ...]] = {
    "longSentence": ("TOO_LONG_SENTENCE_DE",),
    "fillerWord": ("FILLER_WORDS_DE",),
    "passive": ("PASSIVE_SENTENCE_DE",),
    # GERMAN_WORD_REPEAT_BEGINNING_RULE is missing on purpose: the grammar run reports it.
    "repeatedWord": ("STYLE_REPEATED_WORD_RULE_DE",),
    "phrase": ("UNNECESSARY_PHRASES_DE",),
    "repeatedBeginning": (
        "STYLE_REPEATED_SENTENCE_BEGINNING",
        "GERMAN_PARAGRAPH_REPEAT_BEGINNING_RULE",
    ),
    "overusedWord": (
        "TOO_OFTEN_USED_VERB_DE",
        "TOO_OFTEN_USED_NOUN_DE",
        "TOO_OFTEN_USED_ADJECTIVE_DE",
    ),
    "weakVerb": ("NON_SIGNIFICANT_VERB_DE",),
    "modalVerb": ("SENTENCE_WITH_MODAL_VERB_DE", "REDUNDANT_MODAL_VERB"),
    "indefiniteMan": ("SENTENCE_WITH_MAN_DE",),
    "conjunctionBeginning": ("SENTENCE_BEGINNING_WITH_CONJUNCTION_DE",),
    "simpleText": ("READABILITY_RULE_SIMPLE_DE",),
    OTHER: ("STYLE_REPEATED_SHORT_SENTENCES",),
}

# LanguageTool runs its rule for long sentences on this level only, also when the rule is asked
# for by name. The other rules of the table answer the same on both levels.
STYLE_LEVEL = "picky"

# The rule of a category that takes a number, with the range LanguageTool gives for it: words,
# per cent of the words, per cent of the sentences, sentences of distance, words in 10,000.
STYLE_THRESHOLDS: Mapping[str, tuple[str, int, int]] = {
    "longSentence": ("TOO_LONG_SENTENCE_DE", 5, 100),
    "fillerWord": ("FILLER_WORDS_DE", 0, 100),
    "passive": ("PASSIVE_SENTENCE_DE", 0, 100),
    "repeatedWord": ("STYLE_REPEATED_WORD_RULE_DE", 0, 5),
    "phrase": ("UNNECESSARY_PHRASES_DE", 0, 100),
}

# These rules stay silent until their finds pass a share of the text that prose hardly reaches.
# Whoever switches one on wants to see every place.
_EVERY_PLACE = (
    "NON_SIGNIFICANT_VERB_DE",
    "SENTENCE_WITH_MODAL_VERB_DE",
    "SENTENCE_WITH_MAN_DE",
    "SENTENCE_BEGINNING_WITH_CONJUNCTION_DE",
)

# LanguageTool gives only one of two finds that overlap. These mark a whole sentence or paragraph,
# so any word in it would hide them, or they would hide the word.
_WIDE = ("TOO_LONG_SENTENCE_DE", "READABILITY_RULE_SIMPLE_DE")

_CATEGORIES = {rule: category for category, rules in STYLE_RULES.items() for rule in rules}


def style_category(rule: str) -> str:
    return _CATEGORIES.get(rule, OTHER)


def style_rules(groups_off: Collection[object]) -> list[str]:
    """The rules to ask for; a group this version does not know switches nothing off."""
    return [
        rule
        for category, rules in STYLE_RULES.items()
        if category not in groups_off
        for rule in rules
    ]


def style_requests(rules: Collection[str]) -> list[list[str]]:
    """The rules in the requests they are asked for with: a wide one alone, the others together."""
    together = [rule for rule in rules if rule not in _WIDE]
    return [*([rule] for rule in _WIDE if rule in rules), *([together] if together else [])]


def style_values(rules: Collection[str], thresholds: Mapping[str, object]) -> list[str]:
    """`ruleValues` for the rules asked for. A number outside the range becomes its end; what is
    no number, or belongs to no threshold of this version, is left to LanguageTool."""
    values = [f"{rule}:0" for rule in _EVERY_PLACE if rule in rules]
    for category, (rule, low, high) in STYLE_THRESHOLDS.items():
        value = thresholds.get(category)
        if rule in rules and type(value) is int:
            values.append(f"{rule}:{min(max(value, low), high)}")
    return values


__all__ = [
    "STYLE_LEVEL",
    "STYLE_RULES",
    "STYLE_THRESHOLDS",
    "style_category",
    "style_requests",
    "style_rules",
    "style_values",
]
