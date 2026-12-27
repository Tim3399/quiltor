"""Local version history (src/quiltor/infrastructure/backup/snapshots.py) and the upload
protocol -- in particular the behaviour the History dialog depends on."""

import hashlib
import json
import os
import sqlite3
import tempfile
import unittest
import zlib
from contextlib import closing
from dataclasses import replace
from datetime import datetime
from pathlib import Path
from typing import Any, cast
from unittest.mock import Mock, patch

import _isolation  # noqa: F401

from quiltor.application.backup_manifest import (
    MANIFEST_FIELDS,
    BackupContractError,
    manifest_identifier,
)
from quiltor.application.backups import (
    BackupAuthorization,
    BackupAuthorizationUnavailable,
    BackupEndpointNotConfigured,
    BackupGatewayError,
    BackupSnapshotNotFound,
)
from quiltor.application.backups.ports import SnapshotKind
from quiltor.application.history import HistoryRevisionNotFound
from quiltor.application.server_time import wire_time
from quiltor.infrastructure.backup import SnapshotStore
from quiltor.infrastructure.backup.snapshots import SNAPSHOT_KINDS, BackupContext


class SnapshotStoreCase(unittest.TestCase):
    """A store in a temporary directory, and the helpers that fill a world."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        # As in production: SQLitePaths.from_data_directory calls .resolve() before the
        # data directory reaches anywhere -- a resolved path has, by definition, no linked
        # component left. Without .resolve() the test hands the backup contract something
        # the application never hands it, and trips on macOS over /var/folders, where /var
        # is a symlink to /private/var.
        self.root = Path(self.temp.name).resolve()
        self.store = SnapshotStore(self.root / "history")

    def tearDown(self):
        self.temp.cleanup()

    def _world(self, world_id: str, endpoint: str = "") -> BackupContext:
        database = self.root / f"{world_id}.sqlite3"
        manuscripts = self.root / "manuscripts" / world_id
        profiles = self.root / "profiles" / world_id
        manuscripts.mkdir(parents=True)
        profiles.mkdir(parents=True)
        sqlite3.connect(database).close()
        return self.store.context(world_id, endpoint, database, manuscripts, profiles)

    def _write(self, ctx: BackupContext, text: str, name: str = "01 - Kapitel.md") -> None:
        (ctx.manuscripts / name).write_text(text, encoding="utf-8")

    def _write_chapter_row(
        self,
        ctx: BackupContext,
        chapter_id: str,
        title: str,
        body: str | bytes,
        position: int,
    ) -> None:
        with closing(sqlite3.connect(ctx.database)) as database, database:
            database.execute(
                "CREATE TABLE IF NOT EXISTS chapters("
                "id TEXT PRIMARY KEY, position INTEGER, title TEXT, body TEXT)"
            )
            database.execute(
                "INSERT OR REPLACE INTO chapters(id,position,title,body) VALUES(?,?,?,?)",
                (chapter_id, position, title, body),
            )

    def _write_marked_chapter_row(
        self,
        ctx: BackupContext,
        chapter_id: str,
        body: str,
        marks: object,
    ) -> None:
        with closing(sqlite3.connect(ctx.database)) as database, database:
            database.execute(
                "CREATE TABLE IF NOT EXISTS chapters("
                "id TEXT PRIMARY KEY, position INTEGER, title TEXT, body TEXT, extra_json TEXT)"
            )
            database.execute(
                "INSERT OR REPLACE INTO chapters(id,position,title,body,extra_json) "
                "VALUES(?,?,?,?,?)",
                (chapter_id, 0, "Kapitel", body, json.dumps({"marks": marks})),
            )


class HeldBlobTest(SnapshotStoreCase):
    """Two processes store the same blob at once; Windows refuses the second rename (T-461)."""

    def _write_while(self, left_by_the_other: bytes | None) -> tuple[BackupContext, str, Path]:
        ctx = self._world("w1")
        payload = b"the same text"
        digest = hashlib.sha256(payload).hexdigest()
        target = self.store._blob_path(ctx, digest)

        def refuse(_staged: object, _target: object, **_folders: int) -> None:
            if left_by_the_other is not None:
                target.write_bytes(left_by_the_other)
            raise PermissionError(13, "Access is denied")

        with patch.object(os, "replace", side_effect=refuse):
            try:
                self.assertEqual(self.store._write_blob(ctx, payload), digest)
            finally:
                self.assertEqual(list(target.parent.glob(".quiltor-blob-*")), [])
        return ctx, digest, target

    def test_a_blob_the_other_process_stored_is_stored(self):
        ctx, digest, _ = self._write_while(zlib.compress(b"the same text"))
        self.assertEqual(self.store._read_blob(ctx, digest), b"the same text")

    def test_a_refused_blob_that_is_not_there_stays_an_error(self):
        self.assertRaises(PermissionError, self._write_while, None)

    def test_a_blob_that_does_not_hold_its_content_is_damaged(self):
        ctx = self._world("w1")
        digest = self.store._write_blob(ctx, b"the text")
        for name, stored in (
            ("not packed", b"garbage"),
            ("other content", zlib.compress(b"other content")),
        ):
            with self.subTest(name):
                self.store._blob_path(ctx, digest).write_bytes(stored)
                with self.assertRaises(BackupContractError) as refused:
                    self.store._read_blob(ctx, digest)
                self.assertEqual(refused.exception.code, "backup_content_integrity")

    def test_a_blob_is_not_looked_up_by_a_name_that_is_no_digest(self):
        with self.assertRaises(BackupContractError) as refused:
            self.store._blob_path(self._world("w1"), "not-a-digest")
        self.assertEqual(refused.exception.code, "backup_content_integrity")

    def test_a_refused_blob_with_other_content_stays_an_error(self):
        self.assertRaises(PermissionError, self._write_while, zlib.compress(b"damaged"))


class SnapshotStoreTest(SnapshotStoreCase):
    # ------------------------------------------------------------ basic flow

    def test_status_reports_the_configured_endpoint(self):
        plain = self.store.status(self._world("world-a"))
        self.assertTrue(plain["ok"])
        self.assertEqual(plain["endpoint"], "")
        self.assertIsNone(plain["lastSuccessfulTransfer"])
        self.assertIsNone(plain["transferredSnapshotId"])
        configured = self.store.status(self._world("world-b", "https://backup.example.com"))
        self.assertEqual(configured["endpoint"], "https://backup.example.com")
        self.assertIsNone(configured["lastSuccessfulTransfer"])
        self.assertIsNone(configured["transferredSnapshotId"])

    def test_status_names_what_was_added_changed_and_removed(self):
        ctx = self._world("world-a")
        self._write(ctx, "old chapter")
        (ctx.profiles / "01 - Gone.md").write_text("gone", encoding="utf-8")
        (ctx.profiles / "02 - Stays.md").write_text("stays", encoding="utf-8")
        self.store.commit(ctx, "first", push=False)
        self._write(ctx, "changed chapter")
        self._write(ctx, "new chapter", "02 - Neu.md")
        (ctx.profiles / "01 - Gone.md").unlink()

        status = self.store.status(ctx)

        self.assertEqual(
            status["changes"],
            [
                "M  manuscripts/01 - Kapitel.md",
                "A  manuscripts/02 - Neu.md",
                "D  profiles/01 - Gone.md",
            ],
        )
        self.assertEqual(status["changeCount"], 3)

    def test_collect_releases_the_source_database(self):
        ctx = self._world("world-a")
        self.store.status(ctx)

        ctx.database.unlink()
        self.assertFalse(ctx.database.exists())

    def test_commit_creates_a_snapshot_and_history_lists_it(self):
        ctx = self._world("world-a")
        self._write(ctx, "# Kapitel\n\nErster Text.\n")
        result = self.store.commit(ctx, "Erster Stand", push=False)
        self.assertTrue(result["ok"])
        self.assertIn("Snapshot created.", result["log"])
        self.assertIs(result["created"], True)

        history = self.store.history(ctx)
        self.assertEqual(len(history), 1)
        self.assertEqual(history[0]["subject"], "Erster Stand")
        self.assertEqual(history[0]["shortHash"], history[0]["hash"][:8])

    def test_a_label_that_cannot_be_written_leaves_the_snapshot_kept(self):
        """The index line is written first; a full disk afterwards must not turn the
        kept version into an error, or a retry says "already backed up" (T-165)."""
        ctx = self._world("world-a")
        self._write(ctx, "# Kapitel\n\nErster Text.\n")
        with patch.object(SnapshotStore, "_append_label", side_effect=OSError(28, "full")):
            result = self.store.commit(ctx, "Erster Stand", push=False)
        self.assertTrue(result["ok"])
        self.assertIn("Snapshot created.", result["log"])
        history = self.store.history(ctx)
        self.assertEqual(len(history), 1)
        self.assertEqual(history[0]["kind"], "manual", "the kind falls back to the stored name")

    def test_history_marks_server_generated_names_as_automatic(self):
        """The client shows its own wording for a name the server made up; an
        author's message is shown as written."""
        ctx = self._world("world-a")
        self.store.commit(ctx, "", push=False)
        self._write(ctx, "# Kapitel\n\nText.\n")
        self.store.commit(ctx, "Erster Stand", push=False)

        newest, oldest = self.store.history(ctx)
        self.assertTrue(oldest["subject"].startswith("Writing backup "))
        self.assertEqual(oldest["kind"], "automatic")
        self.assertEqual(newest["kind"], "manual")

    def test_a_typed_name_is_the_authors_even_when_it_reads_like_a_generated_one(self):
        """The dialog sends an empty message for an unchanged suggestion; text that
        arrives was typed, and its label says so whatever it looks like."""
        ctx = self._world("world-a")
        self.store.commit(ctx, "Writing backup 2026-10-28 12:20", push=False)
        self.assertEqual(self.store.history(ctx)[0]["kind"], "manual")

    # ------------------------------------------------------------ kinds (T-85)

    def _labels_file(self, ctx: BackupContext) -> Path:
        return ctx.root / "labels.jsonl"

    def _index_lines(self, ctx: BackupContext) -> list[dict]:
        return [
            json.loads(line)
            for line in (ctx.root / "index.jsonl").read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]

    def test_an_empty_message_after_a_chapter_edit_is_labelled_changes_with_its_name(self):
        ctx = self._world("world-a")
        self._write(ctx, "Text.\n", "01 - Der Hafen.md")
        self.store.commit(ctx, "", push=False)

        (entry,) = self.store.history(ctx)
        self.assertEqual(entry["kind"], "changes")
        self.assertEqual(entry["subject"], 'Chapter "Der Hafen" edited')
        self.assertEqual(entry["changes"], {"chapters": ["Der Hafen"], "profiles": []})

    def test_changes_name_every_chapter_and_profile_against_the_parent(self):
        ctx = self._world("world-a")
        self._write(ctx, "Eins.\n", "01 - Der Hafen.md")
        self.store.commit(ctx, "Anfang", push=False)
        self._write(ctx, "Eins, neu.\n", "01 - Der Hafen.md")
        self._write(ctx, "Zwei.\n", "02 - Die Flut.md")
        (ctx.profiles / "01 - Mara Venn.md").write_text("Profil.\n", encoding="utf-8")
        self.store.commit(ctx, "", push=False)

        newest = self.store.history(ctx)[0]
        self.assertEqual(newest["subject"], "2 chapters, 1 profile edited")
        self.assertEqual(newest["kind"], "changes")
        self.assertEqual(
            newest["changes"],
            {"chapters": ["Der Hafen", "Die Flut"], "profiles": ["Mara Venn"]},
        )

    def test_an_empty_message_without_a_text_change_is_labelled_automatic(self):
        ctx = self._world("world-a")
        self.store.commit(ctx, "", push=False)
        (entry,) = self.store.history(ctx)
        self.assertEqual(entry["kind"], "automatic")
        self.assertNotIn("changes", entry)

    def test_each_use_case_kind_is_persisted_as_written(self):
        ctx = self._world("world-a")
        cases: tuple[tuple[str, SnapshotKind], ...] = (
            ("Before restore", "before-restore"),
            ("Cloud sync", "cloud-sync"),
            ("Before cloud sync", "before-cloud-sync"),
            ("Cloud sync conflict (local)", "cloud-sync-conflict"),
        )
        for position, (message, kind) in enumerate(cases):
            self._write(ctx, f"Stand {position}.\n")
            self.store.commit(ctx, message, push=False, kind=kind)
        self.assertEqual(
            [entry["kind"] for entry in reversed(self.store.history(ctx))],
            [kind for _, kind in cases],
        )
        labels = [
            json.loads(line)
            for line in self._labels_file(ctx).read_text(encoding="utf-8").splitlines()
        ]
        self.assertEqual([label["kind"] for label in labels], [kind for _, kind in cases])

    def test_an_unknown_kind_is_refused_before_anything_is_written(self):
        ctx = self._world("world-a")
        with self.assertRaises(ValueError):
            self.store.commit(ctx, "Stand", push=False, kind=cast(Any, "nightly"))
        self.assertFalse((ctx.root / "index.jsonl").exists())

    def test_entries_without_a_label_fall_back_to_their_stored_name(self):
        """Snapshots written before 3.25, or restored from an endpoint, carry no
        label; every name the server ever generated still reads as its kind."""
        ctx = self._world("world-a")
        cases = (
            ("Writing backup 2026-10-28 12:20", "automatic"),
            ('Chapter "Der Hafen" edited', "changes"),
            ('Profile "Mara Venn" edited', "changes"),
            ("2 chapters, 1 profile edited", "changes"),
            ("1 chapter edited", "changes"),
            ("3 profiles edited", "changes"),
            ("Before restore", "before-restore"),
            ("Cloud sync", "cloud-sync"),
            ("Before cloud sync", "before-cloud-sync"),
            ("Cloud sync conflict (local)", "cloud-sync-conflict"),
            ("Vor dem Umbau", "manual"),
            ("Cloud sync, aber von Hand", "manual"),
        )
        for position, (message, _) in enumerate(cases):
            self._write(ctx, f"Stand {position}.\n")
            self.store.commit(ctx, message, push=False)
        self._labels_file(ctx).unlink()

        self.assertEqual(
            [(entry["subject"], entry["kind"]) for entry in reversed(self.store.history(ctx))],
            list(cases),
        )

    def test_an_interruption_between_index_and_label_reads_as_the_fallback(self):
        ctx = self._world("world-a")
        with patch.object(SnapshotStore, "_append_label", side_effect=OSError("power cut")):
            # Kept, not an error: the index line is there (T-165).
            self.assertTrue(self.store.commit(ctx, "", push=False)["ok"])

        (entry,) = self.store.history(ctx)
        self.assertEqual(entry["kind"], "automatic")
        self._write(ctx, "Weiter.\n")
        self.store.commit(ctx, "Weiter", push=False)
        self.assertEqual(
            [item["kind"] for item in self.store.history(ctx)], ["manual", "automatic"]
        )

    def test_label_lines_for_unknown_ids_or_in_bad_shape_are_ignored(self):
        ctx = self._world("world-a")
        self.store.commit(ctx, "Vor dem Umbau", push=False)
        snapshot_id = self.store.history(ctx)[0]["hash"]
        with self._labels_file(ctx).open("ab") as labels:
            labels.write(b'{"id": "' + b"0" * 64 + b'", "kind": "cloud-sync"}\n')
            labels.write(b"not json\n")
            labels.write(b'{"id": "' + snapshot_id.encode() + b'", "kind": "nightly"}\n')
            labels.write(b'["list"]\n')
            labels.write(b'{"id": "' + snapshot_id.encode() + b'", "kind": "changes"')

        (entry,) = self.store.history(ctx)
        self.assertEqual(entry["kind"], "manual")
        # A torn last line does not swallow the next label.
        self._write(ctx, "Weiter.\n")
        self.store.commit(ctx, "", push=False)
        self.assertEqual(self.store.history(ctx)[0]["kind"], "changes")

    def test_an_empty_labels_file_reads_every_entry_by_its_stored_name(self):
        ctx = self._world("world-a")
        self.store.commit(ctx, "Before restore", push=False, kind="before-restore")
        self._labels_file(ctx).write_bytes(b"")

        (entry,) = self.store.history(ctx)
        self.assertEqual(entry["kind"], "before-restore")

    def test_unreadable_bytes_in_the_labels_file_never_fail_the_history(self):
        """Only the line with bad bytes is lost; the labels around it still count."""
        ctx = self._world("world-a")
        self.store.commit(ctx, "Vor dem Umbau", push=False)
        self._write(ctx, "Weiter.\n")
        self.store.commit(ctx, "", push=False)
        labels = self._labels_file(ctx).read_bytes().splitlines(keepends=True)
        self._labels_file(ctx).write_bytes(
            labels[0] + b"\xff\xfe{\x00 not utf-8\n" + b"\x00" * 2048 + b"\n" + labels[1]
        )

        self.assertEqual(
            [entry["kind"] for entry in self.store.history(ctx)], ["changes", "manual"]
        )

    def test_changes_are_left_out_when_the_parent_is_not_in_the_history(self):
        """An entry restored from an endpoint can name a parent this machine never
        had; the client then words it without names."""
        ctx = self._world("world-a")
        self._write(ctx, "Eins.\n", "01 - Der Hafen.md")
        self.store.commit(ctx, "Anfang", push=False)
        self._write(ctx, "Zwei.\n", "01 - Der Hafen.md")
        self.store.commit(ctx, "", push=False)
        index = ctx.root / "index.jsonl"
        lines = index.read_text(encoding="utf-8").splitlines(keepends=True)
        index.write_text("".join(lines[1:]), encoding="utf-8")

        (entry,) = self.store.history(ctx)
        self.assertEqual(entry["kind"], "changes")
        self.assertNotIn("changes", entry)

    def test_the_kind_stays_out_of_the_hashed_manifest(self):
        """Snapshot ids and the endpoint contract are unchanged: the manifest keeps
        exactly its v2 fields, and its id still verifies."""
        ctx = self._world("world-a")
        self._write(ctx, "Text.\n", "01 - Der Hafen.md")
        self.store.commit(ctx, "", push=False)
        (line,) = self._index_lines(ctx)
        self.assertEqual(set(line), set(MANIFEST_FIELDS))
        body = {key: value for key, value in line.items() if key != "id"}
        self.assertEqual(manifest_identifier(body, line["format"]), line["id"])

    # ------------------------------------------- a name given later (T-204)

    def test_a_later_name_takes_the_place_of_a_generated_one(self):
        ctx = self._world("world-a")
        self.store.commit(ctx, "", push=False)
        self.store.name_newest(ctx, "Vor dem Ersetzen: Anna → Johanna")
        (only,) = self.store.history(ctx)
        self.assertEqual(only["subject"], "Vor dem Ersetzen: Anna → Johanna")
        self.assertEqual(only["kind"], "manual")
        self.assertEqual(self.store.kinds(ctx, self.store.entries(ctx)), ["manual"])

    def test_a_later_name_leaves_the_authors_own_one_in_place(self):
        ctx = self._world("world-a")
        self._write_chapter_row(ctx, "chapter-1", "Am Hafen", "Anna ging.", 0)
        self.store.commit(ctx, "Erster Stand", push=False)
        self.store.name_newest(ctx, "Vor dem Ersetzen")
        self.assertEqual(self.store.history(ctx)[0]["subject"], "Erster Stand · Vor dem Ersetzen")
        timeline = self.store.chapter_timeline(ctx, "chapter-1")
        self.assertEqual(timeline["entries"][0]["subject"], "Erster Stand · Vor dem Ersetzen")

    def test_a_name_the_version_already_has_is_not_written_again(self):
        ctx = self._world("world-a")
        self.store.commit(ctx, "Vor dem Ersetzen", push=False)
        before = self._labels_file(ctx).read_bytes()
        self.store.name_newest(ctx, "Vor dem Ersetzen")
        self.assertEqual(self._labels_file(ctx).read_bytes(), before)
        self.store.name_newest(ctx, "Noch einmal")
        once = self._labels_file(ctx).read_bytes()
        self.store.name_newest(ctx, "Noch einmal")
        self.assertEqual(self._labels_file(ctx).read_bytes(), once)

    def test_the_longest_later_name_is_still_read(self):
        """A reader skips a line above its size, so the name is cut before that."""
        ctx = self._world("world-a")
        self.store.commit(ctx, "", push=False)
        self.store.name_newest(ctx, "\x01" * 5000)
        self.assertEqual(self.store.history(ctx)[0]["subject"], "\x01" * 140)

    def test_a_later_name_that_cannot_be_written_is_no_error(self):
        ctx = self._world("world-a")
        self.store.commit(ctx, "Erster Stand", push=False)
        with patch.object(SnapshotStore, "_append_label", side_effect=OSError(28, "full")):
            self.store.name_newest(ctx, "Vor dem Ersetzen")
        self.assertEqual(self.store.history(ctx)[0]["subject"], "Erster Stand")

    def test_the_kinds_match_the_history_labels_contract(self):
        schema = json.loads(
            (
                Path(__file__).resolve().parents[2]
                / "contracts/persistence/history-labels/v1.schema.json"
            ).read_text(encoding="utf-8")
        )
        self.assertEqual(set(schema["properties"]["kind"]["enum"]), set(SNAPSHOT_KINDS))

    def test_labels_live_in_the_history_directory_of_their_world(self):
        """purge_world removes data/history/{id} as a whole; the labels go with it
        only because they sit there."""
        ctx = self._world("world-a")
        self.store.commit(ctx, "", push=False)
        self.assertEqual(self._labels_file(ctx).parent, ctx.root)
        self.assertEqual(ctx.root, self.root / "history" / "world-a")

    def test_a_name_that_only_starts_like_the_generated_one_is_the_authors(self):
        ctx = self._world("world-a")
        self.store.commit(ctx, "Writing backup 2026-10-28 12:20 vor dem Umbau", push=False)
        self.assertEqual(self.store.history(ctx)[0]["kind"], "manual")

    def test_committing_twice_without_edits_is_recognised_as_unchanged(self):
        """sqlite3's backup() output is byte-stable for an unchanged database,
        which is what lets content addressing recognise "nothing happened" and
        skip writing a second, identical snapshot."""
        ctx = self._world("world-a")
        self._write(ctx, "# Kapitel\n\nText.\n")
        self.store.commit(ctx, "Erster Stand", push=False)

        again = self.store.commit(ctx, "Nochmal", push=False)
        self.assertTrue(again["ok"])
        self.assertIn("Everything is already backed up.", again["log"])
        self.assertIs(again["created"], False)
        self.assertEqual(len(self.store.history(ctx)), 1)

    def test_history_is_newest_first(self):
        ctx = self._world("world-a")
        for index, text in enumerate(("eins", "zwei", "drei")):
            self._write(ctx, f"# Kapitel\n\n{text}\n")
            self.store.commit(ctx, f"Stand {index}", push=False)
        self.assertEqual(
            [entry["subject"] for entry in self.store.history(ctx)],
            ["Stand 2", "Stand 1", "Stand 0"],
        )

    # ----------------------------------------------------------------- diffs

    def test_working_diff_shows_uncommitted_edits(self):
        ctx = self._world("world-a")
        self._write(ctx, "# Kapitel\n\nAlter Text.\n")
        self.store.commit(ctx, "Alter Stand", push=False)
        self._write(ctx, "# Kapitel\n\nNeuer Text.\n")

        working = self.store.diff(ctx, "WORK")
        self.assertTrue(working["ok"])
        self.assertIn("Neuer", working["diff"])

    def test_diff_output_carries_the_headers_the_history_dialog_parses(self):
        """packages/client/src/modules/history/VersionsPanel.tsx splits segments on the
        'diff --git a/X b/Y' header, so its shape is a contract between the two
        sides, not an implementation detail. The marker is the conventional
        unified-diff one, which is also what makes an exported diff render
        properly in an editor."""
        ctx = self._world("world-a")
        self._write(ctx, "alt\n")
        self.store.commit(ctx, "eins", push=False)
        self._write(ctx, "neu\n")
        text = self.store.diff(ctx, "WORK", word_diff=False)["diff"]
        self.assertIn(
            "diff --git a/manuscripts/01 - Kapitel.md b/manuscripts/01 - Kapitel.md", text
        )
        self.assertIn("@@", text)

    def test_word_diff_uses_the_inline_markers_the_frontend_renders(self):
        ctx = self._world("world-a")
        self._write(ctx, "Der Sturm kam schnell.\n")
        self.store.commit(ctx, "eins", push=False)
        self._write(ctx, "Der Sturm kam langsam.\n")
        text = self.store.diff(ctx, "WORK", word_diff=True)["diff"]
        self.assertIn("[-schnell.-]", text)
        self.assertIn("{+langsam.+}", text)

    def test_word_diff_markers_never_span_a_line_break(self):
        """A marker straddling a newline would make the renderer swallow every
        following line into one unreadable block."""
        ctx = self._world("world-a")
        self._write(ctx, "eins\nzwei\ndrei\n")
        self.store.commit(ctx, "eins", push=False)
        self._write(ctx, "eins\nGEAENDERT\ndrei\n")
        for line in self.store.diff(ctx, "WORK", word_diff=True)["diff"].split("\n"):
            self.assertEqual(line.count("[-"), line.count("-]"))
            self.assertEqual(line.count("{+"), line.count("+}"))

    def test_diff_of_a_named_snapshot_compares_against_its_parent(self):
        ctx = self._world("world-a")
        self._write(ctx, "alt\n")
        self.store.commit(ctx, "eins", push=False)
        self._write(ctx, "neu\n")
        self.store.commit(ctx, "zwei", push=False)

        newest = self.store.history(ctx)[0]["hash"]
        text = self.store.diff(ctx, newest, word_diff=False)["diff"]
        self.assertIn("-alt", text)
        self.assertIn("+neu", text)

    def test_database_is_excluded_from_text_only_diffs_but_still_stored(self):
        ctx = self._world("world-a")
        self._write(ctx, "text\n")
        self.store.commit(ctx, "eins", push=False)
        entry = self.store.entries(ctx)[-1]
        self.assertIn("world.sqlite3", entry["files"])
        self.assertNotIn("world.sqlite3", self.store.diff(ctx, "WORK")["diff"])

    # ------------------------------------------------------------- retrieval

    def test_chapter_version_returns_the_text_at_that_snapshot(self):
        ctx = self._world("world-a")
        self._write(ctx, "# Kapitel\n\nAlter Text.\n")
        self.store.commit(ctx, "Alter Stand", push=False)
        snapshot = self.store.history(ctx)[0]["hash"]
        self._write(ctx, "# Kapitel\n\nNeuer Text.\n")
        self.store.commit(ctx, "Neuer Stand", push=False)

        old = self.store.chapter_version(ctx, snapshot, 1, "Kapitel")
        self.assertFalse(old["isNew"])
        self.assertIn("Alter Text.", old["text"])

    def test_chapter_version_reports_a_chapter_that_did_not_exist_yet(self):
        ctx = self._world("world-a")
        self._write(ctx, "text\n")
        self.store.commit(ctx, "eins", push=False)
        self.assertTrue(self.store.chapter_version(ctx, "HEAD", 9, "Neu")["isNew"])

    def test_chapter_version_normalises_windows_line_endings_before_removing_the_header(self):
        ctx = self._world("world-a")
        (ctx.manuscripts / "01 - Kapitel.md").write_bytes(
            b"# Kapitel\r\n\r\nErste Zeile.\r\nZweite Zeile.\r\n"
        )
        self.store.commit(ctx, "Windows", push=False)

        version = self.store.chapter_version(ctx, "HEAD", 1, "Kapitel")

        self.assertEqual(version["text"], "Erste Zeile.\nZweite Zeile.")

    def test_chapter_comparison_tracks_a_chapter_by_id_across_rename_and_reorder(self):
        ctx = self._world("world-a")
        self._write_chapter_row(ctx, "chapter-stable", "Alter Titel", "Alter Text.", 1)
        self.store.commit(ctx, "Alt", push=False)
        self._write_chapter_row(ctx, "chapter-stable", "Neuer Titel", "Neuer Text.", 9)
        self.store.commit(ctx, "Neu", push=False)

        newest = self.store.history(ctx)[0]["hash"]
        comparison = self.store.chapter_comparison(ctx, newest, "chapter-stable")

        self.assertEqual(
            comparison["selected"],
            {"available": True, "exists": True, "text": "Neuer Text.", "marks": []},
        )
        self.assertEqual(
            comparison["previous"],
            {"available": True, "exists": True, "text": "Alter Text.", "marks": []},
        )

    def test_chapter_comparison_keeps_historical_marks_when_only_formatting_changed(self):
        ctx = self._world("world-a")
        body = "😀Mara bleibt."
        self._write_marked_chapter_row(
            ctx,
            "chapter-stable",
            body,
            [{"from": 2, "to": 6, "kind": "italic"}],
        )
        self.store.commit(ctx, "Italic", push=False)
        self._write_marked_chapter_row(
            ctx,
            "chapter-stable",
            body,
            [{"from": 2, "to": 6, "kind": "bold"}],
        )
        self.store.commit(ctx, "Bold", push=False)

        comparison = self.store.chapter_comparison(ctx, "HEAD", "chapter-stable")

        self.assertEqual(comparison["selected"]["text"], body)
        self.assertEqual(comparison["selected"]["marks"], [{"from": 2, "to": 6, "kind": "bold"}])
        self.assertEqual(comparison["previous"]["text"], body)
        self.assertEqual(comparison["previous"]["marks"], [{"from": 2, "to": 6, "kind": "italic"}])

    def test_chapter_comparison_keeps_selected_text_when_parent_is_missing_locally(self):
        ctx = self._world("world-a")
        self._write_chapter_row(ctx, "chapter-stable", "Kapitel", "Alt.", 1)
        self.store.commit(ctx, "Alt", push=False)
        self._write_chapter_row(ctx, "chapter-stable", "Kapitel", "Neu.", 1)
        self.store.commit(ctx, "Neu", push=False)
        newest = self.store.entries(ctx)[-1]
        (ctx.root / "index.jsonl").write_text(
            json.dumps(newest, ensure_ascii=False) + "\n", encoding="utf-8"
        )

        comparison = self.store.chapter_comparison(ctx, newest["id"], "chapter-stable")

        self.assertEqual(comparison["selected"]["text"], "Neu.")
        self.assertEqual(
            comparison["previous"],
            {"available": False, "exists": False, "text": "", "marks": []},
        )

    def test_chapter_comparison_marks_a_snapshot_without_chapter_schema_unavailable(self):
        ctx = self._world("world-a")
        self._write(ctx, "# Kapitel\n\nNur Spiegel.\n")
        self.store.commit(ctx, "Altformat", push=False)

        comparison = self.store.chapter_comparison(ctx, "HEAD", "chapter-stable")

        self.assertEqual(
            comparison["selected"],
            {"available": False, "exists": False, "text": "", "marks": []},
        )

    def test_chapter_comparison_knows_that_nothing_was_before_the_first_version(self):
        ctx = self._world("world-a")
        self._write_chapter_row(ctx, "chapter-stable", "Kapitel", "Text.", 0)
        self.store.commit(ctx, "Erste", push=False)

        comparison = self.store.chapter_comparison(ctx, "HEAD", "chapter-stable")

        self.assertEqual(comparison["selected"]["text"], "Text.")
        self.assertEqual(
            comparison["previous"],
            {"available": True, "exists": False, "text": "", "marks": []},
        )

    def test_chapter_comparison_marks_a_body_that_is_no_text_unavailable(self):
        ctx = self._world("world-a")
        self._write_chapter_row(ctx, "chapter-stable", "Kapitel", b"\x00\x01", 0)
        self.store.commit(ctx, "Kein Text", push=False)

        self.assertEqual(
            self.store.chapter_comparison(ctx, "HEAD", "chapter-stable")["selected"],
            {"available": False, "exists": False, "text": "", "marks": []},
        )

    def test_chapter_comparison_marks_a_database_sqlite_cannot_read_unavailable(self):
        ctx = self._world("world-a")
        self._write_chapter_row(ctx, "chapter-stable", "Kapitel", "Text.", 0)
        self.store.commit(ctx, "Erste", push=False)

        with patch.object(sqlite3, "connect", side_effect=sqlite3.DatabaseError("malformed")):
            comparison = self.store.chapter_comparison(ctx, "HEAD", "chapter-stable")

        self.assertEqual(
            comparison["selected"],
            {"available": False, "exists": False, "text": "", "marks": []},
        )

    def test_chapter_comparison_treats_legacy_chapter_rows_as_unformatted(self):
        ctx = self._world("world-a")
        self._write_chapter_row(ctx, "chapter-stable", "Kapitel", "Legacy.", 0)
        self.store.commit(ctx, "Legacy", push=False)

        record = self.store.chapter_comparison(ctx, "HEAD", "chapter-stable")["selected"]

        self.assertEqual(
            record,
            {"available": True, "exists": True, "text": "Legacy.", "marks": []},
        )

    def test_chapter_comparison_defaults_missing_persisted_marks_to_empty(self):
        ctx = self._world("world-a")
        with closing(sqlite3.connect(ctx.database)) as database, database:
            database.execute(
                "CREATE TABLE chapters("
                "id TEXT PRIMARY KEY, position INTEGER, title TEXT, body TEXT, extra_json TEXT)"
            )
            database.execute(
                "INSERT INTO chapters VALUES(?,?,?,?,?)",
                ("chapter-stable", 0, "Kapitel", "Text.", json.dumps({"future": True})),
            )
        self.store.commit(ctx, "Snapshot", push=False)

        record = self.store.chapter_comparison(ctx, "HEAD", "chapter-stable")["selected"]

        self.assertEqual(record["marks"], [])
        self.assertTrue(record["available"])

    def test_chapter_comparison_rejects_malformed_or_unsafe_historical_marks(self):
        invalid_marks = (
            "not-json",
            json.dumps({"marks": [{"from": 1, "to": 2, "kind": "underline"}]}),
            json.dumps({"marks": [{"from": 0, "to": 1, "kind": []}]}),
            "[" * 1100 + "0" + "]" * 1100,
            json.dumps({"marks": [{"from": 1, "to": 2, "kind": "bold"}]}),
            json.dumps(
                {
                    "marks": [
                        {"from": 0, "to": 3, "kind": "bold"},
                        {"from": 2, "to": 4, "kind": "bold"},
                    ]
                }
            ),
        )
        bodies = ("Text", "Text", "Text", "Text", "😀Text", "Text")
        for index, (extra_json, body) in enumerate(zip(invalid_marks, bodies, strict=False)):
            with self.subTest(index=index):
                ctx = self._world(f"world-invalid-{index}")
                with closing(sqlite3.connect(ctx.database)) as database, database:
                    database.execute(
                        "CREATE TABLE chapters("
                        "id TEXT PRIMARY KEY, position INTEGER, title TEXT, body TEXT, "
                        "extra_json TEXT)"
                    )
                    database.execute(
                        "INSERT INTO chapters VALUES(?,?,?,?,?)",
                        ("chapter-stable", 0, "Kapitel", body, extra_json),
                    )
                self.store.commit(ctx, "Invalid", push=False)

                record = self.store.chapter_comparison(ctx, "HEAD", "chapter-stable")["selected"]

                self.assertEqual(
                    record,
                    {"available": False, "exists": False, "text": "", "marks": []},
                )

    def test_chapter_comparison_bounds_historical_extension_reads(self):
        ctx = self._world("world-a")
        self._write_marked_chapter_row(ctx, "chapter-stable", "Text", [])
        self.store.commit(ctx, "Snapshot", push=False)

        with patch("quiltor.infrastructure.backup.snapshots._MAX_CHAPTER_EXTRA_BYTES", 1):
            record = self.store.chapter_comparison(ctx, "HEAD", "chapter-stable")["selected"]

        self.assertEqual(
            record,
            {"available": False, "exists": False, "text": "", "marks": []},
        )

    def test_chapter_comparison_reports_a_missing_chapter_with_empty_marks(self):
        ctx = self._world("world-a")
        self._write_chapter_row(ctx, "chapter-other", "Kapitel", "Text.", 0)
        self.store.commit(ctx, "Snapshot", push=False)

        record = self.store.chapter_comparison(ctx, "HEAD", "chapter-missing")["selected"]

        self.assertEqual(
            record,
            {"available": True, "exists": False, "text": "", "marks": []},
        )

    # --------------------------------------------------------------- storage

    def test_unchanged_files_are_stored_once_across_snapshots(self):
        """Content addressing is what makes snapshotting the whole world on every
        commit affordable."""
        ctx = self._world("world-a")
        self._write(ctx, "unveraendert\n", "01 - Eins.md")
        self._write(ctx, "erste fassung\n", "02 - Zwei.md")
        self.store.commit(ctx, "eins", push=False)
        self._write(ctx, "zweite fassung\n", "02 - Zwei.md")
        self.store.commit(ctx, "zwei", push=False)

        first, second = self.store.entries(ctx)
        self.assertEqual(
            first["files"]["manuscripts/01 - Eins.md"], second["files"]["manuscripts/01 - Eins.md"]
        )
        self.assertNotEqual(
            first["files"]["manuscripts/02 - Zwei.md"], second["files"]["manuscripts/02 - Zwei.md"]
        )

    def test_entries_carry_a_format_and_encryption_marker(self):
        """Encryption is not implemented yet; the fields exist from the start so
        adding it later is a format bump rather than a migration."""
        ctx = self._world("world-a")
        self._write(ctx, "text\n")
        self.store.commit(ctx, "eins", push=False)
        entry = self.store.entries(ctx)[-1]
        self.assertEqual(entry["format"], 2)
        self.assertEqual(entry["encryption"], "none")

    def test_a_torn_final_index_line_does_not_lose_the_history_behind_it(self):
        ctx = self._world("world-a")
        self._write(ctx, "text\n")
        self.store.commit(ctx, "eins", push=False)
        with (ctx.root / "index.jsonl").open("a", encoding="utf-8") as index:
            index.write(
                '{"id": "half-written',
            )
        self.assertEqual(len(self.store.entries(ctx)), 1)

    def test_index_line_endings_do_not_count_toward_the_manifest_size_limit(self):
        ctx = self._world("world-a")
        self._write(ctx, "Text")
        self.store.commit(ctx, "Snapshot", push=False)
        payload = (ctx.root / "index.jsonl").read_bytes().rstrip(b"\r\n")
        with patch("quiltor.infrastructure.backup.snapshots.MAX_MANIFEST_BYTES", len(payload)):
            self.assertEqual(len(self.store.entries(ctx)), 1)

    def test_commits_recover_a_torn_tail_and_separate_a_complete_final_line(self):
        for tail in (b'{"id":"torn', b'{"message":"\xc3', b""):
            with self.subTest(tail=tail):
                ctx = self._world(f"world-{tail.hex() or 'complete'}")
                self._write(ctx, "First text")
                self.store.commit(ctx, "First", push=False)
                first = self.store.entries(ctx)[0]
                index = ctx.root / "index.jsonl"
                original = index.read_bytes()
                index.write_bytes(original + tail if tail else original.rstrip(b"\r\n"))

                for message in ("Second", "Third"):
                    self._write(ctx, message)
                    self.assertTrue(self.store.commit(ctx, message, push=False)["ok"])

                entries = self.store.entries(ctx)
                self.assertEqual(
                    [entry["message"] for entry in entries], ["First", "Second", "Third"]
                )
                self.assertEqual(entries[0], first)
                self.assertEqual(entries[1]["parent"], first["id"])
                self.assertEqual(entries[2]["parent"], entries[1]["id"])

    def test_restore_repairs_the_index_before_recording_the_restored_snapshot(self):
        for tail in (b'{"id":"torn', b""):
            with self.subTest(tail=tail):
                ctx = self._world(f"restore-{tail.hex() or 'complete'}")
                self._write_chapter_row(ctx, "c1", "Chapter", "Original", 0)
                self.store.commit(ctx, "First", push=False)
                first = self.store.entries(ctx)[0]
                self._write_chapter_row(ctx, "c1", "Chapter", "Later", 0)
                self.store.commit(ctx, "Second", push=False)
                second = self.store.entries(ctx)[1]
                index = ctx.root / "index.jsonl"
                original = json.dumps(first, ensure_ascii=False).encode("utf-8")
                index.write_bytes(original + b"\n" + tail if tail else original)

                self.assertTrue(self.store.restore(ctx, second)["ok"])

                self.assertEqual(self.store.entries(ctx), [first, second])

    def test_a_complete_invalid_index_entry_is_never_discarded_as_a_torn_tail(self):
        ctx = self._world("world-a")
        self._write(ctx, "First")
        self.store.commit(ctx, "First", push=False)
        index = ctx.root / "index.jsonl"
        index.write_bytes(index.read_bytes() + b'{"id":"one","id":"two"}')
        before = index.read_bytes()
        self._write(ctx, "Second")
        with self.assertRaises(BackupContractError):
            self.store.commit(ctx, "Second", push=False)
        self.assertEqual(index.read_bytes(), before)

    def test_two_worlds_never_cross_talk(self):
        ctx_a, ctx_b = self._world("world-a"), self._world("world-b")
        self._write(ctx_a, "# Kapitel\n\nWelt A.\n")
        self._write(ctx_b, "# Kapitel\n\nWelt B.\n")
        self.store.commit(ctx_a, "A", push=False)
        self.store.commit(ctx_b, "B", push=False)

        self.assertIn("Welt A.", self.store.chapter_version(ctx_a, "HEAD", 1, "Kapitel")["text"])
        self.assertIn("Welt B.", self.store.chapter_version(ctx_b, "HEAD", 1, "Kapitel")["text"])
        self.assertNotEqual(ctx_a.root, ctx_b.root)

    # ---------------------------------------------------------------- upload

    def test_upload_fails_when_there_is_no_world_or_local_snapshot(self):
        ctx = self.store.context(
            "missing-world",
            "https://backup.example.com",
            self.root / "missing.sqlite3",
            self.root / "missing-manuscripts",
            self.root / "missing-profiles",
        )
        with self.assertRaises(BackupSnapshotNotFound):
            self.store.commit(ctx, "Upload", push=True)

    def test_an_unchanged_local_snapshot_can_be_uploaded_later(self):
        gateway = Mock()
        self.store = SnapshotStore(self.root / "history", gateway)
        ctx = self._world("world-a", "https://backup.example.com")
        authorization = BackupAuthorization(ctx.endpoint_url, "synthetic-token")
        self._write(ctx, "Local text")
        self.store.commit(ctx, "Local snapshot", push=False)
        original = self.store.entries(ctx)[0]

        result = self.store.commit(ctx, "Upload", push=True, authorization=authorization)

        self.assertTrue(result["ok"])
        self.assertIn("Snapshot uploaded to the backup endpoint.", result["log"])
        gateway.push.assert_called_once()
        self.assertEqual(gateway.push.call_args.args[1], original)
        self.assertEqual(self.store.entries(ctx), [original])

    def test_successful_transfer_status_survives_restart_without_storing_endpoint(self):
        gateway = Mock()
        self.store = SnapshotStore(self.root / "history", gateway)
        ctx = self._world("world-a", "https://backup.example.com/private")
        authorization = BackupAuthorization(ctx.endpoint_url, "synthetic-secret-token")
        self._write(ctx, "Remote text")

        result = self.store.commit(ctx, "Remote snapshot", push=True, authorization=authorization)
        entry = self.store.entries(ctx)[-1]
        status = result["status"]

        self.assertIsNotNone(status["lastSuccessfulTransfer"])
        self.assertEqual(status["transferredSnapshotId"], entry["id"])
        restarted = SnapshotStore(self.root / "history", gateway)
        self.assertEqual(
            restarted.status(ctx)["transferredSnapshotId"],
            entry["id"],
        )
        metadata = (ctx.root / "remote-transfer.json").read_text(encoding="utf-8")
        self.assertNotIn(ctx.endpoint_url, metadata)
        self.assertNotIn(authorization.bearer_token, metadata)

    def test_local_only_snapshot_never_advances_transfer_status(self):
        gateway = Mock()
        self.store = SnapshotStore(self.root / "history", gateway)
        ctx = self._world("world-a", "https://backup.example.com")
        self._write(ctx, "Only local")

        result = self.store.commit(ctx, "Local snapshot", push=False)

        self.assertIsNone(result["status"]["lastSuccessfulTransfer"])
        self.assertIsNone(result["status"]["transferredSnapshotId"])
        self.assertFalse((ctx.root / "remote-transfer.json").exists())
        gateway.push.assert_not_called()

    def test_failed_transfers_retain_the_previous_success(self):
        gateway = Mock()
        self.store = SnapshotStore(self.root / "history", gateway)
        ctx = self._world("world-a", "https://backup.example.com")
        authorization = BackupAuthorization(ctx.endpoint_url, "synthetic-token")
        self._write(ctx, "Successful text")
        self.store.commit(ctx, "Success", push=True, authorization=authorization)
        previous = self.store.status(ctx)

        with self.assertRaises(BackupAuthorizationUnavailable):
            self.store.commit(ctx, "Missing authorization", push=True, authorization=None)
        self.assertEqual(
            self.store.status(ctx)["transferredSnapshotId"],
            previous["transferredSnapshotId"],
        )

        failures = (
            PermissionError("authorization rejected"),
            RuntimeError("quota exhausted"),
            TimeoutError("request timed out"),
        )
        for index, failure in enumerate(failures):
            with self.subTest(failure=type(failure).__name__):
                self._write(ctx, f"Failed remote text {index}")
                gateway.push.side_effect = failure
                with self.assertRaises(BackupGatewayError):
                    self.store.commit(
                        ctx,
                        f"Failed {index}",
                        push=True,
                        authorization=authorization,
                    )
                current = self.store.status(ctx)
                self.assertEqual(
                    current["lastSuccessfulTransfer"], previous["lastSuccessfulTransfer"]
                )
                self.assertEqual(
                    current["transferredSnapshotId"], previous["transferredSnapshotId"]
                )

    def test_confirmed_upload_stays_successful_when_status_persistence_fails(self):
        gateway = Mock()
        self.store = SnapshotStore(self.root / "history", gateway)
        ctx = self._world("world-a", "https://backup.example.com")
        authorization = BackupAuthorization(ctx.endpoint_url, "synthetic-token")
        self._write(ctx, "First remote version")
        self.store.commit(ctx, "First success", push=True, authorization=authorization)
        previous = self.store.status(ctx)

        self._write(ctx, "Second remote version")
        self.store.commit(ctx, "Second local snapshot", push=False)
        newest = self.store.entries(ctx)[-1]
        gateway.reset_mock()
        with patch.object(
            os,
            "replace",
            side_effect=OSError("C:/private/history/remote-transfer.json is locked"),
        ):
            result = self.store.commit(
                ctx,
                "Upload existing snapshot",
                push=True,
                authorization=authorization,
            )

        self.assertTrue(result["ok"])
        self.assertIn("Snapshot uploaded to the backup endpoint.", result["log"])
        self.assertEqual(result["warnings"], ["backup.transfer_status_failed"])
        gateway.push.assert_called_once()
        self.assertEqual(gateway.push.call_args.args[1]["id"], newest["id"])
        self.assertEqual(
            result["status"]["transferredSnapshotId"], previous["transferredSnapshotId"]
        )
        self.assertEqual(
            result["status"]["lastSuccessfulTransfer"], previous["lastSuccessfulTransfer"]
        )
        self.assertEqual(len(self.store.entries(ctx)), 2)
        self.assertEqual(
            (ctx.manuscripts / "01 - Kapitel.md").read_text(encoding="utf-8"),
            "Second remote version",
        )
        self.assertNotIn("private", json.dumps(result))

    def test_transfer_status_is_endpoint_scoped_and_corrupt_metadata_is_safe(self):
        gateway = Mock()
        self.store = SnapshotStore(self.root / "history", gateway)
        ctx = self._world("world-a", "https://backup.example.com/first")
        authorization = BackupAuthorization(ctx.endpoint_url, "synthetic-token")
        self._write(ctx, "Transferred text")
        self.store.commit(ctx, "Success", push=True, authorization=authorization)
        successful = self.store.status(ctx)

        other_endpoint = replace(ctx, endpoint_url="https://backup.example.com/second")
        self.assertIsNone(self.store.status(other_endpoint)["lastSuccessfulTransfer"])
        self.assertIsNone(self.store.status(other_endpoint)["transferredSnapshotId"])
        self.assertEqual(
            self.store.status(ctx)["transferredSnapshotId"],
            successful["transferredSnapshotId"],
        )

        self.store.commit(
            other_endpoint,
            "Transfer to second endpoint",
            push=True,
            authorization=BackupAuthorization(other_endpoint.endpoint_url, "second-token"),
        )
        self.assertIsNotNone(self.store.status(other_endpoint)["lastSuccessfulTransfer"])
        self.assertEqual(
            self.store.status(ctx)["transferredSnapshotId"],
            successful["transferredSnapshotId"],
        )

        (ctx.root / "remote-transfer.json").write_text(
            '{"endpointHash":"broken","endpointHash":"duplicate"}', encoding="utf-8"
        )
        self.assertIsNone(self.store.status(ctx)["lastSuccessfulTransfer"])
        self.assertIsNone(self.store.status(ctx)["transferredSnapshotId"])

    def test_a_failed_upload_is_retried_without_creating_a_duplicate_snapshot(self):
        gateway = Mock()
        self.store = SnapshotStore(self.root / "history", gateway)
        ctx = self._world("world-a", "https://backup.example.com")
        authorization = BackupAuthorization(ctx.endpoint_url, "synthetic-token")
        self._write(ctx, "Local text")
        gateway.push.side_effect = RuntimeError("Simulated network failure")
        with self.assertRaises(BackupGatewayError):
            self.store.commit(ctx, "First attempt", push=True, authorization=authorization)
        original = self.store.entries(ctx)[0]
        gateway.push.side_effect = None

        result = self.store.commit(ctx, "Retry", push=True, authorization=authorization)

        self.assertTrue(result["ok"])
        self.assertEqual(gateway.push.call_count, 2)
        self.assertEqual(gateway.push.call_args.args[1], original)
        self.assertEqual(self.store.entries(ctx), [original])

    def test_an_unchanged_upload_without_an_endpoint_still_reports_failure(self):
        ctx = self._world("world-a")
        self._write(ctx, "Local text")
        self.store.commit(ctx, "Local snapshot", push=False)
        with self.assertRaises(BackupEndpointNotConfigured):
            self.store.commit(ctx, "Upload", push=True)

    def test_push_without_a_configured_endpoint_fails_clearly(self):
        ctx = self._world("world-a")  # no endpoint URL
        self._write(ctx, "text\n")
        with self.assertRaises(BackupEndpointNotConfigured) as caught:
            self.store.commit(ctx, "eins", push=True)
        self.assertEqual(caught.exception.params["snapshotCreated"], True)
        # The snapshot itself was still written: local history must not depend on
        # a reachable endpoint.
        self.assertEqual(len(self.store.history(ctx)), 1)


if __name__ == "__main__":
    unittest.main()


class ChapterTimelineTest(SnapshotStoreCase):
    """GET /api/history/chapter-timeline's store half (T-86 part 2)."""

    CHAPTER = "chapter-x"

    def _row(
        self, ctx: BackupContext, body: str, title: str = "Kapitel", position: int = 1
    ) -> None:
        self._write_chapter_row(ctx, self.CHAPTER, title, body, position)

    def _other(self, ctx: BackupContext, body: str) -> None:
        self._write_chapter_row(ctx, "chapter-other", "Andere", body, 9)

    def _commit(self, ctx: BackupContext, message: str) -> str:
        self.store.commit(ctx, message, push=False)
        return self.store.entries(ctx)[-1]["id"]

    def _timeline(self, ctx: BackupContext, **options: Any) -> dict[str, Any]:
        return self.store.chapter_timeline(ctx, self.CHAPTER, **options)

    def _changes(self, timeline: dict[str, Any]) -> list[tuple[str, str]]:
        return [(entry["subject"], entry["change"]) for entry in timeline["entries"]]

    # (1)
    def test_the_first_version_with_the_chapter_counts_as_created(self):
        ctx = self._world("world-a")
        self._row(ctx, "Erster Text.")
        self._commit(ctx, "Anfang")

        timeline = self._timeline(ctx)

        self.assertEqual(self._changes(timeline), [("Anfang", "created")])
        self.assertEqual(timeline["skipped"], 0)
        self.assertIsNone(timeline["next"])
        self.assertEqual(
            set(timeline["entries"][0]),
            {"hash", "shortHash", "date", "subject", "kind", "change"},
        )

    # (2)
    def test_a_version_that_left_the_chapter_alone_is_skipped_and_counted(self):
        ctx = self._world("world-a")
        self._row(ctx, "Text.")
        self._commit(ctx, "Anfang")
        self._other(ctx, "Etwas anderes.")
        self._commit(ctx, "Nur das andere")

        timeline = self._timeline(ctx)

        self.assertEqual(self._changes(timeline), [("Anfang", "created")])
        self.assertEqual(timeline["skipped"], 1)

    def test_a_changed_chapter_under_unchanged_mirrors_is_edited(self):
        """Mirrors are derived and may be stale; only the database decides."""
        ctx = self._world("world-a")
        self._row(ctx, "Alt.")
        self._write(ctx, "# Kapitel\n\nAlt.\n")
        self._commit(ctx, "Alt")
        self._row(ctx, "Neu.")  # the mirror write failed: still the old text
        self._commit(ctx, "Neu")

        self.assertEqual(
            self._changes(self._timeline(ctx)), [("Neu", "edited"), ("Alt", "created")]
        )

    def test_a_version_with_the_same_database_does_not_open_the_parent(self):
        ctx = self._world("world-a")
        self._row(ctx, "Text.")
        self._write(ctx, "# Kapitel\n\nText.\n")
        self._commit(ctx, "Anfang")
        # Only a mirror changes; the database is byte for byte the same.
        (ctx.profiles / "01 - Mara.md").write_text("# Mara\n", encoding="utf-8")
        self._commit(ctx, "Anderes")

        with patch.object(self.store, "_chapter_record", wraps=self.store._chapter_record) as read:
            timeline = self._timeline(ctx)

        self.assertEqual(self._changes(timeline), [("Anfang", "created")])
        self.assertEqual(timeline["skipped"], 1)
        # Only the newest version is opened: its parent has the same database, and the
        # first version then reads from the cache.
        self.assertEqual(read.call_count, 1)

    # (3)
    def test_a_renamed_and_moved_chapter_stays_one_line(self):
        ctx = self._world("world-a")
        self._row(ctx, "Text.", title="Alt", position=1)
        self._write(ctx, "# Alt\n\nText.\n", "01 - Alt.md")
        self._commit(ctx, "Anfang")
        self._row(ctx, "Text.", title="Neu", position=3)
        (ctx.manuscripts / "01 - Alt.md").unlink()
        self._write(ctx, "# Neu\n\nText.\n", "03 - Neu.md")
        self._commit(ctx, "Umbenannt")
        self._row(ctx, "Text, länger.", title="Neu", position=3)
        self._write(ctx, "# Neu\n\nText, länger.\n", "03 - Neu.md")
        self._commit(ctx, "Länger")

        timeline = self._timeline(ctx)

        self.assertEqual(self._changes(timeline), [("Länger", "edited"), ("Anfang", "created")])
        self.assertEqual(timeline["skipped"], 1, "renaming and moving alone is no edit")

    # (4)
    def test_a_removed_chapter_is_deleted(self):
        ctx = self._world("world-a")
        self._row(ctx, "Text.")
        self._commit(ctx, "Anfang")
        with closing(sqlite3.connect(ctx.database)) as database, database:
            database.execute("DELETE FROM chapters WHERE id=?", (self.CHAPTER,))
        self._other(ctx, "Damit sich etwas ändert.")
        self._commit(ctx, "Gestrichen")

        self.assertEqual(
            self._changes(self._timeline(ctx)), [("Gestrichen", "deleted"), ("Anfang", "created")]
        )

    # (5)
    def test_pages_go_back_through_before_and_next(self):
        ctx = self._world("world-a")
        for number in range(5):
            self._row(ctx, f"Fassung {number}.")
            self._commit(ctx, f"F{number}")

        seen: list[str] = []
        before = ""
        pages = 0
        while True:
            page = self._timeline(ctx, limit=2, before=before)
            seen += [entry["subject"] for entry in page["entries"]]
            pages += 1
            if page["next"] is None:
                break
            # A next that does not move would page forever; fail instead of hanging.
            self.assertLess(pages, 5, "the pages do not move back through the history")
            before = page["next"]

        self.assertEqual(seen, ["F4", "F3", "F2", "F1", "F0"])
        self.assertEqual(pages, 3)

    def test_an_unknown_before_is_not_found(self):
        ctx = self._world("world-a")
        self._row(ctx, "Text.")
        self._commit(ctx, "Anfang")
        with self.assertRaises(HistoryRevisionNotFound):
            self._timeline(ctx, before="0" * 64)

    # (7)
    def test_a_page_opens_at_most_limit_plus_one_databases_and_none_the_second_time(self):
        ctx = self._world("world-a")
        for number in range(6):
            self._row(ctx, f"Fassung {number}.")
            self._commit(ctx, f"F{number}")

        with (
            patch.object(self.store, "_chapter_record", wraps=self.store._chapter_record) as read,
            patch.object(self.store, "entries", wraps=self.store.entries) as entries,
        ):
            first = self._timeline(ctx, limit=3)
            opened_first = read.call_count
            entries_first = entries.call_count
            second = self._timeline(ctx, limit=3)

        self.assertEqual(len(first["entries"]), 3)
        self.assertLessEqual(opened_first, 3 + 1)
        self.assertEqual(read.call_count, opened_first, "the second page reopened databases")
        self.assertEqual(second, first)
        self.assertEqual(entries_first, 1, "the index is read once per request")

    # (8)
    def test_the_injected_clock_dates_the_versions(self):
        moments = iter([datetime(2026, 11, 1, 21, 40), datetime(2026, 11, 7, 18, 16)])
        store = SnapshotStore(self.root / "history-clock", now=lambda: next(moments))
        database = self.root / "clock.sqlite3"
        manuscripts = self.root / "manuscripts" / "clock"
        profiles = self.root / "profiles" / "clock"
        manuscripts.mkdir(parents=True)
        profiles.mkdir(parents=True)
        sqlite3.connect(database).close()
        ctx = store.context("clock", "", database, manuscripts, profiles)
        self._write_chapter_row(ctx, self.CHAPTER, "Kapitel", "Eins.", 1)
        store.commit(ctx, "Eins", push=False)
        self._write_chapter_row(ctx, self.CHAPTER, "Kapitel", "Zwei.", 1)
        store.commit(ctx, "Zwei", push=False)

        dates = [entry["date"] for entry in store.chapter_timeline(ctx, self.CHAPTER)["entries"]]

        # Stored naive, handed out with the server's offset (F-R2-2).
        self.assertEqual(
            dates, [wire_time("2026-11-07T18:16:00"), wire_time("2026-11-01T21:40:00")]
        )

    # (9)
    def test_a_parent_missing_on_this_machine_is_unknown(self):
        ctx = self._world("world-a")
        self._row(ctx, "Alt.")
        self._commit(ctx, "Alt")
        self._row(ctx, "Neu.")
        self._commit(ctx, "Neu")
        newest = self.store.entries(ctx)[-1]
        (ctx.root / "index.jsonl").write_text(
            json.dumps(newest, ensure_ascii=False) + "\n", encoding="utf-8"
        )

        self.assertEqual(self._changes(self._timeline(ctx)), [("Neu", "unknown")])

    # (10)
    def test_a_version_without_a_chapter_table_is_unknown(self):
        ctx = self._world("world-a")
        self._write(ctx, "# Kapitel\n\nNur der Spiegel.\n")
        self._commit(ctx, "Ohne Tabelle")

        self.assertEqual(self._changes(self._timeline(ctx)), [("Ohne Tabelle", "unknown")])

    # (11)
    def test_a_change_of_formatting_alone_is_an_edit(self):
        ctx = self._world("world-a")
        body = "Ein Satz mit Gewicht."
        self._write_marked_chapter_row(
            ctx, self.CHAPTER, body, [{"from": 4, "to": 8, "kind": "italic"}]
        )
        self._commit(ctx, "Kursiv")
        self._write_marked_chapter_row(
            ctx, self.CHAPTER, body, [{"from": 4, "to": 8, "kind": "bold"}]
        )
        self._commit(ctx, "Fett")

        self.assertEqual(
            self._changes(self._timeline(ctx)), [("Fett", "edited"), ("Kursiv", "created")]
        )
