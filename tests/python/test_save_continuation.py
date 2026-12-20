"""T-428: the server recognises its own save when the answer was lost.

Over HTTP wherever possible: the rules belong to the request, not to a function. A page
names itself in `Quiltor-Save`; a draft taken over after a reload also names the earlier
saves it contains, in `Quiltor-Save-Continues`.
"""

from __future__ import annotations

import copy
import json
import sqlite3
from contextlib import closing
from pathlib import Path
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.infrastructure.persistence.sqlite import config, revisions
from tests.python.test_cloud_sync_application import _Remote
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

    def database(self, root: Path | None = None) -> Path:
        # Both sides resolved: on macOS /var links to /private/var, and a Windows runner's
        # temp path carries the 8.3 short name RUNNER~1; SQLitePaths resolves, rglob not.
        root = Path(self.temp.name) if root is None else root
        name = f"{self.world_id}.sqlite3"
        found = [path.resolve() for path in root.rglob(name)]
        worlds = config.SQLitePaths.from_data_directory(root).worlds
        self.assertIn((worlds / name).resolve(), found)
        return worlds / name

    def test_database_is_found_through_a_linked_data_directory(self):
        # T-483: the data directory reached through a link, as on macOS and the Windows runner.
        import os
        import subprocess
        import tempfile

        holder = tempfile.mkdtemp()
        link = Path(holder) / "linked"
        try:
            if os.name == "nt":
                made = subprocess.run(
                    ["cmd", "/c", "mklink", "/J", str(link), self.temp.name],
                    capture_output=True,
                )
                if made.returncode:
                    self.skipTest("no junction could be made")
            else:
                link.symlink_to(self.temp.name, target_is_directory=True)
            self.ok(self.put("Eins A", self.base["manuscript"], f"{A}:1"))
            self.assertEqual(self.database(link).resolve(), self.database().resolve())
        finally:
            if link.exists() or link.is_symlink():
                os.rmdir(link) if os.name == "nt" else link.unlink()
            os.rmdir(holder)

    def receipt(self, kind="manuscript"):
        with closing(sqlite3.connect(self.database())) as connection:
            row = connection.execute(
                "SELECT value FROM meta WHERE key=?", (f"{kind}_last_save",)
            ).fetchone()
        return json.loads(row[0]) if row else None

    # ------------------------------------------------------------- own saves
    def test_continuation_is_saved_for_every_document(self):
        for kind in KINDS:
            with self.subTest(kind=kind):
                n = self.base[kind]
                first = self.ok(self.put("Eins A", n, f"{A}:1", kind=kind))
                second = self.ok(self.put("Eins AB", n, f"{A}:2", kind=kind))
                self.assertEqual((second, self.text(kind)), (first + 1, "Eins AB"))

    def test_answer_lost_twice_keeps_the_same_base(self):
        n = self.base["manuscript"]
        for seq, text in ((1, "1"), (2, "12"), (3, "123")):
            self.ok(self.put(text, n, f"{A}:{seq}"))
        self.assertEqual(self.text(), "123")
        self.assertEqual(self.receipt(), {"writer": A, "seq": 3, "base": n, "revision": n + 3})

    def test_same_seq_writes_nothing(self):
        n = self.base["manuscript"]
        first = self.ok(self.put("Eins", n, f"{A}:1"))
        # The differing text shows whether the second one was written.
        self.assertEqual(self.ok(self.put("NICHT SCHREIBEN", n, f"{A}:1")), first)
        self.assertEqual((self.text(), self.read()["revision"]), ("Eins", first))

    # --------------------------------------------------------- real conflicts
    def test_foreign_writer(self):
        n = self.base["manuscript"]
        self.ok(self.put("A", n, f"{A}:1"))
        self.conflict(self.put("B", n, f"{B}:2"), "A")

    def test_no_header(self):
        n = self.base["manuscript"]
        self.ok(self.put("A", n, f"{A}:1"))
        self.conflict(self.put("ohne", n), "A")

    def test_a_lost_b_saved_a_repeats(self):
        n = self.base["manuscript"]
        first = self.ok(self.put("A", n, f"{A}:1"))
        self.ok(self.put("B", first, f"{B}:1"))
        self.conflict(self.put("A wieder", n, f"{A}:2"), "B")

    def test_write_without_header_in_between(self):
        n = self.base["manuscript"]
        first = self.ok(self.put("A", n, f"{A}:1"))
        self.ok(self.put("ohne Kopf", first))
        self.conflict(self.put("A wieder", n, f"{A}:2"), "ohne Kopf")

    def test_wrong_base(self):
        n = self.base["manuscript"]
        first = self.ok(self.put("A", n, f"{A}:1"))
        self.ok(self.put("AA", first, f"{A}:2"))
        self.conflict(self.put("alt", n, f"{A}:3"), "AA")

    def test_late_smaller_seq(self):
        n = self.base["manuscript"]
        self.ok(self.put("neu", n, f"{A}:5"))
        self.conflict(self.put("alt", n, f"{A}:4"), "neu")

    # --------------------------------------------------------------- receipts
    def test_write_without_header_deletes_the_receipt(self):
        n = self.base["manuscript"]
        first = self.ok(self.put("A", n, f"{A}:1"))
        self.assertIsNotNone(self.receipt(), "a save with the header leaves a receipt")
        self.ok(self.put("ohne", first))
        self.assertIsNone(self.receipt())

    def test_failed_save_leaves_the_old_receipt(self):
        n = self.base["manuscript"]
        first = self.ok(self.put("A", n, f"{A}:1"))
        chapter = {"id": "chapter-1", "title": "T", "body": "x", "note": ""}
        broken = [{**chapter, "storyTime": {"startMomentId": "kein-solcher-moment"}}]
        status, body = self.put("x", first, f"{A}:2", chapters=broken)
        self.assertEqual(status, 400, body)
        receipt = self.receipt()
        assert receipt is not None, "a save with the header leaves a receipt"
        self.assertEqual(receipt["seq"], 1)

    def test_a_save_refused_inside_the_transaction_leaves_the_old_receipt(self):
        """The time anchor is checked a second time there, against what is stored by then."""
        n = self.base["manuscript"]
        first = self.ok(self.put("A", n, f"{A}:1"))
        before = self.receipt()
        chapter = {
            "id": "chapter-1",
            "title": "T",
            "body": "x",
            "note": "",
            "storyTime": {"startMomentId": "kein-solcher-moment"},
        }
        with self.assertRaises(revisions.StoryTimeConflictError):
            revisions.save_document(
                "manuscript",
                {"chapters": [chapter]},
                first,
                self.database(),
                writer=revisions.Writer(A, 2),
            )
        self.assertEqual(self.receipt(), before)
        self.assertEqual(self.text(), "A")

    def test_version_restore_then_old_editor_conflicts(self):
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

    def test_advance_restore_deletes_all_three_receipts(self):
        for kind in KINDS:
            self.ok(self.put("A", self.base[kind], f"{A}:1", kind=kind))
            self.assertIsNotNone(self.receipt(kind), "a save with the header leaves a receipt")
        revisions.advance_restore_revisions({}, db_path=self.database())
        self.assertEqual([self.receipt(kind) for kind in KINDS], [None, None, None])

    # ------------------------------------------------------------ header form
    def test_invalid_header_never_prevents_a_save(self):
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
    def test_continues_with_equal_or_larger_seq(self):
        for seq in (3, 4):
            with self.subTest(seq=seq):
                n = self.read()["revision"]
                self.ok(self.put("vorher", n, f"{A}:3"))
                self.ok(self.put("Entwurf", n, f"{B}:1", f"{A}:{seq}"))
                self.assertEqual(self.text(), "Entwurf")
                receipt = self.receipt()
                assert receipt is not None
                self.assertEqual((receipt["writer"], receipt["base"]), (B, n))

    def test_second_entry_counts(self):
        n = self.base["manuscript"]
        self.ok(self.put("vorher", n, f"{A}:3"))
        self.ok(self.put("Entwurf", n, f"{B}:1", f"{C}:9, {A}:3"))
        self.assertEqual(self.text(), "Entwurf")

    def test_repeated_takeover_writes_once(self):
        n = self.base["manuscript"]
        self.ok(self.put("vorher", n, f"{A}:3"))
        first = self.ok(self.put("Entwurf", n, f"{B}:1", f"{A}:3"))
        self.assertEqual(self.ok(self.put("Entwurf", n, f"{B}:1", f"{A}:3")), first)

    def test_continues_refused(self):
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

    def test_continues_after_a_foreign_save(self):
        n = self.base["manuscript"]
        first = self.ok(self.put("A", n, f"{A}:1"))
        self.ok(self.put("C", first, f"{C}:1"))
        self.conflict(self.put("Entwurf", n, f"{B}:1", f"{A}:1"), "C")

    def test_the_own_mark_decides_before_the_continued_ones(self):
        """A repeated request stays a repetition even when its list names its own writer."""
        n = self.base["manuscript"]
        self.ok(self.put("vorher", n, f"{A}:3"))
        first = self.ok(self.put("Entwurf", n, f"{B}:2", f"{A}:3, {B}:2"))
        again = self.put("NICHT SCHREIBEN", n, f"{B}:2", f"{A}:3, {B}:2")
        self.assertEqual((self.ok(again), self.text()), (first, "Entwurf"))

    def test_a_late_own_save_is_no_continuation_through_the_list(self):
        n = self.base["manuscript"]
        self.ok(self.put("neu", n, f"{A}:5"))
        self.conflict(self.put("alt", n, f"{A}:4", f"{A}:5"), "neu")

    # ------------------------------------------------- restores, through the routes
    def post(self, path, body):
        status, _, raw = self.request("POST", path, body)
        self.assertEqual(status, 200, raw[:400])
        return json.loads(raw)

    def test_local_backup_restore_deletes_the_receipts_and_conflicts(self):
        """The automatic backup is taken before the second save, so it holds a receipt."""
        n = self.base["manuscript"]
        base = self.ok(self.put("alt", n, f"{A}:1"))
        for path in (Path(self.temp.name) / "backups").rglob("*.sqlite3"):
            path.unlink()
        self.ok(self.put("neu", base, f"{A}:2"))
        _, _, raw = self.request("GET", f"/api/backups?world={self.world_id}")
        name = json.loads(raw)["backups"][0]["name"]
        self.post("/api/backups/restore", {"worldId": self.world_id, "name": name})
        self.assertEqual(self.text(), "alt")
        self.assertIsNone(self.receipt())
        self.conflict(self.put("alter Editor", base, f"{A}:3"), "alt")

    def test_cloud_pull_deletes_the_receipts_and_conflicts(self):
        remote = _Remote()
        synchronization = self.application.application.synchronization
        target = {"backupUrl": "https://cloud.example.test"}
        status, _, raw = self.request("PUT", f"/api/sync/target?world={self.world_id}", target)
        self.assertEqual(status, 200, raw)
        with (
            patch.object(synchronization, "_remote", remote),
            patch.object(synchronization._history, "_remote_gateway", remote),
            patch.object(type(self.application), "backup_authorization", return_value=MagicMock()),
        ):
            n = self.base["manuscript"]
            base = self.ok(self.put("alt", n, f"{A}:1"))
            self.post("/api/sync", {"worldId": self.world_id, "action": "sync"})
            self.ok(self.put("neu", base, f"{A}:2"))
            _, _, raw = self.request("GET", f"/api/sync?world={self.world_id}")
            state = json.loads(raw)
            self.post(
                "/api/sync",
                {
                    "worldId": self.world_id,
                    "action": "use-remote",
                    "expectedGeneration": state["remote"]["generation"],
                    "expectedLocalFingerprint": state["localFingerprint"],
                },
            )
        self.assertEqual(self.text(), "alt")
        self.assertIsNone(self.receipt())
        self.conflict(self.put("alter Editor", base, f"{A}:3"), "alt")

    # ------------------------------------------------- the example world preview
    def test_the_continued_save_tells_the_preview_it_became_real(self):
        titles = []
        for _ in range(2):  # the second one is promoted to a title with a number
            world = self.post("/api/worlds/open-example", {"lang": "de"})["world"]
            self.assertTrue(world["preview"])
            self.world_id = world["id"]
            self.template["manuscript"] = self.read()
            n = self.template["manuscript"]["revision"]
            # Appended: the chapter's formatting refers to positions in its text.
            body = self.text()
            answer = self.put(f"{body} Eins", n, f"{A}:1")
            self.ok(answer)
            promoted = answer[1]["world"]
            repeated = self.put(f"{body} Eins", n, f"{A}:1")[1]["world"]
            continued = self.put(f"{body} Eins Zwei", n, f"{A}:2")[1]["world"]
            for told in (repeated, continued):
                self.assertNotIn("preview", told)
                self.assertEqual((told["id"], told["title"]), (promoted["id"], promoted["title"]))
            titles.append(continued["title"])
        self.assertEqual(titles[1], f"{titles[0]} (2)")

    def test_a_continued_save_never_renames_an_ordinary_world(self):
        """Promoting again would number the title of a world that shares it with another."""
        self._create_world()
        n = self.base["manuscript"]
        self.assertNotIn("world", self.put("Eins", n, f"{A}:1")[1])
        self.assertEqual(self.put("Zwei", n, f"{A}:2")[1]["world"]["title"], "Testwelt")

    def test_the_marks_stay_out_of_the_log(self):
        n = self.base["manuscript"]
        self.ok(self.put("A", n, f"{A}:1"))
        self.put("B", n, f"{B}:1", f"{C}:1")
        logged = json.dumps(self.capture.lines, default=str)
        for writer in (A, B, C):
            self.assertNotIn(writer, logged)

    def test_a_repetition_leaves_the_mirror_alone(self):
        n = self.base["manuscript"]
        self.ok(self.put("Eins", n, f"{A}:1"))
        self.ok(self.put("NICHT SCHREIBEN", n, f"{A}:1"))
        mirrors = Path(self.temp.name) / "manuscripts" / self.world_id
        text = "".join(path.read_text(encoding="utf-8") for path in mirrors.rglob("*.md"))
        self.assertIn("Eins", text)
        self.assertNotIn("NICHT SCHREIBEN", text)

    def test_the_trash_lifts_the_revision_so_the_old_editor_conflicts(self):
        """Nothing deletes the receipt there: the compared revision alone refuses the save."""
        n = self.base["manuscript"]
        self.ok(self.put("A", n, f"{A}:1"))
        self.post("/api/worlds/delete", {"id": self.world_id})
        self.post("/api/worlds/restore", {"id": self.world_id})
        self.assertIsNotNone(self.receipt())
        self.conflict(self.put("alter Editor", n, f"{A}:2"), "A")
