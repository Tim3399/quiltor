"""The types of the application's answers against the contracts that describe them.

A misspelt or missing field in a TypedDict would otherwise only show where an author's client
reads it. Each pair below is compared field by field in both directions, so neither the schema
nor the type can change alone.
"""

from __future__ import annotations

import json
import types
import unittest
from pathlib import Path
from typing import (
    Any,
    Literal,
    NotRequired,
    Union,
    get_args,
    get_origin,
    get_type_hints,
    is_typeddict,
)

import _isolation  # noqa: F401

from quiltor.application import backup_manifest, manuscript_export
from quiltor.application.backups import types as backups
from quiltor.application.history import types as history

CONTRACTS = Path(__file__).resolve().parents[2] / "contracts"
_SCALARS = {"string": str, "integer": int, "boolean": bool, "null": type(None)}

HISTORY = "application-api/history/v1.schema.json"
TIMELINE = "application-api/history-chapter-timeline/v1.schema.json"
EXPORTS = (
    "application-api/manuscript-export/v1.schema.json",
    "application-api/manuscript-epub-export/v1.schema.json",
)
SYNC_HEAD = "backup/sync-head/v1.schema.json"
DAMAGED = "application-api/damaged-world-sources/v2.schema.json"
MANIFEST_V1 = "backup/v1.schema.json"
MANIFEST_V2 = "backup/v2.schema.json"

#: The type of an answer, its schema and the place in it.
PAIRS: tuple[tuple[Any, str, str], ...] = (
    (list[history.HistoryEntry], HISTORY, "#/$defs/log/properties/commits"),
    (history.ChapterTimeline, TIMELINE, "#"),
    (backups.DamagedWorldSources, DAMAGED, "#"),
    (backup_manifest.SyncHead, SYNC_HEAD, "#"),
    (backup_manifest.ManifestFileDescriptor, MANIFEST_V2, "#/$defs/file"),
)


def load(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def resolve(schema: dict[str, Any], path: Path) -> tuple[dict[str, Any], Path]:
    """What a schema's `$ref` names, with the file it stands in."""
    while "$ref" in schema:
        name, _, pointer = schema["$ref"].partition("#")
        path = (path.parent / name).resolve() if name else path
        schema = load(path)
        for part in pointer.split("/")[1:]:
            schema = schema[part]
    return schema, path


def alternatives(declared: Any) -> set[Any]:
    """The members of a union, or the type alone; a Literal counts as one member per value."""
    origin = get_origin(declared)
    if origin in (Union, types.UnionType):
        return set().union(*(alternatives(part) for part in get_args(declared)))
    if origin is Literal:
        return {("value", value) for value in get_args(declared)}
    return {declared}


def differences(declared: Any, schema: dict[str, Any], path: Path, at: str = "$") -> list[str]:
    """Where a type and a schema say different things. A schema part this does not know is a
    difference too, so that no contract outgrows the check unnoticed."""
    schema, path = resolve(schema, path)
    branches = schema.get("anyOf") or schema.get("oneOf")
    if branches and "type" not in schema:
        null = [branch for branch in branches if branch.get("type") == "null"]
        others = [branch for branch in branches if branch not in null]
        if len(null) != 1 or len(others) != 1:
            return [f"{at}: only `something or null` is understood"]
        members = alternatives(declared)
        if type(None) not in members or len(members) != 2:
            return [f"{at}: the schema allows null and one more, the type is {declared}"]
        (declared,) = members - {type(None)}
        return differences(declared, others[0], path, at)
    if "enum" in schema or "const" in schema:
        allowed = {("value", value) for value in schema.get("enum", [schema.get("const")])}
        if alternatives(declared) != allowed:
            return [
                f"{at}: the schema allows {schema.get('enum', schema.get('const'))}, "
                f"the type is {declared}"
            ]
        return []
    kind = schema.get("type")
    if kind == "object":
        return object_differences(declared, schema, path, at)
    if kind == "array":
        if get_origin(declared) is not list:
            return [f"{at}: the schema has a list, the type is {declared}"]
        return differences(get_args(declared)[0], schema["items"], path, f"{at}[]")
    kinds: list[Any] = kind if isinstance(kind, list) else [kind]
    if any(name not in _SCALARS for name in kinds):
        return [f"{at}: a schema of type {kind} is not understood"]
    if alternatives(declared) != {_SCALARS[name] for name in kinds}:
        return [f"{at}: the schema has {kind}, the type is {declared}"]
    return []


def object_differences(declared: Any, schema: dict[str, Any], path: Path, at: str) -> list[str]:
    if schema.get("additionalProperties") is not False or "properties" not in schema:
        return [f"{at}: an open object is not understood"]
    if not is_typeddict(declared):
        return [f"{at}: the schema has an object with fields, the type is {declared}"]
    # `__required_keys__` does not see a NotRequired in a module with postponed annotations.
    fields = get_type_hints(declared, include_extras=True)
    properties, required = schema["properties"], set(schema.get("required", []))
    found = [f"{at}.{name}: only in the type" for name in sorted(fields.keys() - properties)]
    for name, described in properties.items():
        if name not in fields:
            found.append(f"{at}.{name}: only in the schema")
            continue
        field = fields[name]
        optional = get_origin(field) is NotRequired
        if optional == (name in required):
            found.append(f"{at}.{name}: required in one of the two only")
        if optional:
            (field,) = get_args(field)
        found += differences(field, described, path, f"{at}.{name}")
    return found


class AnswerTypes(unittest.TestCase):
    def test_every_answer_type_says_what_its_contract_says(self) -> None:
        for declared, name, pointer in PAIRS:
            path = CONTRACTS / name
            with self.subTest(contract=name, at=pointer):
                self.assertEqual(differences(declared, {"$ref": pointer}, path), [])

    def test_the_export_preview_says_what_the_two_contracts_say_together(self) -> None:
        paths = [CONTRACTS / name for name in EXPORTS]
        described = [
            resolve({"$ref": "#/$defs/previewResponse/properties/preview"}, path)[0]
            for path in paths
        ]
        properties: dict[str, Any] = {}
        for schema in described:
            for name, part in schema["properties"].items():
                properties.setdefault(name, []).append(part)
        # The two differ in the preset, its file name and the metadata of the EPUB alone.
        joined = {
            name: {
                "enum": [value for part in parts for value in part.get("enum", [part.get("const")])]
            }
            if name in ("preset", "fileName")
            else parts[0]
            for name, parts in properties.items()
        }
        for name, parts in properties.items():
            if name not in ("preset", "fileName"):
                self.assertTrue(all(part == parts[0] for part in parts), name)
        both = {
            "type": "object",
            "additionalProperties": False,
            "properties": joined,
            "required": sorted(set(described[0]["required"]) & set(described[1]["required"])),
        }
        self.assertEqual(differences(manuscript_export.ExportPreview, both, paths[0]), [])
        self.assertIn("metadata", described[1]["required"])

    def test_a_restore_answers_what_the_history_contract_names(self) -> None:
        # One type serves every way of restoring, so only the fields of this one are compared;
        # that a version answers all it must is held by test_history_restore.
        path = CONTRACTS / HISTORY
        schema, _ = resolve({"$ref": "#/$defs/restoreResponse"}, path)
        fields = get_type_hints(backups.RestoreAnswer, include_extras=True)
        for name, described in schema["properties"].items():
            with self.subTest(name):
                field = fields[name]
                if get_origin(field) is NotRequired:
                    (field,) = get_args(field)
                self.assertEqual(differences(field, described, path), [])

    def test_a_manifest_says_what_both_formats_say(self) -> None:
        fields = get_type_hints(backup_manifest.SnapshotManifest)
        self.assertEqual(set(fields), backup_manifest.MANIFEST_FIELDS)
        schemas = {name: load(CONTRACTS / name) for name in (MANIFEST_V1, MANIFEST_V2)}
        formats = [schema["properties"]["format"]["const"] for schema in schemas.values()]
        for name, schema in schemas.items():
            self.assertEqual(set(fields), set(schema["properties"]), name)
            self.assertEqual(set(fields), set(schema["required"]), name)
            # The file map is keyed by path, which `differences` does not understand; its
            # descriptor is one of the PAIRS.
            for field in fields.keys() - {"files"}:
                described = {"enum": formats} if field == "format" else schema["properties"][field]
                with self.subTest(contract=name, field=field):
                    self.assertEqual(differences(fields[field], described, CONTRACTS / name), [])

    def test_a_manifest_counts_as_one_only_with_every_value_of_its_type(self) -> None:
        digest = "a" * 64
        manifest: dict[str, object] = {
            **dict.fromkeys(("created", "world", "title", "message", "parent", "id"), ""),
            "format": 2,
            "encryption": "none",
            "files": {"world.sqlite3": {"sha256": digest, "size": 1}},
        }
        first = {**manifest, "format": 1, "files": {"world.sqlite3": digest}}
        self.assertTrue(backup_manifest._is_manifest(manifest))
        self.assertTrue(backup_manifest._is_manifest(first))
        for field in manifest:
            with self.subTest(field):
                self.assertFalse(backup_manifest._is_manifest({**manifest, field: 7}))
        for descriptor in (
            digest,
            {"sha256": digest},
            {"sha256": 7, "size": 1},
            {"sha256": digest, "size": "1"},
        ):
            with self.subTest(descriptor=descriptor):
                files = {"world.sqlite3": descriptor}
                self.assertFalse(backup_manifest._is_manifest({**manifest, "files": files}))

    def test_a_difference_in_either_direction_is_found(self) -> None:
        schema: dict[str, Any] = {
            "type": "object",
            "additionalProperties": False,
            "required": ["chapters", "profiles"],
            "properties": {
                "chapters": {"type": "array", "items": {"type": "string"}},
                "profiles": {"type": "array", "items": {"type": "string"}},
            },
        }
        here = Path(__file__)
        text_list = {"type": "array", "items": {"type": "string"}}
        cases = {
            "$.titles: only in the schema": {
                "properties": {**schema["properties"], "titles": text_list}
            },
            "$.profiles: only in the type": {"properties": {"chapters": text_list}},
            "$.profiles: required in one of the two only": {"required": ["chapters"]},
            "$.chapters[]: the schema has integer, the type is <class 'str'>": {
                "properties": {
                    "chapters": {"type": "array", "items": {"type": "integer"}},
                    "profiles": text_list,
                }
            },
        }
        self.assertEqual(differences(history.ChangedTitles, schema, here), [])
        for expected, change in cases.items():
            with self.subTest(expected):
                self.assertEqual(
                    differences(history.ChangedTitles, {**schema, **change}, here), [expected]
                )


if __name__ == "__main__":
    unittest.main()
