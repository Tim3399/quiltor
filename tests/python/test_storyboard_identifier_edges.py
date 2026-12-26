"""Which characters are white space at the edges of a Storyboard id (T-645).

The wire schema and the client take the ECMAScript set; the server has to take the same one for
new input and still read what an earlier release stored.
"""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

import _isolation  # noqa: F401

from quiltor.application import InvalidDocumentWireV1, decode_document_v1, encode_document_v1
from quiltor.domain.storyboard import valid_storyboard_document
from quiltor.infrastructure.persistence.sqlite import schema, storyboards

FIXTURES = Path(__file__).resolve().parents[2] / "contracts" / "fixtures"
TABLE = FIXTURES / "storyboard-identifier-edges.json"
WIRE = FIXTURES / "application-api" / "storyboards" / "wire.v1.json"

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
    """The fixture document with U+FEFF at the edge of every kind of local id."""

    text = WIRE.read_text(encoding="utf-8")
    for local_id in (
        "plot-board",
        "board-link-plot",
        "edge-note-to-mara",
        "group-note-ref-opening",
    ):
        text = text.replace(f'"{local_id}"', f'"\\ufeff{local_id}"')
    return json.loads(text)["payload"]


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

    def test_a_stored_world_with_an_id_of_an_earlier_release_stays_readable(self) -> None:
        document = stored_document()
        self.assertFalse(valid_storyboard_document(document))
        with tempfile.TemporaryDirectory() as directory:
            database = Path(directory) / "quiltor.db"
            schema.initialize(database)
            # A revision restore and an archive import write such a document back.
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
