"""T-428 DRAFT: the server recognises its own save when the answer was lost (plan r2).

Only over HTTP, so nothing here depends on the signature the implementation chooses.
test_red_*: must fail before T-428. test_green_*: passes before and must keep passing.
"""

from __future__ import annotations

import copy
import json
import sqlite3
from contextlib import closing
from pathlib import Path

from quiltor.infrastructure.persistence.sqlite import config, revisions
from tests.python.test_server_logging import _LiveServer

A, B, C = "writer-aaaa-0001", "writer-bbbb-0002", "writer-cccc-0003"
KINDS = {
    "manuscript": "/api/manuscript",
    "figures": "/api/state",
    "storyboards": "/api/storyboards",
}


class SaveContinuationTests(_LiveServer):
    def setUp(self):
        super().setUp()
        self.template = {kind: self.read(kind) for kind in KINDS}
        self.base = {kind: self.template[kind]["revision"] for kind in KINDS}
        # The whole payload: a fresh world's structure names its own first chapter.
        self.template["manuscript"]["payload"] = {
            "chapters": [{"id": "chapter-1", "title": "Am Hafen", "body": "", "note": ""}]
        }
        # A world without elements has no text to tell two saves apart by.
        self.template["figures"]["payload"]["nodes"] = [
            {"id": "figure-1", "x": 10, "y": 20, "type": "person", "name": ""}
        ]

    # ---------------------------------------------------------------- helpers
    def url(self, kind="manuscript"):
        return f"{KINDS[kind]}?world={self.world_id}"

    def read(self, kind="manuscript"):
        status, _, raw = self.request("GET", self.url(kind))
        self.assertEqual(status, 200, raw[:300])
        return json.loads(raw)

    def put(self, text, expected, save=None, continues=None, kind="manuscript", **extra):
        envelope = copy.deepcopy(self.template[kind])
        envelope["revision"] = expected
        payload = envelope["payload"]
        if kind == "manuscript":
            payload["chapters"][0]["body"] = text
        elif kind == "figures":
            payload["nodes"][0]["name"] = text
        else:
            payload["boards"][0]["title"] = text
        payload.update(extra)
        headers = {"If-Match": f'"{expected}"'}
        if save:
            headers["Quiltor-Save"] = save
        if continues:
            headers["Quiltor-Save-Continues"] = continues
        status, _, raw = self.request("PUT", self.url(kind), envelope, headers)
        return status, json.loads(raw)

    def text(self, kind="manuscript"):
        payload = self.read(kind)["payload"]
        if kind == "manuscript":
            return payload["chapters"][0]["body"]
        if kind == "figures":
            return payload["nodes"][0]["name"]
        return payload["boards"][0]["title"]

    def ok(self, answer):
        self.assertEqual(answer[0], 200, answer[1])
        return answer[1]["revision"]

    def conflict(self, answer, text):
        self.assertEqual(answer[0], 409, answer[1])
        self.assertEqual(self.text(), text)

    def database(self) -> Path:
        found = list(Path(self.temp.name).rglob(f"{self.world_id}.sqlite3"))
        worlds = config.SQLitePaths.from_data_directory(Path(self.temp.name)).worlds
        self.assertIn(worlds / f"{self.world_id}.sqlite3", found)
        return worlds / f"{self.world_id}.sqlite3"

    def receipt(self, kind="manuscript"):
        with closing(sqlite3.connect(self.database())) as connection:
            row = connection.execute(
                "SELECT value FROM meta WHERE key=?", (f"{kind}_last_save",)
            ).fetchone()
        return json.loads(row[0]) if row else None

    # ------------------------------------------------------------- own saves
    def test_red_continuation_is_saved_for_every_document(self):
        for kind in KINDS:
            with self.subTest(kind=kind):
                n = self.base[kind]
                first = self.ok(self.put("Eins A", n, f"{A}:1", kind=kind))
                second = self.ok(self.put("Eins AB", n, f"{A}:2", kind=kind))
                self.assertEqual((second, self.text(kind)), (first + 1, "Eins AB"))

    def test_red_answer_lost_twice_keeps_the_same_base(self):
        n = self.base["manuscript"]
        for seq, text in ((1, "1"), (2, "12"), (3, "123")):
            self.ok(self.put(text, n, f"{A}:{seq}"))
        self.assertEqual(self.text(), "123")
        self.assertEqual(self.receipt(), {"writer": A, "seq": 3, "base": n, "revision": n + 3})

    def test_red_same_seq_writes_nothing(self):
        n = self.base["manuscript"]
        first = self.ok(self.put("Eins", n, f"{A}:1"))
        # The differing text shows whether the second one was written.
        self.assertEqual(self.ok(self.put("NICHT SCHREIBEN", n, f"{A}:1")), first)
        self.assertEqual((self.text(), self.read()["revision"]), ("Eins", first))

    # --------------------------------------------------------- real conflicts
    def test_green_foreign_writer(self):
        n = self.base["manuscript"]
        self.ok(self.put("A", n, f"{A}:1"))
        self.conflict(self.put("B", n, f"{B}:2"), "A")

    def test_green_no_header(self):
        n = self.base["manuscript"]
        self.ok(self.put("A", n, f"{A}:1"))
        self.conflict(self.put("ohne", n), "A")

    def test_green_a_lost_b_saved_a_repeats(self):
        n = self.base["manuscript"]
        first = self.ok(self.put("A", n, f"{A}:1"))
        self.ok(self.put("B", first, f"{B}:1"))
        self.conflict(self.put("A wieder", n, f"{A}:2"), "B")

    def test_green_write_without_header_in_between(self):
        n = self.base["manuscript"]
        first = self.ok(self.put("A", n, f"{A}:1"))
        self.ok(self.put("ohne Kopf", first))
        self.conflict(self.put("A wieder", n, f"{A}:2"), "ohne Kopf")

    def test_green_wrong_base(self):
        n = self.base["manuscript"]
        first = self.ok(self.put("A", n, f"{A}:1"))
        self.ok(self.put("AA", first, f"{A}:2"))
        self.conflict(self.put("alt", n, f"{A}:3"), "AA")

    def test_green_late_smaller_seq(self):
        n = self.base["manuscript"]
        self.ok(self.put("neu", n, f"{A}:5"))
        self.conflict(self.put("alt", n, f"{A}:4"), "neu")

    # --------------------------------------------------------------- receipts
    def test_red_write_without_header_deletes_the_receipt(self):
        n = self.base["manuscript"]
        first = self.ok(self.put("A", n, f"{A}:1"))
        self.assertIsNotNone(self.receipt(), "a save with the header leaves a receipt")
        self.ok(self.put("ohne", first))
        self.assertIsNone(self.receipt())

    def test_red_failed_save_leaves_the_old_receipt(self):
        n = self.base["manuscript"]
        first = self.ok(self.put("A", n, f"{A}:1"))
        chapter = {"id": "chapter-1", "title": "T", "body": "x", "note": ""}
        broken = [{**chapter, "storyTime": {"startMomentId": "kein-solcher-moment"}}]
        status, body = self.put("x", first, f"{A}:2", chapters=broken)
        self.assertEqual(status, 400, body)
        receipt = self.receipt()
        self.assertIsNotNone(receipt, "a save with the header leaves a receipt")
        self.assertEqual(receipt["seq"], 1)

    def test_green_version_restore_then_old_editor_conflicts(self):
        n = self.base["manuscript"]
        base = self.ok(self.put("alt", n, f"{A}:1"))
        body = {"worldId": self.world_id, "message": "v1"}
        status, _, raw = self.request("POST", "/api/backup", body)
        self.assertEqual(status, 200, raw)
        self.ok(self.put("neu", base, f"{A}:2"))
        _, _, raw = self.request("GET", f"/api/history?world={self.world_id}")
        version = json.loads(raw)["commits"][0]["hash"]
        status, _, raw = self.request(
            "POST", f"/api/history/restore?world={self.world_id}", {"id": version}
        )
        self.assertEqual(status, 200, raw)
        self.conflict(self.put("alter Editor", base, f"{A}:3"), "alt")

    def test_red_advance_restore_deletes_all_three_receipts(self):
        for kind in KINDS:
            self.ok(self.put("A", self.base[kind], f"{A}:1", kind=kind))
            self.assertIsNotNone(self.receipt(kind), "a save with the header leaves a receipt")
        revisions.advance_restore_revisions({}, db_path=self.database())
        self.assertEqual([self.receipt(kind) for kind in KINDS], [None, None, None])

    # ------------------------------------------------------------ header form
    def test_green_invalid_header_never_prevents_a_save(self):
        bad = (
            "x",
            ":",
            "short:1",
            f"{A}:0",
            f"{A}:-1",
            f"{A}:1.5",
            f"{A}:x",
            f"{A}:{2**53}",
            "a" * 65 + ":1",
            "mit leer zeichen:1",
            f"{A}:1:2",
            f"{A}:" + "9" * 5000,
        )
        for header in bad:
            with self.subTest(header=header[:40]):
                expected = self.read()["revision"]
                self.ok(self.put("erster", expected, header))
                self.assertIsNone(self.receipt())
                self.assertEqual(self.put("zweiter", expected, header)[0], 409)

    # ------------------------------------------------- continues, after a reload
    def test_red_continues_with_equal_or_larger_seq(self):
        for seq in (3, 4):
            with self.subTest(seq=seq):
                n = self.read()["revision"]
                self.ok(self.put("vorher", n, f"{A}:3"))
                self.ok(self.put("Entwurf", n, f"{B}:1", f"{A}:{seq}"))
                self.assertEqual(self.text(), "Entwurf")
                receipt = self.receipt()
                self.assertEqual((receipt["writer"], receipt["base"]), (B, n))

    def test_red_second_entry_counts(self):
        n = self.base["manuscript"]
        self.ok(self.put("vorher", n, f"{A}:3"))
        self.ok(self.put("Entwurf", n, f"{B}:1", f"{C}:9, {A}:3"))
        self.assertEqual(self.text(), "Entwurf")

    def test_red_repeated_takeover_writes_once(self):
        n = self.base["manuscript"]
        self.ok(self.put("vorher", n, f"{A}:3"))
        first = self.ok(self.put("Entwurf", n, f"{B}:1", f"{A}:3"))
        self.assertEqual(self.ok(self.put("Entwurf", n, f"{B}:1", f"{A}:3")), first)

    def test_green_continues_refused(self):
        cases = {
            "smaller seq": f"{A}:2",
            "foreign entry": f"{C}:9",
            "more than four": ", ".join([f"writer-dddd-000{i}:1" for i in range(4)] + [f"{A}:3"]),
            "invalid": f"{A}:x",
        }
        for name, continues in cases.items():
            with self.subTest(name=name):
                n = self.read()["revision"]
                self.ok(self.put("vorher", n, f"{A}:3"))
                self.conflict(self.put("Entwurf", n, f"{B}:1", continues), "vorher")

    def test_green_continues_after_a_foreign_save(self):
        n = self.base["manuscript"]
        first = self.ok(self.put("A", n, f"{A}:1"))
        self.ok(self.put("C", first, f"{C}:1"))
        self.conflict(self.put("Entwurf", n, f"{B}:1", f"{A}:1"), "C")
