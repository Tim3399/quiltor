import json
import unittest
from copy import deepcopy
from datetime import date, timedelta
from pathlib import Path
from threading import RLock
from types import SimpleNamespace
from typing import cast
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.application import (
    MAX_SAFE_REVISION,
    InvalidDocumentWireV1,
    decode_document_v1,
    document_wire_v1,
    encode_document_v1,
)
from quiltor.application.document_wire_v1 import DocumentKind
from quiltor.application.documents.types import DocumentSaveResult
from quiltor.delivery.http.routes import Request, documents
from quiltor.domain.story_world.entity_resolution import (
    ENTITY_ALIAS_ASCII_UPPERCASE_V1,
    ENTITY_ALIAS_NORMALIZATION_V1,
    ENTITY_ALIAS_SEPARATOR_RANGES_V1,
    normalize_entity_name,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
CONTRACTS = REPO_ROOT / "contracts"
MANUSCRIPT_FIXTURE = "fixtures/application-api/manuscript/wire.v1.json"


def registered_fixture(contract_name: str) -> dict:
    manifest = json.loads((CONTRACTS / "manifest.json").read_text(encoding="utf-8"))
    contract = next(
        item
        for item in manifest["contracts"]
        if item["name"] == contract_name and item["version"] == 1
    )
    fixture = next(
        item
        for item in contract["fixtures"]
        if item["role"] == "example" and item["path"].endswith("/wire.v1.json")
    )
    fixture_path = CONTRACTS / fixture["path"]
    return json.loads(fixture_path.read_text(encoding="utf-8"))


def registered_differential(contract_name: str) -> dict:
    manifest = json.loads((CONTRACTS / "manifest.json").read_text(encoding="utf-8"))
    contract = next(
        item
        for item in manifest["contracts"]
        if item["name"] == contract_name and item["version"] == 1
    )
    fixture = next(item for item in contract["fixtures"] if item["role"] == "differential")
    return json.loads((CONTRACTS / fixture["path"]).read_text(encoding="utf-8"))


def _materialize(value):
    if isinstance(value, dict) and value.get("$special") == "nan":
        return float("nan")
    if isinstance(value, dict) and value.get("$special") == "infinity":
        return float("inf")
    if isinstance(value, dict) and value.get("$special") == "astral":
        return "😀" * value.get("count", 0)
    if isinstance(value, dict) and value.get("$special") == "list":
        return [value["of"]] * value["count"]
    return deepcopy(value)


def _segments(path: str) -> list[str]:
    return [part.replace("~1", "/").replace("~0", "~") for part in path[1:].split("/")]


def mutate(base, path: str, operation: str, value=None):
    candidate = deepcopy(base)
    parts = _segments(path)
    key = parts.pop()
    parent = candidate
    for part in parts:
        parent = parent[int(part)] if isinstance(parent, list) else parent[part]
    if operation == "remove":
        if isinstance(parent, list):
            del parent[int(key)]
        else:
            del parent[key]
    elif isinstance(parent, list):
        parent[int(key)] = _materialize(value)
    else:
        parent[key] = _materialize(value)
    return candidate


def at_pointer(value, path: str):
    current = value
    for part in _segments(path):
        current = current[int(part)] if isinstance(current, list) else current[part]
    return current


_WIRE_CONTRACTS: tuple[tuple[DocumentKind, str], ...] = (
    ("manuscript", "application.manuscript-wire"),
    ("figures", "application.story-world-wire"),
    ("storyboards", "application.storyboards-wire"),
)


class DocumentWireV1Tests(unittest.TestCase):
    def test_book_layout_round_trips_extensions_and_rejects_invalid_geometry(self):
        fixture = registered_fixture("application.manuscript-wire")
        decoded = decode_document_v1("manuscript", fixture)
        self.assertEqual(decoded.payload["bookLayout"]["sceneSymbol"], "⁂")
        self.assertEqual(decoded.payload["bookLayout"]["extensionTypography"], {"kept": True})
        self.assertEqual(
            encode_document_v1("manuscript", decoded.payload, decoded.revision), fixture
        )
        decoded.payload["bookLayout"]["extensionTypography"]["kept"] = False
        self.assertTrue(fixture["payload"]["bookLayout"]["extensionTypography"]["kept"])

        invalid_values = (
            ("mirrorMargins", "yes"),
            ("fontFamily", "times"),
            ("pageFormat", []),
            ("widows", 0),
            ("sceneSymbol", "   "),
        )
        for key, value in invalid_values:
            candidate = registered_fixture("application.manuscript-wire")
            candidate["payload"]["bookLayout"][key] = value
            with self.subTest(key=key), self.assertRaises(InvalidDocumentWireV1):
                decode_document_v1("manuscript", candidate)

        for dimensions in (
            {
                "pageWidthMm": 80,
                "marginInnerMm": 25,
                "marginOuterMm": 25,
                "gutterMm": 1,
            },
            {"pageHeightMm": 80, "marginTopMm": 26, "marginBottomMm": 25},
        ):
            candidate = registered_fixture("application.manuscript-wire")
            candidate["payload"]["bookLayout"].update(dimensions)
            with self.subTest(dimensions=dimensions), self.assertRaises(InvalidDocumentWireV1):
                decode_document_v1("manuscript", candidate)

    def test_book_layout_is_optional_for_older_manuscripts(self):
        fixture = registered_fixture("application.manuscript-wire")
        del fixture["payload"]["bookLayout"]
        decoded = decode_document_v1("manuscript", fixture)
        self.assertNotIn("bookLayout", decoded.payload)

    def test_frozen_alias_rules_and_vectors_match_the_registered_contract(self):
        rules = json.loads(
            (
                CONTRACTS / "application-api" / "story-world" / "alias-normalization.v1.json"
            ).read_text(encoding="utf-8")
        )
        self.assertEqual(rules["algorithm"], ENTITY_ALIAS_NORMALIZATION_V1)
        self.assertEqual(
            (
                rules["asciiUppercase"]["minimum"],
                rules["asciiUppercase"]["maximum"],
                rules["asciiUppercase"]["lowercaseOffset"],
            ),
            ENTITY_ALIAS_ASCII_UPPERCASE_V1,
        )
        self.assertEqual(
            tuple((item["minimum"], item["maximum"]) for item in rules["separatorRanges"]),
            ENTITY_ALIAS_SEPARATOR_RANGES_V1,
        )
        corpus = registered_differential("application.story-world-wire")
        self.assertEqual(corpus["normalizationAlgorithm"], ENTITY_ALIAS_NORMALIZATION_V1)
        for vector in corpus["normalization"]:
            self.assertEqual(
                normalize_entity_name(vector["input"]),
                vector["expected"],
                vector["id"],
            )

    def test_registered_differential_corpora_match_python_runtime(self):
        for kind, contract_name in _WIRE_CONTRACTS:
            corpus = registered_differential(contract_name)
            base = json.loads((CONTRACTS / corpus["baseFixture"]).read_text(encoding="utf-8"))
            with self.subTest(contract=contract_name):
                for presence in corpus["optionalPresence"]:
                    prepared = base
                    for path in presence.get("alsoRemove", []):
                        prepared = mutate(prepared, path, "remove")
                    absent = mutate(prepared, presence["path"], "remove")
                    explicit_null = mutate(prepared, presence["path"], "set", None)
                    decoded = decode_document_v1(kind, absent)
                    decode_document_v1(
                        kind,
                        encode_document_v1(kind, decoded.payload, decoded.revision),
                    )
                    with self.assertRaises(
                        InvalidDocumentWireV1, msg=f"{contract_name}:{presence['id']}:null"
                    ):
                        decode_document_v1(kind, explicit_null)

                for case in corpus["cases"]:
                    candidate = mutate(
                        base,
                        case["path"],
                        case["operation"],
                        case.get("value"),
                    )
                    if case["expect"] == "reject":
                        with self.assertRaises(
                            InvalidDocumentWireV1, msg=f"{contract_name}:{case['id']}"
                        ):
                            decode_document_v1(kind, candidate)
                        continue
                    decoded = decode_document_v1(kind, candidate)
                    canonical = encode_document_v1(kind, decoded.payload, decoded.revision)
                    decode_document_v1(kind, canonical)
                    if case.get("canonical") == "integer":
                        self.assertIs(
                            type(at_pointer(canonical, case["path"])),
                            int,
                            f"{contract_name}:{case['id']}",
                        )

    def test_more_writing_days_than_a_document_holds_are_refused(self):
        base = json.loads((CONTRACTS / MANUSCRIPT_FIXTURE).read_text(encoding="utf-8"))
        for count, accepted in ((4_000, True), (4_001, False)):
            first = date(2020, 1, 1)
            base["payload"]["writingDays"] = {
                (first + timedelta(days=day)).isoformat(): 1 for day in range(count)
            }
            with self.subTest(days=count):
                if accepted:
                    decoded = decode_document_v1("manuscript", base)
                    self.assertEqual(len(decoded.payload["writingDays"]), count)
                else:
                    with self.assertRaises(InvalidDocumentWireV1):
                        decode_document_v1("manuscript", base)

    def test_more_of_a_writing_garden_than_a_document_holds_is_refused(self):
        base = json.loads((CONTRACTS / MANUSCRIPT_FIXTURE).read_text(encoding="utf-8"))
        days = [(date(2020, 1, 1) + timedelta(days=day)).isoformat() for day in range(4_001)]
        for minimums, kept, accepted in ((200, 4_000, True), (201, 0, False), (0, 4_001, False)):
            garden = {
                "minimums": [{"from": day, "words": 1} for day in days[:minimums]],
                "keptDays": days[:kept],
            }
            base["payload"]["writingGarden"] = garden
            with self.subTest(minimums=minimums, kept=kept):
                if accepted:
                    decoded = decode_document_v1("manuscript", base)
                    self.assertEqual(decoded.payload["writingGarden"], garden)
                else:
                    with self.assertRaises(InvalidDocumentWireV1):
                        decode_document_v1("manuscript", base)

    def test_every_optional_presence_case_is_enforced_at_http_save_and_read_boundaries(self):
        with patch("builtins.print"):
            for kind, contract_name in _WIRE_CONTRACTS:
                corpus = registered_differential(contract_name)
                base = json.loads((CONTRACTS / corpus["baseFixture"]).read_text(encoding="utf-8"))
                request = cast(
                    Request,
                    SimpleNamespace(
                        db_path="world.sqlite3",
                        world=SimpleNamespace(document_location="world-location"),
                        session=SimpleNamespace(sub="author"),
                    ),
                )
                for presence in corpus["optionalPresence"]:
                    prepared = base
                    for path in presence.get("alsoRemove", []):
                        prepared = mutate(prepared, path, "remove")
                    absent = mutate(prepared, presence["path"], "remove")
                    explicit_null = mutate(prepared, presence["path"], "set", None)

                    accepted_operations = MagicMock()
                    accepted_operations.save_with_status.return_value = DocumentSaveResult(
                        base["revision"] + 1
                    )
                    accepted_writer = SimpleNamespace(
                        headers={"If-Match": f'"{base["revision"]}"'},
                        _read_json_body=MagicMock(return_value=absent),
                        send_json=MagicMock(),
                    )
                    documents._write(
                        accepted_writer,
                        request,
                        SimpleNamespace(
                            lock=RLock(),
                            documents=accepted_operations,
                            before_save=lambda *_: None,
                        ),
                        kind=kind,
                    )
                    self.assertTrue(
                        accepted_operations.save_with_status.called,
                        f"{contract_name}:{presence['id']}:absent",
                    )

                    rejected_operations = MagicMock()
                    rejected_writer = SimpleNamespace(
                        headers={"If-Match": f'"{base["revision"]}"'},
                        _read_json_body=MagicMock(return_value=explicit_null),
                        send_json=MagicMock(),
                        send_api_error=MagicMock(),
                        log_rejection=MagicMock(),
                    )
                    documents._write(
                        rejected_writer,
                        request,
                        SimpleNamespace(
                            lock=RLock(),
                            documents=rejected_operations,
                            before_save=lambda *_: None,
                        ),
                        kind=kind,
                    )
                    rejected_writer.send_api_error.assert_called_once_with(
                        400, error_code="document.invalid_wire"
                    )
                    rejected_operations.save_with_status.assert_not_called()

                    if presence["path"] == "/revision":
                        continue
                    accepted_read_operations = MagicMock()
                    accepted_read_operations.load.return_value = SimpleNamespace(
                        state=absent["payload"], revision=base["revision"]
                    )
                    accepted_reader = SimpleNamespace(send_json=MagicMock())
                    documents._read(
                        accepted_reader,
                        request,
                        SimpleNamespace(
                            lock=RLock(),
                            documents=accepted_read_operations,
                        ),
                        kind=kind,
                    )
                    returned = accepted_reader.send_json.call_args.args[0]
                    decode_document_v1(kind, returned)

                    rejected_read_operations = MagicMock()
                    rejected_read_operations.load.return_value = SimpleNamespace(
                        state=explicit_null["payload"], revision=base["revision"]
                    )
                    rejected_reader = SimpleNamespace(
                        send_json=MagicMock(), send_api_error=MagicMock()
                    )
                    documents._read(
                        rejected_reader,
                        request,
                        SimpleNamespace(
                            lock=RLock(),
                            documents=rejected_read_operations,
                        ),
                        kind=kind,
                    )
                    rejected_reader.send_api_error.assert_called_once_with(
                        500,
                        error_code="document.invalid_persisted_state",
                        retryable=False,
                    )

    def test_utf16_differential_ranges_are_enforced_at_the_http_save_boundary(self):
        corpus = registered_differential("application.manuscript-wire")
        base = json.loads((CONTRACTS / corpus["baseFixture"]).read_text(encoding="utf-8"))
        cases = {case["id"]: case for case in corpus["cases"] if case["id"].startswith("utf16-")}
        request = cast(
            Request,
            SimpleNamespace(
                db_path="world.sqlite3",
                world=SimpleNamespace(document_location="world-location"),
                session=SimpleNamespace(sub="author"),
            ),
        )
        with patch("builtins.print"):
            for case in cases.values():
                candidate = mutate(
                    base,
                    case["path"],
                    case["operation"],
                    case.get("value"),
                )
                operations = MagicMock()
                operations.save_with_status.return_value = DocumentSaveResult(base["revision"] + 1)
                writer = SimpleNamespace(
                    headers={"If-Match": f'"{base["revision"]}"'},
                    _read_json_body=MagicMock(return_value=candidate),
                    send_json=MagicMock(),
                    send_api_error=MagicMock(),
                    log_rejection=MagicMock(),
                )
                documents._write(
                    writer,
                    request,
                    SimpleNamespace(
                        lock=RLock(), documents=operations, before_save=lambda *_: None
                    ),
                    kind="manuscript",
                )
                if case["expect"] == "accept":
                    self.assertTrue(operations.save_with_status.called, case["id"])
                else:
                    operations.save_with_status.assert_not_called()
                    self.assertTrue(writer.send_api_error.called, case["id"])

    def test_registered_fixtures_round_trip_through_runtime_producer_and_consumer(self):
        for kind, contract_name in _WIRE_CONTRACTS:
            with self.subTest(kind=kind):
                fixture = registered_fixture(contract_name)
                decoded = decode_document_v1(kind, fixture)
                self.assertEqual(
                    encode_document_v1(kind, decoded.payload, decoded.revision), fixture
                )
                self.assertEqual(decoded.payload["extension"]["source"], "contract-fixture")
                if kind == "figures":
                    self.assertEqual(decoded.payload["edges"][0]["color"], "rose")
                    self.assertEqual(decoded.payload["edges"][0]["lineStyle"], "dotted")
                    self.assertEqual(decoded.payload["edges"][0]["relationshipKind"], "kinship")
                    self.assertEqual(decoded.payload["edges"][0]["versions"][0]["color"], "blue")
                    self.assertEqual(
                        decoded.payload["edges"][0]["versions"][0]["lineStyle"], "dashed"
                    )
                    self.assertEqual(
                        decoded.payload["edges"][0]["versions"][0]["relationshipKind"],
                        "general",
                    )
                if kind == "storyboards":
                    self.assertEqual(decoded.payload["edges"][0]["color"], "gold")
                    self.assertEqual(decoded.payload["edges"][0]["lineStyle"], "dotted")

    def test_note_marks_are_canonicalized_into_stable_range_order(self):
        fixture = registered_fixture("application.manuscript-wire")
        marks = fixture["payload"]["chapters"][0]["noteMarks"]
        marks[1]["extensionRenderer"] = "future-emphasis"
        fixture["payload"]["chapters"][0]["noteMarks"] = list(reversed(marks))

        decoded = decode_document_v1("manuscript", fixture)

        self.assertEqual(
            decoded.payload["chapters"][0]["noteMarks"],
            [
                {"from": 0, "to": 24, "kind": "heading", "level": 2},
                {
                    "from": 4,
                    "to": 10,
                    "kind": "bold",
                    "extensionRenderer": "future-emphasis",
                },
            ],
        )
        self.assertEqual(
            fixture["payload"]["chapters"][0]["noteMarks"][0],
            {
                "from": 4,
                "to": 10,
                "kind": "bold",
                "extensionRenderer": "future-emphasis",
            },
        )

    def test_canonical_profile_fields_round_trip_with_extensions(self):
        fixture = registered_fixture("application.story-world-wire")
        profile = {
            "notes": "Mara kennt das Archiv.",
            "noteReferences": [
                {
                    "id": "profile-reference-archive",
                    "target": {"kind": "place", "id": "archive"},
                    "from": 15,
                    "to": 21,
                    "surface": "Archiv",
                }
            ],
            "futureProfileField": {"kept": True},
            "fields": [
                {
                    "id": "profile-field-role",
                    "key": "Rolle",
                    "value": "Kartographin",
                    "futureFieldData": {"source": "import"},
                },
                {
                    "id": "profile-field-motive",
                    "key": "Motiv",
                    "value": "Wahrheit",
                },
            ],
        }
        fixture["payload"]["nodes"][0]["profile"] = deepcopy(profile)

        decoded = decode_document_v1("figures", fixture)
        self.assertEqual(decoded.payload["nodes"][0]["profile"], profile)
        encoded = encode_document_v1("figures", decoded.payload, decoded.revision)
        self.assertEqual(encoded["payload"]["nodes"][0]["profile"], profile)

        decoded.payload["nodes"][0]["profile"]["fields"][0]["futureFieldData"]["source"] = "changed"
        self.assertEqual(
            fixture["payload"]["nodes"][0]["profile"]["fields"][0]["futureFieldData"],
            {"source": "import"},
        )

    def test_legacy_profile_fields_normalize_deterministically_with_extensions(self):
        fixture = registered_fixture("application.story-world-wire")
        fixture["payload"]["nodes"][0]["profile"] = {
            "alter": "32",
            "rolle": "Kartographin",
            "aussehen": "Reisemantel",
            "herkunft": "Nordküste",
            "stimme": "ruhig",
            "notes": "Mara kennt das Archiv.",
            "noteReferences": [
                {
                    "id": "profile-reference-archive",
                    "target": {"kind": "place", "id": "archive"},
                    "from": 15,
                    "to": 21,
                    "surface": "Archiv",
                }
            ],
            "extra": [
                {
                    "k": "Motiv",
                    "v": "Wahrheit",
                    "futureFieldData": {"source": "legacy-import"},
                }
            ],
            "futureProfileField": {"kept": True},
        }

        decoded = decode_document_v1("figures", fixture)
        profile = decoded.payload["nodes"][0]["profile"]
        self.assertEqual(
            profile,
            {
                "notes": "Mara kennt das Archiv.",
                "noteReferences": [
                    {
                        "id": "profile-reference-archive",
                        "target": {"kind": "place", "id": "archive"},
                        "from": 15,
                        "to": 21,
                        "surface": "Archiv",
                    }
                ],
                "futureProfileField": {"kept": True},
                "fields": [
                    {
                        "id": "profile-field:mara:legacy:alter",
                        "key": "Alter",
                        "value": "32",
                    },
                    {
                        "id": "profile-field:mara:legacy:rolle",
                        "key": "Rolle in der Geschichte",
                        "value": "Kartographin",
                    },
                    {
                        "id": "profile-field:mara:legacy:aussehen",
                        "key": "Aussehen",
                        "value": "Reisemantel",
                    },
                    {
                        "id": "profile-field:mara:legacy:herkunft",
                        "key": "Herkunft & Vorgeschichte",
                        "value": "Nordküste",
                    },
                    {
                        "id": "profile-field:mara:legacy:stimme",
                        "key": "Stimme & Sprechweise",
                        "value": "ruhig",
                    },
                    {
                        "futureFieldData": {"source": "legacy-import"},
                        "id": "profile-field:mara:extra:0",
                        "key": "Motiv",
                        "value": "Wahrheit",
                    },
                ],
            },
        )
        self.assertNotIn("alter", profile)
        self.assertNotIn("extra", profile)
        self.assertEqual(
            encode_document_v1("figures", decoded.payload, decoded.revision)["payload"]["nodes"][0][
                "profile"
            ],
            profile,
        )
        self.assertIn("alter", fixture["payload"]["nodes"][0]["profile"])

    def test_profile_field_ids_keys_and_values_are_strict(self):
        invalid_fields = (
            [
                {"id": "duplicate", "key": "Rolle", "value": "Zeugin"},
                {"id": "duplicate", "key": "Motiv", "value": "Wahrheit"},
            ],
            [{"id": "", "key": "Rolle", "value": "Zeugin"}],
            [{"id": 7, "key": "Rolle", "value": "Zeugin"}],
            [{"id": "field-role", "key": 7, "value": "Zeugin"}],
            [{"id": "field-role", "key": "Rolle", "value": None}],
        )
        for fields in invalid_fields:
            candidate = registered_fixture("application.story-world-wire")
            candidate["payload"]["nodes"][0]["profile"] = {
                "notes": "",
                "fields": fields,
            }
            with self.subTest(fields=fields), self.assertRaises(InvalidDocumentWireV1):
                decode_document_v1("figures", candidate)

        for invalid_extra in (None, [{"k": None, "v": "invalid"}]):
            invalid_legacy_extra = registered_fixture("application.story-world-wire")
            invalid_legacy_extra["payload"]["nodes"][0]["profile"]["extra"] = invalid_extra
            with self.subTest(extra=invalid_extra), self.assertRaises(InvalidDocumentWireV1):
                decode_document_v1("figures", invalid_legacy_extra)

        canonical_with_valid_legacy_extra = registered_fixture("application.story-world-wire")
        canonical_with_valid_legacy_extra["payload"]["nodes"][0]["profile"]["extra"] = [
            {"k": "Ignored legacy", "v": "Canonical fields stay authoritative"}
        ]
        decoded = decode_document_v1("figures", canonical_with_valid_legacy_extra)
        self.assertNotIn("extra", decoded.payload["nodes"][0]["profile"])

    def test_legacy_profile_fields_support_long_owner_ids(self):
        fixture = registered_fixture("application.story-world-wire")
        owner_id = "owner" * 120
        fixture["payload"]["nodes"][0]["id"] = owner_id
        fixture["payload"]["edges"][0]["from"] = owner_id
        fixture["payload"]["edges"][0]["versions"][0]["from"] = owner_id
        fixture["payload"]["presence"][0]["elementId"] = owner_id
        profile = fixture["payload"]["nodes"][0]["profile"]
        del profile["fields"]
        profile["alter"] = "32"

        decoded = decode_document_v1("figures", fixture)
        expected_id = f"profile-field:{owner_id}:legacy:alter"
        self.assertEqual(decoded.payload["nodes"][0]["profile"]["fields"][0]["id"], expected_id)
        encoded = encode_document_v1("figures", decoded.payload, decoded.revision)
        self.assertEqual(encoded["payload"]["nodes"][0]["profile"]["fields"][0]["id"], expected_id)

    def test_envelope_is_strict_and_versioned(self):
        fixture = registered_fixture("application.manuscript-wire")
        malformed = []
        for key, value in (
            ("contract", "quiltor.story-world"),
            ("version", 2),
            ("revision", True),
        ):
            candidate = deepcopy(fixture)
            candidate[key] = value
            malformed.append(candidate)
        extra = deepcopy(fixture)
        extra["worldId"] = "routing-does-not-belong-here"
        malformed.append(extra)
        missing = deepcopy(fixture)
        del missing["payload"]
        malformed.append(missing)

        for candidate in malformed:
            with self.subTest(candidate=candidate):
                with self.assertRaises(InvalidDocumentWireV1):
                    decode_document_v1("manuscript", candidate)

    def test_each_envelope_rejection_names_its_reason_and_schema_field(self):
        fixture = registered_fixture("application.manuscript-wire")

        def without(key):
            candidate = deepcopy(fixture)
            del candidate[key]
            return candidate

        def changed(key, value):
            candidate = deepcopy(fixture)
            candidate[key] = value
            return candidate

        cases = (
            ("not an object", ["envelope"], "envelope_not_object", None),
            ("unknown key", changed("CANARY-7f3a", 1), "envelope_unknown_field", None),
            ("no payload", without("payload"), "envelope_incomplete", "/payload"),
            ("no version", without("version"), "envelope_incomplete", "/version"),
            (
                "contract",
                changed("contract", "quiltor.story-world"),
                "contract_mismatch",
                "/contract",
            ),
            ("version", changed("version", 2), "version_invalid", "/version"),
            ("revision", changed("revision", True), "revision_invalid", "/revision"),
            ("payload", changed("payload", []), "payload_invalid", "/payload"),
        )
        for name, candidate, reason, field in cases:
            with self.subTest(name), self.assertRaises(InvalidDocumentWireV1) as raised:
                decode_document_v1("manuscript", candidate)
            self.assertEqual(raised.exception.reason, reason)
            self.assertEqual(raised.exception.field, field)

    def test_the_limits_of_the_book_layout_are_those_of_the_schema(self):
        # packages/client/src/shared/bookLayoutLimits.test.ts holds the client's against it (T-697).
        schema = json.loads(
            (CONTRACTS / "application-api" / "manuscript" / "v1.schema.json").read_text(
                encoding="utf-8"
            )
        )
        limits = {
            key: (rule["minimum"], rule["maximum"])
            for key, rule in schema["$defs"]["bookLayout"]["properties"].items()
            if rule.get("type") in {"number", "integer"}
        }
        whole = {key: limits.pop(key) for key in ("widows", "orphans")}
        self.assertEqual(limits, document_wire_v1._BOOK_LAYOUT_RANGES)
        for key, (minimum, maximum) in whole.items():
            for value, accepted in (
                (minimum, True),
                (maximum, True),
                (minimum - 1, False),
                (maximum + 1, False),
            ):
                with self.subTest(key=key, value=value):
                    fixture = registered_fixture("application.manuscript-wire")
                    layout = fixture["payload"]["bookLayout"]
                    layout[key] = value
                    self.assertIs(document_wire_v1._valid_book_layout(layout), accepted)

    def test_a_payload_rejection_points_at_the_top_level_schema_key(self):
        manuscript = registered_fixture("application.manuscript-wire")
        manuscript["payload"]["hiddenElements"] = [1]
        story_world = registered_fixture("application.story-world-wire")
        story_world["payload"]["nodes"][0]["accent"] = "CANARY-7f3a"
        non_finite = registered_fixture("application.story-world-wire")
        non_finite["payload"]["nodes"][0]["x"] = float("nan")
        scale = registered_fixture("application.story-world-wire")
        scale["payload"]["mapScale"] = {"unitsPer100px": 0, "unitLabel": "km"}
        cases = (
            ("manuscript", manuscript, "payload_invalid", "/payload/hiddenElements"),
            ("figures", story_world, "payload_invalid", "/payload/nodes"),
            ("figures", non_finite, "payload_number_not_finite", "/payload"),
            ("figures", scale, "payload_invalid", "/payload/mapScale"),
        )
        for kind, candidate, reason, field in cases:
            with self.subTest(field), self.assertRaises(InvalidDocumentWireV1) as raised:
                decode_document_v1(cast(DocumentKind, kind), candidate)
            self.assertEqual(raised.exception.reason, reason)
            self.assertEqual(raised.exception.field, field)

    def test_revision_matches_the_javascript_safe_integer_range(self):
        fixture = registered_fixture("application.manuscript-wire")
        fixture["revision"] = MAX_SAFE_REVISION
        self.assertEqual(decode_document_v1("manuscript", fixture).revision, MAX_SAFE_REVISION)

        for revision in (-1, MAX_SAFE_REVISION + 1, float("inf")):
            candidate = deepcopy(fixture)
            candidate["revision"] = revision
            with self.subTest(revision=revision):
                with self.assertRaises(InvalidDocumentWireV1):
                    decode_document_v1("manuscript", candidate)

        for contract in ("manuscript", "story-world", "storyboards"):
            schema = json.loads(
                (CONTRACTS / "application-api" / contract / "v1.schema.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual(
                schema["properties"]["revision"],
                {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": MAX_SAFE_REVISION,
                },
            )

    def test_every_published_document_integer_has_explicit_safe_bounds(self):
        def integer_nodes(value, path="$"):
            if not isinstance(value, dict):
                return
            if value.get("type") == "integer":
                yield path, value
            for key, child in value.items():
                if isinstance(child, dict):
                    yield from integer_nodes(child, f"{path}/{key}")
                elif isinstance(child, list):
                    for index, item in enumerate(child):
                        yield from integer_nodes(item, f"{path}/{key}/{index}")

        for contract in ("manuscript", "story-world", "storyboards"):
            schema = json.loads(
                (CONTRACTS / "application-api" / contract / "v1.schema.json").read_text(
                    encoding="utf-8"
                )
            )
            for path, node in integer_nodes(schema):
                with self.subTest(contract=contract, path=path):
                    self.assertIn("minimum", node)
                    self.assertIn("maximum", node)
                    self.assertGreaterEqual(node["minimum"], -MAX_SAFE_REVISION)
                    self.assertLessEqual(node["maximum"], MAX_SAFE_REVISION)

    def test_place_display_round_trips_card_pin_and_legacy_omission(self):
        fixture = registered_fixture("application.story-world-wire")
        fixture["payload"]["nodes"][1]["placeDisplay"] = "card"
        pinned_place = deepcopy(fixture["payload"]["nodes"][1])
        pinned_place.update({"id": "lookout", "name": "Ausguck", "placeDisplay": "pin"})
        fixture["payload"]["nodes"].append(pinned_place)

        decoded = decode_document_v1("figures", fixture)
        self.assertNotIn("placeDisplay", decoded.payload["nodes"][0])
        self.assertEqual(decoded.payload["nodes"][1]["placeDisplay"], "card")
        self.assertEqual(decoded.payload["nodes"][2]["placeDisplay"], "pin")

        encoded = encode_document_v1("figures", decoded.payload, decoded.revision)
        self.assertNotIn("placeDisplay", encoded["payload"]["nodes"][0])
        self.assertEqual(encoded["payload"]["nodes"][1]["placeDisplay"], "card")
        self.assertEqual(encoded["payload"]["nodes"][2]["placeDisplay"], "pin")

    def test_malformed_payload_is_rejected_before_persistence(self):
        fixture = registered_fixture("application.story-world-wire")
        fixture["payload"]["nodes"][0]["x"] = "not-a-coordinate"
        with self.assertRaises(InvalidDocumentWireV1):
            decode_document_v1("figures", fixture)

        non_finite = registered_fixture("application.story-world-wire")
        non_finite["payload"]["nodes"][0]["x"] = float("nan")
        with self.assertRaises(InvalidDocumentWireV1):
            decode_document_v1("figures", non_finite)

        for place_display in ("marker", None, False, 1, [], {}):
            malformed_place = registered_fixture("application.story-world-wire")
            malformed_place["payload"]["nodes"][1]["placeDisplay"] = place_display
            with self.subTest(place_display=place_display):
                with self.assertRaises(InvalidDocumentWireV1):
                    decode_document_v1("figures", malformed_place)

        malformed_edges = []
        wrong_directed = registered_fixture("application.story-world-wire")
        wrong_directed["payload"]["edges"][0]["directed"] = "yes"
        malformed_edges.append(wrong_directed)
        wrong_active = registered_fixture("application.story-world-wire")
        wrong_active["payload"]["edges"][0]["active"] = "yes"
        malformed_edges.append(wrong_active)
        wrong_style = registered_fixture("application.story-world-wire")
        wrong_style["payload"]["edges"][0]["style"] = "wavy"
        malformed_edges.append(wrong_style)
        wrong_version_style = registered_fixture("application.story-world-wire")
        wrong_version_style["payload"]["edges"][0]["versions"][0]["style"] = "wavy"
        malformed_edges.append(wrong_version_style)
        wrong_color = registered_fixture("application.story-world-wire")
        wrong_color["payload"]["edges"][0]["color"] = "neon"
        malformed_edges.append(wrong_color)
        wrong_version_color = registered_fixture("application.story-world-wire")
        wrong_version_color["payload"]["edges"][0]["versions"][0]["color"] = "neon"
        malformed_edges.append(wrong_version_color)
        wrong_line_style = registered_fixture("application.story-world-wire")
        wrong_line_style["payload"]["edges"][0]["lineStyle"] = "wavy"
        malformed_edges.append(wrong_line_style)
        wrong_relationship_kind = registered_fixture("application.story-world-wire")
        wrong_relationship_kind["payload"]["edges"][0]["relationshipKind"] = "blood"
        malformed_edges.append(wrong_relationship_kind)
        wrong_version_line_style = registered_fixture("application.story-world-wire")
        wrong_version_line_style["payload"]["edges"][0]["versions"][0]["lineStyle"] = "wavy"
        malformed_edges.append(wrong_version_line_style)
        wrong_version_relationship_kind = registered_fixture("application.story-world-wire")
        wrong_version_relationship_kind["payload"]["edges"][0]["versions"][0][
            "relationshipKind"
        ] = "blood"
        malformed_edges.append(wrong_version_relationship_kind)
        non_string_line_style = registered_fixture("application.story-world-wire")
        non_string_line_style["payload"]["edges"][0]["lineStyle"] = []
        malformed_edges.append(non_string_line_style)
        non_string_version_relationship_kind = registered_fixture("application.story-world-wire")
        non_string_version_relationship_kind["payload"]["edges"][0]["versions"][0][
            "relationshipKind"
        ] = {}
        malformed_edges.append(non_string_version_relationship_kind)

        for candidate in malformed_edges:
            with self.subTest(edge=candidate["payload"]["edges"][0]):
                with self.assertRaises(InvalidDocumentWireV1):
                    decode_document_v1("figures", candidate)

        invalid_storyboard_color = registered_fixture("application.storyboards-wire")
        invalid_storyboard_color["payload"]["edges"][0]["color"] = "neon"
        with self.assertRaises(InvalidDocumentWireV1):
            decode_document_v1("storyboards", invalid_storyboard_color)

        invalid_storyboard_line_style = registered_fixture("application.storyboards-wire")
        invalid_storyboard_line_style["payload"]["edges"][0]["lineStyle"] = "wavy"
        with self.assertRaises(InvalidDocumentWireV1):
            decode_document_v1("storyboards", invalid_storyboard_line_style)

    def test_http_route_rejects_invalid_edges_and_unsafe_revision_headers_before_save(self):
        fixture = registered_fixture("application.story-world-wire")
        malformed = []
        for target, key, value in (
            (fixture["payload"]["edges"][0], "directed", "yes"),
            (fixture["payload"]["edges"][0], "active", "yes"),
            (fixture["payload"]["edges"][0]["versions"][0], "style", "wavy"),
        ):
            candidate = deepcopy(fixture)
            if target is fixture["payload"]["edges"][0]:
                candidate["payload"]["edges"][0][key] = value
            else:
                candidate["payload"]["edges"][0]["versions"][0][key] = value
            malformed.append(candidate)

        operations = MagicMock()
        app = SimpleNamespace(lock=RLock(), documents=operations, before_save=lambda *_: None)
        request = cast(
            Request,
            SimpleNamespace(
                db_path="world.sqlite3",
                world=SimpleNamespace(document_location="world-location"),
                session=SimpleNamespace(sub="author"),
            ),
        )
        for candidate in malformed:
            writer = SimpleNamespace(
                headers={"If-Match": '"4"'},
                _read_json_body=MagicMock(return_value=candidate),
                send_json=MagicMock(),
                send_api_error=MagicMock(),
                log_rejection=MagicMock(),
            )
            documents._write(writer, request, app, kind="figures")
            writer.send_api_error.assert_called_once_with(400, error_code="document.invalid_wire")
            writer.log_rejection.assert_called_once()
            event, fields = writer.log_rejection.call_args
            self.assertEqual(event, ("document.save_rejected",))
            # The domain validator judges the whole document and catches some of
            # these first; the wire check behind it names the key.
            self.assertIn(fields.pop("field"), {"/payload", "/payload/edges"})
            self.assertEqual(
                fields,
                {
                    "document": "figures",
                    "code": "document.invalid_wire",
                    "reason": "payload_invalid",
                },
            )

        for revision in (str(MAX_SAFE_REVISION + 1), "Infinity"):
            writer = SimpleNamespace(
                headers={"If-Match": f'"{revision}"'},
                _read_json_body=MagicMock(return_value=deepcopy(fixture)),
                send_json=MagicMock(),
                send_api_error=MagicMock(),
                log_rejection=MagicMock(),
            )
            documents._write(writer, request, app, kind="figures")
            writer.send_api_error.assert_called_once_with(
                400, error_code="document.invalid_revision"
            )
            writer.log_rejection.assert_called_once_with(
                "document.save_rejected",
                document="figures",
                code="document.invalid_revision",
                reason="if_match_invalid",
            )
        operations.save_with_status.assert_not_called()

    def test_http_route_produces_and_consumes_the_registered_envelope(self):
        fixture = registered_fixture("application.manuscript-wire")
        operations = MagicMock()
        operations.load.return_value = SimpleNamespace(
            state=deepcopy(fixture["payload"]), revision=fixture["revision"]
        )
        operations.save_with_status.return_value = DocumentSaveResult(fixture["revision"] + 1)
        app = SimpleNamespace(lock=RLock(), documents=operations, before_save=lambda *_: None)
        request = cast(
            Request,
            SimpleNamespace(
                db_path="world.sqlite3",
                world=SimpleNamespace(document_location="world-location"),
                session=SimpleNamespace(sub="author"),
            ),
        )
        reader = SimpleNamespace(send_json=MagicMock())

        documents._read(reader, request, app, kind="manuscript")

        reader.send_json.assert_called_once_with(
            fixture, headers={"ETag": f'"{fixture["revision"]}"'}
        )

        writer = SimpleNamespace(
            headers={"If-Match": f'"{fixture["revision"]}"'},
            _read_json_body=MagicMock(return_value=deepcopy(fixture)),
            send_json=MagicMock(),
        )
        documents._write(writer, request, app, kind="manuscript")

        operations.save_with_status.assert_called_once_with(
            "manuscript", fixture["payload"], fixture["revision"], "world-location", writer=None
        )
        writer.send_json.assert_called_once()


class ChapterIntegerCanonicalizationTests(unittest.TestCase):
    locations = ("active", "trash")
    collections = ("noteReferences", "noteMarks", "mentions", "marks")

    def fixture(self, location):
        fixture = registered_fixture("application.manuscript-wire")
        chapter = fixture["payload"]["chapters"][0]
        chapter.update(
            {
                "body": "😀ab",
                "note": "😀ab",
                "noteReferences": [
                    {
                        "id": "reference-b",
                        "target": {"kind": "entity", "id": "mara"},
                        "from": 3.0,
                        "to": 4.0,
                        "surface": "b",
                        "paragraph": 2.0,
                        "offset": 3.0,
                    },
                    {
                        "id": "reference-face",
                        "target": {"kind": "entity", "id": "mara"},
                        "from": 0.0,
                        "to": 2.0,
                        "surface": "😀",
                    },
                ],
                "noteMarks": [
                    {"from": 2.0, "to": 3.0, "kind": "bold"},
                    {"from": 0.0, "to": 4.0, "kind": "heading", "level": 2.0},
                ],
                "mentions": [
                    {
                        "id": "mention-b",
                        "elementId": "mara",
                        "from": 3.0,
                        "to": 4.0,
                        "surface": "b",
                        "source": "deterministic",
                        "confidence": 1.0,
                    },
                    {
                        "id": "mention-face",
                        "elementId": "mara",
                        "from": 0.0,
                        "to": 2.0,
                        "surface": "😀",
                        "source": "deterministic",
                        "confidence": 1.0,
                    },
                ],
                "marks": [
                    {"from": 2.0, "to": 3.0, "kind": "bold"},
                    {"from": 0.0, "to": 2.0, "kind": "italic"},
                ],
                "extension": {"from": 0.0, "to": 2.0, "level": 2.0},
                "treeItem": {"position": 1.0},
            }
        )
        for collection in self.collections:
            for item in chapter[collection]:
                item["extension"] = {"from": 0.0}
        if location == "trash":
            deleted = fixture["payload"]["trash"][0]
            chapter = deepcopy(chapter)
            chapter["id"] = deleted["chapter"]["id"]
            deleted["chapter"] = chapter
        fixture["payload"]["trash"][0]["treeItem"]["position"] = 0.0
        return fixture

    def chapter(self, fixture, location):
        payload = fixture["payload"]
        return payload["chapters"][0] if location == "active" else payload["trash"][0]["chapter"]

    def outputs(self, fixture):
        yield "decode", lambda: decode_document_v1("manuscript", fixture).to_mapping()
        yield (
            "encode",
            lambda: encode_document_v1("manuscript", fixture["payload"], fixture["revision"]),
        )

    def assert_rejected_without_mutation(self, fixture, message):
        before = deepcopy(fixture)
        for operation, produce in self.outputs(fixture):
            with self.subTest(operation=operation):
                with self.assertRaises(InvalidDocumentWireV1) as raised:
                    produce()
                self.assertEqual(str(raised.exception), message)
                self.assertEqual(fixture, before)
                self.assertEqual(repr(fixture), repr(before))

    def test_active_and_trash_integer_types_sorting_extensions_and_detachment(self):
        for location in self.locations:
            fixture = self.fixture(location)
            before = deepcopy(fixture)
            expected = deepcopy(self.chapter(fixture, location))
            for collection in self.collections:
                for item in expected[collection]:
                    for key in ("from", "to", "level"):
                        if key in item:
                            item[key] = int(item[key])
            expected["noteMarks"].reverse()
            for operation, produce in self.outputs(fixture):
                with self.subTest(location=location, operation=operation):
                    output = produce()
                    chapter = self.chapter(output, location)
                    self.assertEqual(chapter, expected)
                    for collection in self.collections:
                        for item in chapter[collection]:
                            self.assertIs(type(item["from"]), int)
                            self.assertIs(type(item["to"]), int)
                            if "level" in item:
                                self.assertIs(type(item["level"]), int)
                            self.assertIs(type(item["extension"]["from"]), float)
                    self.assertIs(type(chapter["noteReferences"][0]["paragraph"]), float)
                    self.assertIs(type(chapter["noteReferences"][0]["offset"]), float)
                    self.assertIs(type(chapter["mentions"][0]["confidence"]), float)
                    self.assertIs(type(chapter["treeItem"]["position"]), float)
                    self.assertIs(type(output["payload"]["trash"][0]["treeItem"]["position"]), int)
                    chapter["extension"]["from"] = "changed"
                    chapter["noteReferences"][0]["extension"]["from"] = "changed"
                    self.assertEqual(fixture, before)
                    self.assertEqual(repr(fixture), repr(before))
                    self.assertIs(type(self.chapter(fixture, location)["marks"][0]["from"]), float)

    def test_range_and_heading_integer_rejections_preserve_input(self):
        for location in self.locations:
            for collection in self.collections:
                for key in ("from", "to"):
                    for value, message in (
                        *(
                            (value, "document wire integer is invalid")
                            for value in (
                                True,
                                False,
                                None,
                                "1",
                                [],
                                {},
                                0.5,
                                float("nan"),
                                float("inf"),
                            )
                        ),
                        (-1, "document wire integer is outside the safe range"),
                        (MAX_SAFE_REVISION + 1, "document wire integer is outside the safe range"),
                        (
                            float(MAX_SAFE_REVISION + 1),
                            "document wire integer is outside the safe range",
                        ),
                        (MAX_SAFE_REVISION, "document payload is invalid"),
                    ):
                        fixture = self.fixture(location)
                        self.chapter(fixture, location)[collection][0][key] = value
                        with self.subTest(
                            location=location, collection=collection, key=key, value=value
                        ):
                            self.assert_rejected_without_mutation(fixture, message)
                    fixture = self.fixture(location)
                    del self.chapter(fixture, location)[collection][0][key]
                    with self.subTest(location=location, collection=collection, missing=key):
                        self.assert_rejected_without_mutation(
                            fixture, "document payload is invalid"
                        )
                fixture = self.fixture(location)
                self.chapter(fixture, location)[collection][0]["to"] = 0
                with self.subTest(location=location, collection=collection, minimum="to"):
                    self.assert_rejected_without_mutation(
                        fixture, "document wire integer is outside the safe range"
                    )
            for value in (True, None, "2", 1.5, 0, 4, MAX_SAFE_REVISION):
                fixture = self.fixture(location)
                self.chapter(fixture, location)["noteMarks"][1]["level"] = value
                message = (
                    "document wire integer is outside the safe range"
                    if type(value) is int
                    else "document wire integer is invalid"
                )
                with self.subTest(location=location, level=value):
                    self.assert_rejected_without_mutation(fixture, message)
            fixture = self.fixture(location)
            del self.chapter(fixture, location)["noteMarks"][1]["level"]
            self.assert_rejected_without_mutation(fixture, "document payload is invalid")

    def test_minimum_ranges_and_heading_level_endpoints_are_accepted(self):
        for location in self.locations:
            for level in (1.0, 3.0):
                fixture = self.fixture(location)
                chapter = self.chapter(fixture, location)
                chapter.update({"body": "a", "note": "a"})
                for collection in self.collections:
                    item = deepcopy(chapter[collection][-1])
                    item.update({"from": 0.0, "to": 1.0})
                    if collection in ("noteReferences", "mentions"):
                        item["surface"] = "a"
                    if collection == "noteMarks":
                        item["level"] = level
                    chapter[collection] = [item]
                for operation, produce in self.outputs(fixture):
                    with self.subTest(location=location, level=level, operation=operation):
                        result = self.chapter(produce(), location)
                        for collection in self.collections:
                            self.assertIs(type(result[collection][0]["from"]), int)
                            self.assertIs(type(result[collection][0]["to"]), int)
                        self.assertIs(type(result["noteMarks"][0]["level"]), int)

    def test_absent_collections_and_malformed_containers_keep_existing_guards(self):
        for location in self.locations:
            for collection in self.collections:
                fixture = self.fixture(location)
                del self.chapter(fixture, location)[collection]
                for operation, produce in self.outputs(fixture):
                    with self.subTest(
                        location=location, collection=collection, operation=operation
                    ):
                        self.assertNotIn(collection, self.chapter(produce(), location))
                for value in (None, {}, "bad", 1, [None], ["bad"], [{}]):
                    fixture = self.fixture(location)
                    self.chapter(fixture, location)[collection] = value
                    with self.subTest(location=location, collection=collection, value=value):
                        self.assert_rejected_without_mutation(
                            fixture, "document payload is invalid"
                        )
            for path in (
                "/payload/chapters",
                "/payload/chapters/0",
                "/payload/trash",
                "/payload/trash/0",
                "/payload/trash/0/chapter",
                "/payload/trash/0/treeItem",
            ):
                fixture = mutate(self.fixture(location), path, "set", None)
                with self.subTest(location=location, path=path):
                    self.assert_rejected_without_mutation(fixture, "document payload is invalid")

    def test_astral_range_boundaries_are_checked_in_active_and_trash_chapters(self):
        for location in self.locations:
            for collection in self.collections:
                for key in ("from", "to"):
                    fixture = self.fixture(location)
                    self.chapter(fixture, location)[collection][-1][key] = 1.0
                    with self.subTest(location=location, collection=collection, key=key):
                        self.assert_rejected_without_mutation(
                            fixture, "document payload is invalid"
                        )

    def test_chapter_collection_error_precedence_is_unchanged(self):
        for location in self.locations:
            fixture = self.fixture(location)
            chapter = self.chapter(fixture, location)
            chapter["noteReferences"][0]["from"] = True
            chapter["noteMarks"][0]["from"] = -1
            chapter["mentions"][0]["from"] = True
            chapter["marks"][0]["from"] = -1
            for collection, message in (
                ("noteReferences", "document wire integer is invalid"),
                ("noteMarks", "document wire integer is outside the safe range"),
                ("mentions", "document wire integer is invalid"),
                ("marks", "document wire integer is outside the safe range"),
            ):
                with self.subTest(location=location, first_invalid=collection):
                    self.assert_rejected_without_mutation(fixture, message)
                chapter[collection] = []

    def test_outer_traversal_and_trash_tree_position_error_precedence(self):
        fixture = self.fixture("trash")
        active = self.chapter(fixture, "active")
        trash = self.chapter(fixture, "trash")
        fixture["payload"]["bookLayout"]["version"] = True
        active["noteReferences"][0]["from"] = -1
        trash["noteReferences"][0]["from"] = True
        fixture["payload"]["trash"][0]["treeItem"]["position"] = -1
        for message, owner, key, restored in (
            ("document wire integer is invalid", fixture["payload"]["bookLayout"], "version", 1),
            ("document wire integer is outside the safe range", active, "noteReferences", []),
            ("document wire integer is invalid", trash, "noteReferences", []),
            (
                "document wire integer is outside the safe range",
                fixture["payload"]["trash"][0]["treeItem"],
                "position",
                0,
            ),
        ):
            self.assert_rejected_without_mutation(fixture, message)
            owner[key] = restored

    def test_trash_tree_position_safe_integer_endpoints_remain_canonical(self):
        for value in (0.0, MAX_SAFE_REVISION, float(MAX_SAFE_REVISION)):
            fixture = self.fixture("trash")
            fixture["payload"]["trash"][0]["treeItem"]["position"] = value
            before = deepcopy(fixture)
            for operation, produce in self.outputs(fixture):
                with self.subTest(value=value, operation=operation):
                    position = produce()["payload"]["trash"][0]["treeItem"]["position"]
                    self.assertEqual(position, int(value))
                    self.assertIs(type(position), int)
                    self.assertEqual(repr(fixture), repr(before))
        fixture["payload"]["trash"][0]["treeItem"]["position"] = MAX_SAFE_REVISION + 1
        self.assert_rejected_without_mutation(
            fixture, "document wire integer is outside the safe range"
        )

    def test_range_members_precede_later_members_and_heading_levels(self):
        for location in self.locations:
            for collection in self.collections:
                fixture = self.fixture(location)
                item = self.chapter(fixture, location)[collection][0]
                item.update({"from": True, "to": -1})
                with self.subTest(location=location, collection=collection):
                    self.assert_rejected_without_mutation(
                        fixture, "document wire integer is invalid"
                    )
                    item["from"] = 0.0
                    self.assert_rejected_without_mutation(
                        fixture, "document wire integer is outside the safe range"
                    )
            fixture = self.fixture(location)
            heading = self.chapter(fixture, location)["noteMarks"][1]
            heading.update({"to": -1, "level": True})
            self.assert_rejected_without_mutation(
                fixture, "document wire integer is outside the safe range"
            )
            heading["to"] = 4.0
            self.assert_rejected_without_mutation(fixture, "document wire integer is invalid")


if __name__ == "__main__":
    unittest.main()
