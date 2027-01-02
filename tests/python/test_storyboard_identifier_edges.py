"""Which characters are white space at the edges of a Storyboard id (T-645).

The wire schema and the client take the ECMAScript set; the server has to take the same one for
new input and still read what an earlier release stored.
"""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from threading import RLock
from types import SimpleNamespace
from typing import cast
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.application import InvalidDocumentWireV1, decode_document_v1, encode_document_v1
from quiltor.application.document_wire_v1 import DocumentKind
from quiltor.application.documents.types import DocumentSaveResult
from quiltor.application.documents.use_cases import DocumentUseCases, InvalidDocumentState
from quiltor.delivery.http.routes import Request, documents
from quiltor.domain.manuscript import valid_story_time_reference
from quiltor.domain.storyboard import valid_storyboard_document
from quiltor.infrastructure.persistence.sqlite import schema, storyboards

FIXTURES = Path(__file__).resolve().parents[2] / "contracts" / "fixtures"
TABLE = FIXTURES / "storyboard-identifier-edges.json"
WIRE = FIXTURES / "application-api" / "storyboards" / "wire.v1.json"
MANUSCRIPT_WIRE = FIXTURES / "application-api" / "manuscript" / "wire.v1.json"

# Accepted by every release up to v3.26.3, refused as new input since.
STORED_ONLY_ID = "\ufeffgroup-note-ref-opening"


def wire_with_reference_id(row: dict) -> dict:
    wire = json.loads(WIRE.read_text(encoding="utf-8"))
    reference = wire["payload"]["nodes"][3]["noteReferences"][0]
    if "repeat" in row:
        reference["id"] = row["repeat"] * row["count"]
    elif "value" in row:
        reference["id"] = row["value"]
    else:
        del reference["id"]
    return wire


def stored_document() -> dict:
    """The fixture document with U+FEFF at the edge of every local id and reference to one."""

    text = WIRE.read_text(encoding="utf-8")
    document = json.loads(text)["payload"]
    rows = [*document["boards"], *document["nodes"], *document["edges"]]
    for node in document["nodes"]:
        rows += node.get("noteReferences", [])
    for local_id in {row["id"] for row in rows}:
        text = text.replace(f'"{local_id}"', f'"\\ufeff{local_id}"')
    return json.loads(text)["payload"]


def document_use_cases() -> tuple[DocumentUseCases, MagicMock]:
    ports = MagicMock()
    ports.save.return_value = DocumentSaveResult(4)
    use_cases = DocumentUseCases(
        documents=ports,
        local_backups=MagicMock(),
        observer=MagicMock(),
        map_images=MagicMock(),
    )
    return use_cases, ports


def put(kind: DocumentKind, envelope: dict) -> tuple[SimpleNamespace, MagicMock]:
    """One PUT through the route and the real use case, over mocked storage."""

    handler = SimpleNamespace(
        headers={},
        _read_json_body=MagicMock(return_value=envelope),
        send_json=MagicMock(),
        send_api_error=MagicMock(),
        log_rejection=MagicMock(),
    )
    request = cast(
        Request,
        SimpleNamespace(
            db_path="world.sqlite3",
            world=SimpleNamespace(document_location=MagicMock()),
            session=SimpleNamespace(sub="author"),
        ),
    )
    use_cases, ports = document_use_cases()
    with patch("builtins.print"):
        documents._write(
            handler,
            request,
            SimpleNamespace(lock=RLock(), documents=use_cases, before_save=lambda *_: None),
            kind=kind,
        )
    return handler, ports


class StoryboardIdentifierEdgeTests(unittest.TestCase):
    def test_the_server_gives_the_listed_verdict_for_every_probe_id(self) -> None:
        rows = json.loads(TABLE.read_text(encoding="utf-8"))
        self.assertEqual(len(rows), 143)
        for row in rows:
            with self.subTest(case=row["case"]):
                wire = wire_with_reference_id(row)
                if row["expect"] == "accept":
                    decode_document_v1("storyboards", wire)
                else:
                    with self.assertRaises(InvalidDocumentWireV1):
                        decode_document_v1("storyboards", wire)

    def test_new_input_is_judged_strictly_at_every_id_field(self) -> None:
        def payload() -> dict:
            document = json.loads(WIRE.read_text(encoding="utf-8"))["payload"]
            document["boards"].append({"id": "spare-board", "title": "Spare"})
            document["nodes"].append(
                {
                    "id": "spare-node",
                    "boardId": "main-storyboard",
                    "kind": "note",
                    "x": 0,
                    "y": 0,
                    "text": "",
                }
            )
            return document

        # The spare board and node are referenced nowhere, so only their own rule judges them.
        # boardId and the endpoints are left out: a reference can only name an id that already
        # passed this rule, and any other value is refused by membership, rule or no rule.
        fields = (
            ("boards", -1, "id"),
            ("nodes", -1, "id"),
            ("edges", 0, "id"),
        )
        self.assertTrue(valid_storyboard_document(payload()))
        for collection, index, field in fields:
            with self.subTest(field=f"{collection}.{field}"):
                document = payload()
                row = document[collection][index]
                row[field] = "\ufeff" + row[field]
                self.assertFalse(valid_storyboard_document(document))

    def test_the_stored_rule_keeps_the_length_bounds_of_an_id(self) -> None:
        for reference_id in ("", "x" * 501, "\ufeff" + "x" * 500):
            with self.subTest(length=len(reference_id)):
                document = stored_document()
                document["nodes"][3]["noteReferences"][0]["id"] = reference_id
                self.assertFalse(valid_storyboard_document(document, stored=True))

    def test_the_stored_rule_keeps_the_length_bounds_of_a_moment_id(self) -> None:
        for moment_id in ("", "x" * 201, "\ufeff" + "x" * 200):
            with self.subTest(length=len(moment_id)):
                reference = {"startMomentId": moment_id}
                self.assertFalse(valid_story_time_reference(reference, stored=True))

    def test_the_http_save_refuses_an_edge_byte_order_mark(self) -> None:
        payload = json.loads(WIRE.read_text(encoding="utf-8"))
        status, ports = put("storyboards", payload)
        ports.save.assert_called_once()
        status.send_api_error.assert_not_called()

        payload["payload"]["nodes"][3]["noteReferences"][0]["id"] = STORED_ONLY_ID
        status, ports = put("storyboards", payload)
        status.send_api_error.assert_called_once_with(400, error_code="document.invalid_wire")
        ports.save.assert_not_called()

    def test_the_save_use_case_refuses_an_edge_byte_order_mark(self) -> None:
        manuscript = json.loads(MANUSCRIPT_WIRE.read_text(encoding="utf-8"))["payload"]
        manuscript["chapters"][0]["storyTime"]["startMomentId"] = "\ufeffarrival"
        cases: tuple[tuple[DocumentKind, dict], ...] = (
            ("storyboards", stored_document()),
            ("manuscript", manuscript),
        )
        for kind, state in cases:
            with self.subTest(kind=kind):
                use_cases, ports = document_use_cases()
                with self.assertRaises(InvalidDocumentState) as refused:
                    use_cases.save_with_status(kind, state, None, MagicMock())
                # The validator's refusal, not the story-time one that derives from it and
                # would follow from the mocked counterpart.
                self.assertIs(type(refused.exception), InvalidDocumentState)
                ports.save.assert_not_called()

    def test_a_stored_world_with_an_id_of_an_earlier_release_stays_readable(self) -> None:
        document = stored_document()
        self.assertFalse(valid_storyboard_document(document))
        with tempfile.TemporaryDirectory() as directory:
            database = Path(directory) / "quiltor.db"
            schema.initialize(database)
            # The project archive import writes such a document back.
            storyboards.save(document, db_path=database)
            loaded = storyboards.load(database)
        self.assertEqual(loaded["nodes"][3]["noteReferences"][0]["id"], STORED_ONLY_ID)
        envelope = encode_document_v1("storyboards", loaded)
        self.assertEqual(envelope["payload"], loaded)
        with self.assertRaises(InvalidDocumentWireV1):
            decode_document_v1("storyboards", envelope)

    def test_a_stored_document_may_not_hold_an_id_no_release_accepted(self) -> None:
        document = stored_document()
        document["boards"][0]["title"] = "Main"
        document["nodes"][3]["noteReferences"][0]["id"] = " group-note-ref-opening"
        self.assertFalse(valid_storyboard_document(document, stored=True))


if __name__ == "__main__":
    unittest.main()
