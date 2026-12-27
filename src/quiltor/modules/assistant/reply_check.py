"""What becomes of one model reply before the assistant uses it: the list limit of an extraction
part and the check against the schema the reply was asked to follow."""

from __future__ import annotations

import logging
from collections import Counter
from typing import Any

from quiltor.modules.assistant.ports import InferenceValidationError
from quiltor.modules.assistant.schema_check import (
    check,
    drop_invalid_proposals,
    drop_repeated_strings,
    drop_unknown_fields,
    field_names,
)

LOGGER = logging.getLogger(__name__)


def part_limit(payload: dict[str, Any]) -> int | None:
    """How many proposals the reply may list, or None when it answers no extraction part."""

    limit = getattr(payload.get("response_format"), "trim_proposals", None)
    return limit if isinstance(limit, int) else None


def trimmed_reply(payload: dict[str, Any], result: dict[str, Any]) -> tuple[dict[str, Any], int]:
    """``result`` with at most the proposals its part may list, and how many went.

    Not every reply holds maxItems: a part wrote more proposals than allowed and failed the check
    (T-369; WebLLM then, behind a tempId its grammar never closed, T-585). What fits is kept, the
    rest is dropped and counted (T-390)."""

    limit = part_limit(payload)
    proposals = result.get("proposals")
    if limit is None or not isinstance(proposals, list) or len(proposals) <= limit:
        return result, 0
    return {**result, "proposals": proposals[:limit]}, len(proposals) - limit


def _log_extra_fields(extra: list[str], schema: dict[str, Any]) -> None:
    """One line for the fields that were dropped: without one, a proposal may say something else
    than the model meant, a ``moment`` in place of the ``momentId`` (F-414-1). The model chose
    these names, so only those the schema uses elsewhere are written out; any other may be a
    piece of the author's text."""

    known = field_names(schema)
    counts = Counter(name if name in known else "(other)" for name in extra)
    listed = ", ".join(f"{name} x{count}" for name, count in sorted(counts.items()))
    LOGGER.warning("assistant: dropped extra fields: %s", listed)


def checked_reply(payload: dict[str, Any], result: dict[str, Any]) -> dict[str, Any]:
    """``result`` as its schema allows it, or an InferenceValidationError."""

    # Every engine is checked against the original schema: the json_object fallback
    # works on a copy, so the payload here still carries it. The full schema is the
    # check_schema json_schema_format attached; the wire form lacks lengths and
    # uniqueness, so it is only the fallback for a format built by hand.
    response_format = payload.get("response_format") or {}
    schema = getattr(response_format, "check_schema", None)
    if schema is None:
        schema = (response_format.get("json_schema") or {}).get("schema")
    if not isinstance(schema, dict):
        return result
    result = drop_repeated_strings(result, schema)
    # Only an extraction part is repaired; chat and planner replies fail as a whole.
    extraction = part_limit(payload) is not None
    original = result.get("proposals")
    extra: list[str] = []
    if extraction:
        result = drop_unknown_fields(result, schema, dropped=extra)
    violations = check(result, schema)
    if violations and extraction and isinstance(original, list):
        # One broken proposal costs itself and what hangs on it, not the part (T-414).
        result, dropped = drop_invalid_proposals(result, violations, original)
        if dropped:
            LOGGER.warning("assistant: dropped invalid proposals: %s", ", ".join(map(str, dropped)))
            violations = check(result, schema)
    if extra:
        _log_extra_fields(extra, schema)
    if violations:
        raise InferenceValidationError(f"schema: {violations[0]}")
    return result
