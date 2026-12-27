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
    "repeatedWord": (
        "STYLE_REPEATED_WORD_RULE_DE",
        "STYLE_REPEATED_SENTENCE_BEGINNING",
        "GERMAN_PARAGRAPH_REPEAT_BEGINNING_RULE",
        "TOO_OFTEN_USED_VERB_DE",
        "TOO_OFTEN_USED_NOUN_DE",
        "TOO_OFTEN_USED_ADJECTIVE_DE",
    ),
    "phrase": ("UNNECESSARY_PHRASES_DE",),
    OTHER: (
        "NON_SIGNIFICANT_VERB_DE",
        "REDUNDANT_MODAL_VERB",
        "SENTENCE_BEGINNING_WITH_CONJUNCTION_DE",
        "SENTENCE_WITH_MAN_DE",
        "SENTENCE_WITH_MODAL_VERB_DE",
        "STYLE_REPEATED_SHORT_SENTENCES",
    ),
}

# The rule of a category that takes a number, with the range LanguageTool gives for it: words,
# per cent of the words, per cent of the sentences, sentences of distance, words in 10,000.
STYLE_THRESHOLDS: Mapping[str, tuple[str, int, int]] = {
    "longSentence": ("TOO_LONG_SENTENCE_DE", 5, 100),
    "fillerWord": ("FILLER_WORDS_DE", 0, 100),
    "passive": ("PASSIVE_SENTENCE_DE", 0, 100),
    "repeatedWord": ("STYLE_REPEATED_WORD_RULE_DE", 0, 5),
    "phrase": ("UNNECESSARY_PHRASES_DE", 0, 100),
}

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


def style_values(rules: Collection[str], thresholds: Mapping[str, object]) -> list[str]:
    """`ruleValues` for the rules asked for. A number outside the range becomes its end; what is
    no number, or belongs to no threshold of this version, is left to LanguageTool."""
    values = []
    for category, (rule, low, high) in STYLE_THRESHOLDS.items():
        value = thresholds.get(category)
        if rule in rules and type(value) is int:
            values.append(f"{rule}:{min(max(value, low), high)}")
    return values


__all__ = ["STYLE_RULES", "STYLE_THRESHOLDS", "style_category", "style_rules", "style_values"]
