"""The groups of rules an author can switch off in the grammar check.

LanguageTool sorts its rules into categories. This table is the one place that says which of
them make up a group; a category it does not name belongs to the grammar group, so a rule of a
later LanguageTool is shown rather than lost.
"""

from __future__ import annotations

from collections.abc import Collection, Mapping

GRAMMAR = "grammar"

GRAMMAR_GROUPS: Mapping[str, tuple[str, ...]] = {
    GRAMMAR: ("GRAMMAR", "CONFUSED_WORDS", "SEMANTICS", "IDIOMS", "MISC", "AI_RULES"),
    "spelling": (
        "TYPOS",
        "CASING",
        "COMPOUNDING",
        "EMPFOHLENE_RECHTSCHREIBUNG",
        "MULTITOKEN_SPELLING",
        "PROPER_NOUNS",
    ),
    "punctuation": ("PUNCTUATION", "HILFESTELLUNG_KOMMASETZUNG", "TYPOGRAPHY"),
    "style": (
        "STYLE",
        "COLLOQUIALISMS",
        "CREATIVE_WRITING",
        "GENDER_NEUTRALITY",
        "REDUNDANCY",
    ),
}

_GROUPS = {category: group for group, names in GRAMMAR_GROUPS.items() for category in names}


def grammar_group(category: str) -> str:
    return _GROUPS.get(category, GRAMMAR)


def categories_of(groups: Collection[object]) -> list[str]:
    """LanguageTool's categories of these groups; an unknown group has none."""
    return [name for group, names in GRAMMAR_GROUPS.items() if group in groups for name in names]


__all__ = ["GRAMMAR_GROUPS", "categories_of", "grammar_group"]
