"""Dependency-free check of a model reply against the schema it was asked to follow.

Constrained decoding is a property of the engine, not of the contract: a provider in the
``json_object`` fallback, a relayed client engine or a sidecar may return anything. Every
reply is therefore checked here, against the original schema, before any hand-written
check behind it sees the data.

Exactly the keywords the assistant schemas use are understood. Any other keyword raises
:class:`UnsupportedSchemaKeyword`, so a schema that grows a new keyword fails loudly
instead of being checked only in part.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from typing import Any

KEYWORDS = frozenset(
    {
        "type",
        "properties",
        "required",
        "additionalProperties",
        "enum",
        "pattern",
        "anyOf",
        "items",
        "minItems",
        "maxItems",
        "uniqueItems",
        "minLength",
        "maxLength",
        "minimum",
        "maximum",
    }
)

# A temporary id. A grammar engine turns the pattern into the whole content of the JSON string,
# so it must not match a quote, a backslash or a control character: with ``.*`` the string never
# had to end, and everything behind the first tempId was generated unconstrained (T-585).
TEMP_ID_PATTERN = r'^new:[^"\\\x00-\x1f]*$'

# The only patterns the assistant schemas contain. A new one must be added here on purpose,
# so that nobody hands an untrusted or catastrophic expression to `re` by accident.
PATTERNS: dict[str, re.Pattern[str]] = {TEMP_ID_PATTERN: re.compile(TEMP_ID_PATTERN)}

MAX_DEPTH = 64

_TYPES = frozenset({"object", "array", "string", "integer", "number", "boolean", "null"})


class UnsupportedSchemaKeyword(ValueError):
    """The schema uses something this checker does not understand."""


@dataclass(frozen=True)
class Violation:
    path: str
    keyword: str

    def __str__(self) -> str:
        return f"{self.path} {self.keyword}"


def check(value: Any, schema: dict[str, Any]) -> list[Violation]:
    """Return every violation of ``schema`` by ``value``; an empty list means valid."""

    _check_schema(schema, "#", 0)
    violations: list[Violation] = []
    try:
        _check(value, schema, "$", 0, violations)
    except RecursionError:
        violations.append(Violation("$", "depth"))
    return violations


def drop_repeated_strings(value: Any, schema: dict[str, Any], depth: int = 0) -> Any:
    """``value`` with repeated strings removed from every ``uniqueItems`` array of strings.

    uniqueItems never goes over the wire (lac-schema-v1), so a grammar-bound engine may repeat
    an item: llama.cpp cited the same id five times in a long chapter (T-363). A repeated
    string carries nothing the first one does not, so it is dropped rather than failing the
    reply. Repeated objects stay and are still a violation.
    """

    if depth > MAX_DEPTH or not isinstance(schema, dict):
        return value
    for branch in schema.get("anyOf") or []:
        if _discriminator_matches(value, branch):
            return drop_repeated_strings(value, branch, depth + 1)
    if isinstance(value, list):
        items = schema.get("items")
        if schema.get("uniqueItems") is True and all(isinstance(item, str) for item in value):
            return list(dict.fromkeys(value))
        if isinstance(items, dict):
            return [drop_repeated_strings(item, items, depth + 1) for item in value]
        return value
    if isinstance(value, dict):
        properties = schema.get("properties") or {}
        return {
            name: drop_repeated_strings(item, properties[name], depth + 1)
            if name in properties
            else item
            for name, item in value.items()
        }
    return value


def drop_unknown_fields(
    value: Any, schema: dict[str, Any], depth: int = 0, *, dropped: list[str] | None = None
) -> Any:
    """``value`` without the fields an ``additionalProperties: false`` object does not name.

    A model in WebLLM added ``tempId`` to every create_relationship of a part (behind an earlier
    tempId its grammar held nothing, T-585), and the whole job was lost to one extra key (T-414).
    A field the schema does not know carries nothing the server reads, so it is dropped before
    the check. Branches of an ``anyOf`` are
    only entered through their discriminator; a value that names none stays as it is. The names of
    the fields that went are added to ``dropped``.
    """

    if depth > MAX_DEPTH or not isinstance(schema, dict):
        return value
    for branch in schema.get("anyOf") or []:
        if _discriminator_matches(value, branch):
            return drop_unknown_fields(value, branch, depth + 1, dropped=dropped)
    if isinstance(value, list):
        items = schema.get("items")
        if isinstance(items, dict):
            return [drop_unknown_fields(item, items, depth + 1, dropped=dropped) for item in value]
        return value
    if isinstance(value, dict):
        properties = schema.get("properties") or {}
        closed = schema.get("additionalProperties") is False
        if closed and dropped is not None:
            dropped.extend(name for name in value if name not in properties)
        return {
            name: drop_unknown_fields(item, properties[name], depth + 1, dropped=dropped)
            if name in properties
            else item
            for name, item in value.items()
            if name in properties or not closed
        }
    return value


def field_names(schema: Any) -> set[str]:
    """Every field name the schema itself uses, at any depth."""

    if not isinstance(schema, dict):
        return set()
    properties = schema.get("properties") or {}
    children = [*properties.values(), schema.get("items"), *(schema.get("anyOf") or [])]
    return set(properties).union(*(field_names(child) for child in children))


_PROPOSAL_PATH = re.compile(r"^\$\.proposals\[(\d+)\]")


def _references(proposal: Any) -> set[str]:
    """Every id the proposal points at; its own tempId is not one."""

    if not isinstance(proposal, dict):
        return set()
    relationship = proposal.get("relationship")
    ends = relationship if isinstance(relationship, dict) else {}
    values = [
        *(proposal.get(key) for key in ("elementId", "placeId", "momentId", "relationshipId")),
        ends.get("from"),
        ends.get("to"),
    ]
    return {value for value in values if isinstance(value, str)}


def _temp_id(proposal: Any) -> str | None:
    # Without the prefix the id may be an existing element's, and what points at it stays.
    value = proposal.get("tempId") if isinstance(proposal, dict) else None
    return value if isinstance(value, str) and value.startswith("new:") else None


def drop_invalid_proposals(
    value: Any, violations: list[Violation], original: list[Any]
) -> tuple[Any, list[Violation]]:
    """Drop the proposals that broke the schema, and what points at them (T-414).

    ``original`` holds the same proposals before their unknown fields were dropped: a
    relationship's tempId is such a field, and a later proposal may still point at it.
    Returns the reply without those proposals and the violations behind it. The reply stays
    unchanged, and the caller fails it, when a violation lies outside ``$.proposals[i]`` or no
    proposal would be left: an answer with nothing usable in it is not an empty answer.
    """

    if not isinstance(value, dict) or not isinstance(value.get("proposals"), list):
        return value, []
    indices: set[int] = set()
    for violation in violations:
        match = _PROPOSAL_PATH.match(violation.path)
        if match is None:
            return value, []
        indices.add(int(match.group(1)))
    while True:
        kept_ids = {_temp_id(item) for i, item in enumerate(original) if i not in indices}
        gone_ids = {_temp_id(original[i]) for i in indices} - kept_ids
        hanging = {
            i
            for i, item in enumerate(original)
            if i not in indices and _references(item) & gone_ids
        }
        if not hanging:
            break
        indices |= hanging
    kept = [item for index, item in enumerate(value["proposals"]) if index not in indices]
    if not kept:
        return value, []
    return {**value, "proposals": kept}, list(violations)


def _check_schema(schema: Any, where: str, depth: int) -> None:
    if depth > MAX_DEPTH:
        raise UnsupportedSchemaKeyword(f"{where}: schema nested deeper than {MAX_DEPTH}")
    if not isinstance(schema, dict):
        raise UnsupportedSchemaKeyword(f"{where}: a schema must be an object")
    unknown = sorted(set(schema) - KEYWORDS)
    if unknown:
        raise UnsupportedSchemaKeyword(f"{where}: unsupported keyword {unknown[0]!r}")
    if "type" in schema and schema["type"] not in _TYPES:
        raise UnsupportedSchemaKeyword(f"{where}: unsupported type {schema['type']!r}")
    if "additionalProperties" in schema and schema["additionalProperties"] is not False:
        raise UnsupportedSchemaKeyword(f"{where}: only additionalProperties false is supported")
    if "pattern" in schema and schema["pattern"] not in PATTERNS:
        raise UnsupportedSchemaKeyword(f"{where}: pattern {schema['pattern']!r} is not listed")
    for name, child in (schema.get("properties") or {}).items():
        _check_schema(child, f"{where}/properties/{name}", depth + 1)
    if "items" in schema:
        _check_schema(schema["items"], f"{where}/items", depth + 1)
    for index, branch in enumerate(schema.get("anyOf") or []):
        _check_schema(branch, f"{where}/anyOf/{index}", depth + 1)


def _canonical(value: Any) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def _has_type(value: Any, expected: str) -> bool:
    if expected == "object":
        return isinstance(value, dict)
    if expected == "array":
        return isinstance(value, list)
    if expected == "string":
        return isinstance(value, str)
    if expected == "boolean":
        return isinstance(value, bool)
    if expected == "null":
        return value is None
    if isinstance(value, bool):
        return False
    if expected == "integer":
        return isinstance(value, int) or (isinstance(value, float) and value.is_integer())
    return isinstance(value, (int, float))


def _check(value: Any, schema: dict[str, Any], path: str, depth: int, out: list[Violation]) -> None:
    if depth > MAX_DEPTH:
        out.append(Violation(path, "depth"))
        return
    if "type" in schema and not _has_type(value, schema["type"]):
        out.append(Violation(path, "type"))
        return
    if "enum" in schema and _canonical(value) not in {_canonical(v) for v in schema["enum"]}:
        out.append(Violation(path, "enum"))
    if "anyOf" in schema:
        # At least one branch. The schemas give every branch a distinct required enum
        # discriminator (schema_lint enforces it), so no value matches two.
        chosen: list[Violation] | None = None
        for branch in schema["anyOf"]:
            trial: list[Violation] = []
            _check(value, branch, path, depth + 1, trial)
            if not trial:
                break
            if _discriminator_matches(value, branch):
                chosen = trial
        else:
            # The value names its branch through the discriminator, so that branch's own
            # violations are the cause; a bare "anyOf" would hide which field broke (T-363).
            out.extend(chosen or [Violation(path, "anyOf")])
    if isinstance(value, str):
        _check_string(value, schema, path, out)
    elif isinstance(value, list):
        _check_array(value, schema, path, depth, out)
    elif isinstance(value, dict):
        _check_object(value, schema, path, depth, out)
    elif isinstance(value, (int, float)) and not isinstance(value, bool):
        if "minimum" in schema and value < schema["minimum"]:
            out.append(Violation(path, "minimum"))
        if "maximum" in schema and value > schema["maximum"]:
            out.append(Violation(path, "maximum"))


def _discriminator_matches(value: Any, branch: dict[str, Any]) -> bool:
    """Whether ``value`` carries the single-value enum a branch is told apart by."""

    if not isinstance(value, dict):
        return False
    properties = branch.get("properties") or {}
    for name in branch.get("required") or []:
        enum = (properties.get(name) or {}).get("enum")
        if isinstance(enum, list) and len(enum) == 1 and name in value:
            return _canonical(value[name]) == _canonical(enum[0])
    return False


def _check_string(value: str, schema: dict[str, Any], path: str, out: list[Violation]) -> None:
    if "minLength" in schema and len(value) < schema["minLength"]:
        out.append(Violation(path, "minLength"))
    if "maxLength" in schema and len(value) > schema["maxLength"]:
        out.append(Violation(path, "maxLength"))
    if "pattern" in schema and PATTERNS[schema["pattern"]].fullmatch(value) is None:
        out.append(Violation(path, "pattern"))


def _check_array(
    value: list[Any], schema: dict[str, Any], path: str, depth: int, out: list[Violation]
) -> None:
    if "minItems" in schema and len(value) < schema["minItems"]:
        out.append(Violation(path, "minItems"))
    if "maxItems" in schema and len(value) > schema["maxItems"]:
        out.append(Violation(path, "maxItems"))
    if schema.get("uniqueItems") is True:
        seen = [_canonical(item) for item in value]
        if len(set(seen)) != len(seen):
            out.append(Violation(path, "uniqueItems"))
    if "items" in schema:
        for index, item in enumerate(value):
            _check(item, schema["items"], f"{path}[{index}]", depth + 1, out)


def _check_object(
    value: dict[str, Any], schema: dict[str, Any], path: str, depth: int, out: list[Violation]
) -> None:
    properties = schema.get("properties") or {}
    for name in schema.get("required") or []:
        if name not in value:
            out.append(Violation(f"{path}.{name}", "required"))
    for name, item in value.items():
        if name in properties:
            _check(item, properties[name], f"{path}.{name}", depth + 1, out)
        elif schema.get("additionalProperties") is False:
            out.append(Violation(f"{path}.{name}", "additionalProperties"))


_PROPOSALS_OPEN = re.compile(r'^\s*\{\s*"proposals"\s*:\s*\[')


def leading_proposals(text: str) -> list[dict[str, Any]]:
    """The complete proposal objects at the start of a reply cut off by its output limit.

    An extraction reply writes ``proposals`` first (T-369). When an engine does not hold
    ``maxItems`` the list runs on until the limit (WebLLM did, through the open tempId string of
    T-585); the items before the cut are whole and are read here, the cut one and everything
    after it are not (F-369-1).
    """

    opened = _PROPOSALS_OPEN.match(text)
    if opened is None:
        return []
    decoder = json.JSONDecoder()
    position = opened.end()
    found: list[dict[str, Any]] = []
    while True:
        while position < len(text) and text[position] in " \t\r\n,":
            position += 1
        if position >= len(text) or text[position] != "{":
            return found
        try:
            item, position = decoder.raw_decode(text, position)
        except ValueError:
            return found
        if not isinstance(item, dict):
            return found
        found.append(item)
