"""The same restore request runs exactly once (T-446): receipts, the list of first sights, routes."""

from __future__ import annotations

import contextlib
import dataclasses
import json
import sqlite3
import threading
import unittest
import urllib.error
import urllib.request
from contextlib import closing
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.application.backups import repeats
from quiltor.application.backups.errors import ConflictingRestoreRequest, RestoreTargetChanged
from quiltor.application.backups.repeats import FirstSights
from quiltor.application.backups.types import BackupAuthorization, RestoreAnswer, RestoreReceipt
from quiltor.application.backups.use_cases import BackupUseCases
from quiltor.application.telemetry import UseCaseObserver
from quiltor.delivery.http.routes import history as history_routes
from quiltor.infrastructure.persistence.adapters.backups import SQLiteBackupRepository
from quiltor.infrastructure.persistence.sqlite import restore as restore_module
from quiltor.infrastructure.persistence.sqlite import restore_receipts
from quiltor.infrastructure.persistence.sqlite.restore_receipts import RECEIPTS_KEY
from tests.python import test_restore_crash as crash
from tests.python import test_restore_prepare as prepare
from tests.python import test_two_processes as processes
from tests.python.request_timeout import REQUEST_TIMEOUT
from tests.python.restore_stops import services

KEY = "first-click-key"
WAYS = ("local", "version", "server")
AUTHORIZATION = BackupAuthorization("https://backup.test", "token")


class ReceiptCase(prepare.RestoreCase):
    """A world with one state to go back to, kept in every way there is."""

    def setUp(self) -> None:
        super().setUp()
        self.context = dataclasses.replace(self.context, title="Welt")
        self.local = SQLiteBackupRepository()
        self.remote = MagicMock()
        self.remote.fetch_blob.side_effect = lambda _context, digest, _authorization: (
            self.history._read_blob(self.context, digest)
        )
        self.backups = self.use_cases()
        self.write("alt")
        self.entry = self.version()
        self.remote.snapshots.return_value = [self.entry]
        restore_module.backup_if_due(
            force=True, db_path=self.location.database, backups_dir=self.location.backups
        )
        self.name = self.local.list_local(self.location.backups)[0]["name"]
        self.write("neu")

    def use_cases(self) -> BackupUseCases:
        """What a process of its own has: the same files, nothing in memory."""
        return BackupUseCases(
            self.worlds,
            self.documents,
            self.local,
            self.history,
            self.remote,
            MagicMock(),
            UseCaseObserver(MagicMock(), MagicMock()),
        )

    def ask(
        self,
        way: str,
        key: str | None = KEY,
        target: str | None = None,
        backups: BackupUseCases | None = None,
    ) -> RestoreAnswer:
        backups = backups or self.backups
        if way == "local":
            return backups.restore_local(target or self.name, self.location, key)
        if way == "version":
            return backups.restore_version(
                self.context, self.location, self.world, "alice", target or self.entry["id"], key
            )
        return backups.restore_remote(
            self.world,
            "alice",
            self.entry["id"] if target is None else target,
            "https://backup.test",
            AUTHORIZATION,
            key,
        )

    def keys(self, database: Path | None = None) -> list[str]:
        with closing(sqlite3.connect(database or self.location.database)) as opened:
            row = opened.execute("SELECT value FROM meta WHERE key=?", (RECEIPTS_KEY,)).fetchone()
        return [entry["key"] for entry in json.loads(row[0])] if row else []

    def set_receipts(self, *keys: str) -> None:
        entries = [{"key": key, "what": "w", "answer": {"ok": True}} for key in keys]
        self.set_meta(RECEIPTS_KEY, json.dumps(entries))

    def safety_copies(self, way: str) -> int:
        if way == "local":
            return len(self.local.list_local(self.location.backups))
        kinds = [entry.get("kind") for entry in self.history.entries(self.context)]
        return kinds.count("before-restore")


class RestoredTimeTests(ReceiptCase):
    def test_every_restore_by_the_user_starts_the_time_of_unused_map_images_anew(self):
        """An older state comes back, whichever way (D-803); no way says so itself."""
        for way in WAYS:
            with self.subTest(way):
                self.write("neu")
                self.set_meta("last_restore_at", "2026-01-01T00:00:00+00:00")
                before = datetime.now(UTC)
                self.ask(way, f"{KEY}-{way}")
                self.assertEqual(self.text(), "alt")
                restored = self.meta("last_restore_at")
                assert restored is not None, "the restore left no time"
                self.assertGreaterEqual(datetime.fromisoformat(restored), before)

    def test_every_restore_by_the_user_keeps_the_days_written_since(self):
        """What was written stays counted (T-204); no way says so itself."""
        for way in WAYS:
            with self.subTest(way):
                self.write("neu")
                state = self.documents.load("manuscript", self.location.database)
                state["writingDays"] = {"2026-03-01": 7}
                self.documents.save("manuscript", state, None, self.location.database)
                self.ask(way, f"{KEY}-days-{way}")
                restored = self.documents.load("manuscript", self.location.database)
                self.assertEqual(restored["chapters"][0]["body"], "alt")
                self.assertEqual(restored.get("writingDays"), {"2026-03-01": 7})


class RepeatTests(ReceiptCase):
    def test_a_repeat_after_another_save_changes_nothing_and_gets_the_first_answer(self):
        for way in WAYS:
            with self.subTest(way):
                key = f"{KEY}-{way}"
                self.write("vorher")
                first = self.ask(way, key)
                self.assertEqual(self.text(), "alt")
                self.write("von Tab B")
                copies, revisions = self.safety_copies(way), self.revisions()
                self.assertEqual(self.ask(way, key), first)
                # Another process, or this one after a restart, knows it as well.
                self.assertEqual(self.ask(way, key, backups=self.use_cases()), first)
                self.assertEqual(self.text(), "von Tab B")
                self.assertEqual((self.safety_copies(way), self.revisions()), (copies, revisions))

    def test_the_stored_answer_holds_no_title(self):
        self.ask("server")
        self.assertNotIn("Welt", self.meta(RECEIPTS_KEY) or "")

    def test_a_repeat_is_answered_when_the_backup_has_been_rotated_out(self):
        first = self.ask("local")
        (self.location.backups / self.name).unlink()
        self.assertEqual(self.ask("local"), first)

    def test_another_click_runs_and_so_does_one_without_a_key(self):
        for way in WAYS:
            for keys in ((f"click-one-{way}", f"click-two-{way}"), (None, None)):
                with self.subTest(way=way, keys=keys):
                    for key in keys:
                        self.write("dazwischen")
                        self.ask(way, key)
                        self.assertEqual(self.text(), "alt")

    def test_the_same_key_for_something_else_is_refused(self):
        for way in WAYS:
            with self.subTest(way):
                key = f"{KEY}-{way}"
                self.ask(way, key)
                self.write("von Tab B")
                other = "backup-x.sqlite3" if way == "local" else "0" * 64
                with self.assertRaises(ConflictingRestoreRequest):
                    self.ask(way, key, other)
                with self.assertRaises(ConflictingRestoreRequest):
                    self.ask("version" if way != "version" else "local", key)
                self.assertEqual(self.text(), "von Tab B")

    def test_a_late_repeat_of_the_first_after_a_second_restore_runs_nothing(self):
        for way in WAYS:
            with self.subTest(way):
                self.ask(way, f"one-{way}")
                self.ask(way, f"two-{way}")
                self.write("danach")
                self.ask(way, f"one-{way}")
                self.assertEqual(self.text(), "danach")

    def test_a_missing_world_remembers_the_restore_that_made_it(self):
        self.location.database.unlink()
        first = self.ask("server")
        self.assertEqual(self.keys(), [KEY])
        self.write("danach")
        self.assertEqual(self.ask("server"), first)
        self.assertEqual(self.text(), "danach")

    def test_another_accounts_world_tells_nothing(self):
        self.ask("server")
        found = self.local.find_restore(self.location.database, KEY, "bob")
        self.assertEqual((found.receipt, found.revisions), (None, None))
        with self.assertRaises(PermissionError):
            self.backups.restore_remote(
                self.world, "bob", self.entry["id"], "https://backup.test", AUTHORIZATION, KEY
            )


class ReceiptsStayWithTheWorldTests(ReceiptCase):
    def test_they_are_the_targets_never_the_backups(self):
        # A backup and a version that carry receipts of their own.
        self.set_receipts("from-the-backup")
        self.write("alt")
        self.entry = self.version()
        self.remote.snapshots.return_value = [self.entry]
        restore_module.backup_if_due(
            force=True, db_path=self.location.database, backups_dir=self.location.backups
        )
        self.name = self.local.list_local(self.location.backups)[0]["name"]
        for way in WAYS:
            for key in (None, f"{KEY}-{way}"):
                for target in ((), ("from-the-target",)):
                    with self.subTest(way=way, key=key, target=target):
                        self.set_receipts(*target)
                        if key is not None:
                            key = f"{KEY}-{way}-{len(target)}"
                        self.ask(way, key)
                        self.assertEqual(self.keys(), [*target, *([key] if key else [])])

    def test_a_pull_and_its_way_back_keep_the_targets_as_well(self):
        # What a pull calls, with no key at all; twice, as with the way back.
        self.set_receipts("from-the-version")
        self.entry = self.version()
        self.set_receipts("from-the-target")
        for _ in range(2):
            before = self.revisions()
            self.history.restore(
                self.context,
                self.entry,
                prepare=lambda staged, before=before: self.worlds.prepare_restore(
                    staged, "alice", before, "pull", self.location.database
                ),
            )
            self.assertEqual(self.keys(), ["from-the-target"])

    def test_only_the_last_eight_are_kept(self):
        for number in range(9):
            self.ask("version", f"click-{number}")
        self.assertEqual(self.keys(), [f"click-{number}" for number in range(1, 9)])

    def test_what_cannot_be_read_counts_as_none(self):
        values = ("{", "{}", "[1]", '[{"key":1,"what":"w","answer":{}}]', "null")
        for number, value in enumerate(values):
            with self.subTest(value):
                self.set_meta(RECEIPTS_KEY, value)
                key = f"click-{number}-again"
                self.ask("version", key)
                self.assertEqual(self.keys(), [key])
        with closing(sqlite3.connect(self.location.database)) as opened, opened:
            opened.execute(
                "UPDATE meta SET value=CAST(x'fffe' AS TEXT) WHERE key=?", (RECEIPTS_KEY,)
            )
        self.ask("local", "click-local")
        self.assertEqual(self.keys(), ["click-local"])

    def test_a_locked_world_is_not_taken_for_one_without_receipts(self):
        error = sqlite3.OperationalError("database is locked")
        error.sqlite_errorcode = sqlite3.SQLITE_BUSY
        with (
            patch.object(restore_receipts, "connection", side_effect=error),
            self.assertRaises(sqlite3.OperationalError),
        ):
            self.local.find_restore(self.location.database, KEY)

    def test_receipts_and_revisions_are_of_one_moment(self):
        real = restore_receipts._receipt

        def changed_after_the_receipt(opened, key):
            found = real(opened, key)
            with patch.object(restore_receipts, "_receipt", real):
                self.ask("version")
            return found

        before = self.revisions()
        with patch.object(restore_receipts, "_receipt", changed_after_the_receipt):
            found = restore_receipts.find_restore(self.location.database, "somebody-elses")
        self.assertIsNone(found.receipt)
        self.assertEqual(found.revisions, before)

    def test_revisions_that_cannot_be_read_are_not_remembered(self):
        self.set_meta("manuscript_revision", "kaputt")
        found = self.local.find_restore(self.location.database, KEY)
        self.assertEqual((found.receipt, found.revisions), (None, None))

    def test_a_damaged_world_is_still_repaired(self):
        self.write("neu " + "x" * 80000)
        with closing(sqlite3.connect(self.location.database)) as opened:
            opened.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        content = bytearray(self.location.database.read_bytes())
        leaf = next(at for at in range(8192, len(content), 4096) if content[at] == 0x0D)
        content[leaf + 7] = (content[leaf + 7] + 37) % 60 or 1
        self.location.database.write_bytes(bytes(content))
        self.ask("version")
        self.assertEqual(self.text(), "alt")

    def test_an_empty_file_is_not_touched_by_looking(self):
        empty = self.root / "empty.sqlite3"
        empty.write_bytes(b"")
        found = self.local.find_restore(empty, KEY)
        self.assertEqual((found.receipt, found.revisions), (None, None))
        self.assertEqual(empty.stat().st_size, 0)


class FirstSightTests(ReceiptCase):
    def failing(self, way: str):
        if way == "local":
            return patch.object(restore_module, "copy_database", side_effect=OSError("full"))
        return patch.object(self.history, "restore", side_effect=OSError("full"))

    def test_a_first_try_that_failed_is_not_repeated_over_another_save(self):
        for way in WAYS:
            with self.subTest(way):
                with self.failing(way), self.assertRaises(OSError):
                    self.ask(way, f"{KEY}-{way}")
                self.write("von Tab B")
                with self.assertRaises(RestoreTargetChanged):
                    self.ask(way, f"{KEY}-{way}")
                self.assertEqual(self.text(), "von Tab B")

    def test_a_first_try_that_failed_succeeds_the_second_time_when_nobody_saved(self):
        for way in WAYS:
            with self.subTest(way):
                self.write("neu")
                with self.failing(way), self.assertRaises(OSError):
                    self.ask(way, f"{KEY}-{way}")
                self.ask(way, f"{KEY}-{way}")
                self.assertEqual(self.text(), "alt")

    def test_it_is_remembered_for_an_hour_for_64_keys_and_per_world(self):
        now = [0.0]
        sights = FirstSights(lambda: now[0])
        world, other = Path("a"), Path("b")
        sights.check(world, KEY, {"manuscript": 1})
        sights.check(other, KEY, {"manuscript": 9})
        sights.check(world, KEY, {"manuscript": 1})
        now[0] = 3599.0
        with self.assertRaises(RestoreTargetChanged):
            sights.check(world, KEY, {"manuscript": 2})
        now[0] = 3600.0
        sights.check(world, KEY, {"manuscript": 2})
        for number in range(64):
            sights.check(world, f"click-{number}", {"manuscript": 2})
        sights.check(world, KEY, {"manuscript": 3})
        self.assertLessEqual(len(sights._seen), repeats._KEPT)


class TwoProcessesTests(ReceiptCase):
    def test_a_save_of_another_process_during_a_local_restore_is_not_written_over(self):
        real = restore_module.backup_if_due

        def saves(**options):
            real(**options)
            self.write("vom zweiten Prozess")

        for key in (None, KEY):
            with self.subTest(key):
                self.write("neu")
                with (
                    patch.object(restore_module, "backup_if_due", saves),
                    self.assertRaises(RestoreTargetChanged),
                ):
                    self.ask("local", key)
                self.assertEqual(self.text(), "vom zweiten Prozess")

    def test_a_save_before_the_safety_copy_costs_none(self):
        copies = self.safety_copies("local")
        with self.assertRaises(RestoreTargetChanged):
            self.local.restore_local(
                self.name,
                self.location.database,
                self.location.backups,
                {**self.revisions(), "manuscript": 999},
            )
        self.assertEqual(self.safety_copies("local"), copies)

    def test_a_receipt_that_appears_between_the_look_and_the_write_is_the_answer(self):
        for way in WAYS:
            for moment in ("before", "in-between"):
                with self.subTest(way=way, moment=moment):
                    key = f"{KEY}-{way}-{moment}"
                    self.write("neu")
                    other = self.use_cases()
                    answers: list[dict[str, Any]] = []

                    def done_elsewhere(
                        answers=answers, way=way, key=key, other=other, moment=moment
                    ) -> None:
                        if not answers:
                            answers.append({})
                            answers[0] = self.ask(way, key, backups=other)
                            self.write(f"danach {moment}")

                    if way == "local":
                        real_confirm = restore_module._refuse_changed_target
                        calls = [0]

                        def look(
                            *args, calls=calls, moment=moment, real=real_confirm, do=done_elsewhere
                        ):
                            calls[0] += 1
                            if calls[0] == 1 and moment == "before":
                                do()
                            real(*args)
                            if calls[0] == 1 and moment == "in-between":
                                do()

                        stop = patch.object(restore_module, "_refuse_changed_target", look)
                    else:
                        real_guard = self.worlds.check_restore_target
                        calls = [0]

                        def guard(
                            *args, calls=calls, moment=moment, real=real_guard, do=done_elsewhere
                        ):
                            calls[0] += 1
                            if calls[0] == 1 and moment == "before":
                                do()
                            real(*args)
                            if calls[0] == 1 and moment == "in-between":
                                do()

                        stop = patch.object(self.worlds, "check_restore_target", guard)
                    with stop:
                        answer = self.ask(way, key)
                    self.assertEqual(answer, answers[0])
                    self.assertEqual(self.text(), f"danach {moment}")
                    self.assertEqual(self.keys().count(key), 1)


class OneMomentTests(ReceiptCase):
    def test_a_restore_that_commits_between_receipt_and_revisions_is_still_the_answer(self):
        real = restore_receipts.refuse_if_done
        for way in WAYS:
            with self.subTest(way):
                key = f"{KEY}-{way}"
                self.write("neu")
                other, calls = self.use_cases(), [0]
                answers: list[dict[str, Any]] = []

                def look(opened, request, calls=calls, way=way, key=key, other=other, into=answers):
                    calls[0] += 1
                    first = calls[0] == 1
                    real(opened, request)
                    if first:
                        into.append(self.ask(way, key, backups=other))

                with patch.object(restore_receipts, "refuse_if_done", look):
                    answer = self.ask(way, key)
                self.assertEqual(answer, answers[0])
                self.assertEqual(self.keys().count(key), 1)

    def test_another_target_under_the_same_key_meanwhile_is_refused(self):
        real = self.worlds.check_restore_target
        done: list[bool] = []

        def guard(*args):
            if not done:
                done.append(True)
                self.ask("local", backups=self.use_cases())
                self.write("danach")
            real(*args)

        with (
            patch.object(self.worlds, "check_restore_target", guard),
            self.assertRaises(ConflictingRestoreRequest),
        ):
            self.ask("version")
        self.assertEqual(self.text(), "danach")


class VersionRouteTests(unittest.TestCase):
    def call(self, earlier: RestoreReceipt | None, *, preview: bool = False, full: bool = False):
        handler = MagicMock()
        handler.headers = {"Idempotency-Key": KEY}
        handler._read_json_body.return_value = {"id": "a" * 64}
        app = MagicMock()
        app.lock = threading.Lock()
        app.version_restored.return_value = earlier
        app.restore_version.return_value = {"ok": True, "restored": "a" * 64, "files": 1}
        request = SimpleNamespace(
            world=SimpleNamespace(id="w", backup="b", document_location="l", preview=preview),
            session=SimpleNamespace(sub="alice"),
        )
        with patch.object(history_routes, "refuse_growth_over_quota", return_value=full):
            history_routes.restore(handler, cast(Any, request), app)
        return handler, app

    def test_a_repeat_is_answered_although_the_account_is_full_by_now(self):
        handler, app = self.call(RestoreReceipt("w", {"ok": True}), full=True)
        handler.send_json.assert_called_once_with({"ok": True})
        app.restore_version.assert_not_called()
        handler, app = self.call(None, full=True)
        handler.send_json.assert_not_called()
        app.restore_version.assert_not_called()

    def test_a_repeat_makes_good_a_promotion_the_first_run_did_not_reach(self):
        _, app = self.call(RestoreReceipt("w", {"ok": True}, promote=True))
        app.finish_promotion.assert_called_once_with("w")
        _, app = self.call(RestoreReceipt("w", {"ok": True}), preview=False)
        app.finish_promotion.assert_not_called()

    def test_a_first_run_says_whether_it_owes_one(self):
        for preview in (True, False):
            _, app = self.call(None, preview=preview)
            self.assertEqual(app.restore_version.call_args.args[-2:], (KEY, preview))
            self.assertEqual(app.finish_promotion.call_count, int(preview))


class PromotionReceiptTests(ReceiptCase):
    def test_what_a_restore_owes_is_in_its_receipt(self):
        for promote in (True, False):
            key = f"{KEY}-{promote}"
            self.backups.restore_version(
                self.context, self.location, self.world, "alice", self.entry["id"], key, promote
            )
            found = self.backups.version_restored(self.location, self.entry["id"], key)
            assert found is not None
            self.assertEqual(found.promote, promote)
        self.assertIsNone(self.backups.version_restored(self.location, self.entry["id"], None))
        with self.assertRaises(ConflictingRestoreRequest):
            self.backups.version_restored(self.location, "0" * 64, f"{KEY}-True")


def post(
    port: int, path: str, body: Any, key: str | None, timeout: float = REQUEST_TIMEOUT
) -> tuple[int, dict[str, Any]]:
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}{path}",
        json.dumps(body).encode(),
        {"Content-Type": "application/json", **({"Idempotency-Key": key} if key else {})},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as answer:
            return answer.status, json.loads(answer.read())
    except urllib.error.HTTPError as error:
        with error:
            return error.code, json.loads(error.read())


class RealServersTests(processes.TwoProcessTestCase):
    def put(self, port: int, world: str, text: str) -> None:
        url = f"http://127.0.0.1:{port}/api/manuscript?world={world}"
        with urllib.request.urlopen(url, timeout=REQUEST_TIMEOUT) as answer:
            document, etag = json.load(answer), answer.headers["ETag"]
        chapter = document["payload"]["chapters"][0]
        chapter.update(title="Kapitel", body=text)
        document["revision"] = int("".join(c for c in etag if c.isdigit()))
        request = urllib.request.Request(
            url,
            json.dumps(document).encode(),
            {"Content-Type": "application/json", "If-Match": etag},
            method="PUT",
        )
        urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT).close()

    def text(self, port: int, world: str) -> str:
        url = f"http://127.0.0.1:{port}/api/manuscript?world={world}"
        with urllib.request.urlopen(url, timeout=REQUEST_TIMEOUT) as answer:
            return json.load(answer)["payload"]["chapters"][0]["body"]

    def revision(self, port: int, world: str) -> int:
        url = f"http://127.0.0.1:{port}/api/manuscript?world={world}"
        with urllib.request.urlopen(url, timeout=REQUEST_TIMEOUT) as answer:
            return int("".join(c for c in answer.headers["ETag"] if c.isdigit()))

    def prepared(self) -> tuple[Any, Any, str, dict[str, tuple[str, dict[str, Any]]]]:
        first, second = self.started(), self.started()
        world = first.world()
        self.put(first.port, world, "ALT")
        first.call("/api/backup", {"worldId": world, "message": "v1", "push": False})
        version = first.call(f"/api/history?world={world}")[1]["commits"][0]["hash"]
        backup = first.call(f"/api/backups?world={world}")[1]["backups"][0]["name"]
        return (
            first,
            second,
            world,
            {
                "version": (f"/api/history/restore?world={world}", {"id": version}),
                "local": ("/api/backups/restore", {"worldId": world, "name": backup}),
            },
        )

    def test_a_repeat_at_the_other_process_is_answered_and_codes_reach_the_client(self):
        first, second, world, ways = self.prepared()
        for way, (path, body) in ways.items():
            with self.subTest(way):
                self.put(first.port, world, "NEU")
                status, answer = post(first.port, path, body, f"{KEY}-{way}")
                self.assertEqual(status, 200, answer)
                self.put(second.port, world, "TABB")
                self.assertEqual(post(second.port, path, body, f"{KEY}-{way}"), (200, answer))
                self.assertEqual(self.text(first.port, world), "TABB")
                wrong = {**body, "id": "f" * 64, "name": "backup-x.sqlite3"}
                status, answer = post(first.port, path, wrong, f"{KEY}-{way}")
                self.assertEqual(
                    (status, answer["error"]["code"]), (409, "backup.conflicting_request")
                )
        # A real failure of the local way keeps its code.
        status, answer = post(first.port, ways["local"][0], {**ways["local"][1], "name": "x"}, None)
        self.assertEqual((status, answer["error"]["code"]), (400, "backup.restore_failed"))
        # The list of first sights, through the route: the first try fails, somebody saves.
        missing = {"worldId": world, "name": "backup-missing.sqlite3"}
        self.assertEqual(post(first.port, ways["local"][0], missing, "key-missing")[0], 400)
        self.put(second.port, world, "TABB2")
        status, answer = post(first.port, ways["local"][0], missing, "key-missing")
        self.assertEqual((status, answer["error"]["code"]), (409, "backup.restore_target_changed"))
        # A key that does not fit is no key: it runs, as before.
        self.assertEqual(post(first.port, *ways["local"], "no!")[0], 200)

    def test_the_same_request_many_times_at_once_runs_once(self):
        first, second, world, ways = self.prepared()
        for way, (path, body) in ways.items():
            with self.subTest(way):
                self.put(first.port, world, "NEU")
                revision = self.revision(first.port, world)
                answers: list[tuple[int, dict[str, Any]]] = []
                threads = [
                    threading.Thread(
                        target=lambda *args, into=answers: into.append(post(*args)),
                        args=(port, path, body, f"many-{way}"),
                    )
                    for port in (first.port, second.port, first.port, second.port)
                ]
                for thread in threads:
                    thread.start()
                for thread in threads:
                    thread.join(60)
                # Nor is one in the other's way over a file of the history or a safety copy (T-461).
                self.assertEqual([status for status, _ in answers], [200] * 4, answers)
                done = [answer for _, answer in answers]
                self.assertEqual(done, [done[0]] * len(done))
                self.assertEqual(self.revision(first.port, world), revision + 1)
                self.put(second.port, world, "TABB")
                for server in (first, second):
                    self.assertEqual(
                        post(server.port, path, body, f"many-{way}"), (200, done[0]), answers
                    )
                self.assertEqual(self.text(first.port, world), "TABB")
                database = self.home / "data" / "worlds" / f"{world}.sqlite3"
                with closing(sqlite3.connect(database)) as opened:
                    (value,) = opened.execute(
                        "SELECT value FROM meta WHERE key=?", (RECEIPTS_KEY,)
                    ).fetchone()
                self.assertEqual(
                    [entry["key"] for entry in json.loads(value)].count(f"many-{way}"), 1
                )


class HardEndTests(crash.CrashMatrixTests):
    """The server ends in the middle of the request; the same request comes again."""

    def setUp(self) -> None:
        super().setUp()
        self.sent = threading.Event()

    def _request(self, port: int) -> urllib.request.Request:
        request = super()._request(port)
        request.add_header("Idempotency-Key", KEY)
        return request

    def test_the_repeat_runs_once_before_the_commit_and_not_again_after_it(self):
        for point, again in (("guarded", True), ("copying", True), ("copied", False)):
            with self.subTest(point=point):
                home = self.device(f"key-{point}", knows=True)
                app = services(home, self.endpoint)
                app.worlds.assign_owner(self.world, crash.config.LOCAL_OWNER)
                self.ended(home, "http", point, port=processes.free_port())
                app = services(home, self.endpoint)
                if again:
                    self.assertEqual(self.text(app, self.world), crash.NEWEST)
                else:
                    self.write(app, self.world, "von Tab B")
                port = processes.free_port()
                process = self._start(home, "http", "never", crash.subprocess.DEVNULL, port=port)
                try:
                    self._wait_for(port)
                    with urllib.request.urlopen(
                        self._request(port), timeout=REQUEST_TIMEOUT
                    ) as answer:
                        self.assertEqual(json.load(answer)["restored"], self.entry)
                finally:
                    process.kill()
                    process.wait(timeout=30)
                    if process.stdout is not None:
                        with contextlib.suppress(OSError):
                            process.stdout.close()
                expected = crash.OLD if again else "von Tab B"
                self.assertEqual(self.text(services(home, self.endpoint), self.world), expected)


# Only the new test: the matrix itself runs in its own module.
for _name in [name for name in dir(crash.CrashMatrixTests) if name.startswith("test_")]:
    setattr(HardEndTests, _name, None)


if __name__ == "__main__":
    unittest.main()
