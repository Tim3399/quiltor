"""The Markdown mirrors never overwrite or delete what a person wrote into them (T-438)."""

from __future__ import annotations

import contextlib
import json
import os
import tempfile
import time
import unittest
from pathlib import Path
from typing import Any, cast
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.application.backup_manifest import (
    BackupContractError,
    SnapshotManifest,
    SyncHead,
    _validate_logical_path,
    portable_name,
)
from quiltor.application.backups.types import BackupResult
from quiltor.bootstrap import (
    build_application_services,
    build_feature_availability,
    build_observability,
)
from quiltor.infrastructure.persistence import mirror
from quiltor.infrastructure.persistence.sqlite import restore as local_restore
from quiltor.infrastructure.persistence.sqlite.config import SQLitePaths
from quiltor.infrastructure.platform import system
from tests.python.narrowing import described_files

HAND = "Von Hand "


def chapter(chapter_id: str, title: str, body: str) -> dict:
    return {"id": chapter_id, "title": title, "body": body, "note": ""}


class MirrorCase(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.data = Path(self.temp.name).resolve()
        self.services = build_application_services(
            build_feature_availability(),
            build_observability(),
            SQLitePaths.from_data_directory(self.data),
        )
        self.world = self.services.worlds.create("Welt", "", "author")["id"]
        self.location = self.services.worlds.open(self.world, "author").paths.documents
        self.folder = self.location.manuscript_mirrors
        self.revision = self.services.documents.load("manuscript", self.location.database).revision

    def save(self, *chapters: dict, structure: dict | None = None):
        state: dict = {"chapters": list(chapters)}
        if structure is not None:
            state["structure"] = structure
        result = self.services.documents.save_with_status(
            "manuscript", state, self.revision, self.location
        )
        self.revision = result.revision
        return result

    def files(self) -> dict[str, bytes]:
        return {path.name: path.read_bytes() for path in self.folder.glob("*.md")}

    def hand_files(self) -> dict[str, bytes]:
        return {name: data for name, data in self.files().items() if name.startswith(HAND)}

    def ledger(self) -> dict:
        return json.loads(mirror.ledger_path(self.folder).read_text(encoding="utf-8"))


class HandEditTests(MirrorCase):
    def setUp(self) -> None:
        super().setUp()
        self.save(chapter("a", "Anfang", "Eins."), chapter("b", "Brand", "Zwei."))
        self.edited = b"# Anfang\n\nMeine eigene Fassung.\n"
        (self.folder / "01 - Anfang.md").write_bytes(self.edited)

    def assert_kept_once(self) -> None:
        hand = self.hand_files()
        self.assertEqual(list(hand.values()), [self.edited], sorted(hand))

    def test_saving_the_same_text_sets_the_hand_version_aside(self):
        self.save(chapter("a", "Anfang", "Eins."), chapter("b", "Brand", "Zwei."))
        self.assert_kept_once()
        self.assertIn(b"Eins.", self.files()["01 - Anfang.md"])

    def test_renaming_the_chapter_keeps_the_hand_version(self):
        self.save(chapter("a", "Beginn", "Eins."), chapter("b", "Brand", "Zwei."))
        self.assertEqual(self.files()["01 - Anfang.md"], self.edited)
        self.assertIn("01 - Beginn.md", self.files())

    def test_deleting_the_chapter_keeps_the_hand_version(self):
        self.save(chapter("b", "Brand", "Zwei."))
        self.assertEqual(self.files()["01 - Anfang.md"], self.edited)
        self.assertNotIn("02 - Brand.md", self.files())

    def test_reordering_keeps_the_hand_version(self):
        self.save(chapter("b", "Brand", "Zwei."), chapter("a", "Anfang", "Eins."))
        self.assertEqual(self.files()["01 - Anfang.md"], self.edited)
        self.assertEqual(
            sorted(self.files()), ["01 - Anfang.md", "01 - Brand.md", "02 - Anfang.md"]
        )

    def test_ten_saves_make_exactly_one_copy(self):
        for number in range(10):
            self.save(chapter("a", "Anfang", f"Eins {number}."), chapter("b", "Brand", "Zwei."))
        self.assert_kept_once()

    def test_a_file_of_ones_own_beside_the_mirrors_stays(self):
        own = self.folder / "99 - Eigene.md"
        own.write_bytes(b"Notizen")
        self.save(chapter("b", "Brand", "Zwei."))
        self.save(chapter("b", "Brand", "Zwei!"), chapter("c", "Neu", "Drei."))
        self.assertEqual(own.read_bytes(), b"Notizen")


class OwnFileTests(MirrorCase):
    def test_an_unchanged_own_file_goes_with_its_chapter(self):
        self.save(chapter("a", "Anfang", "Eins."))
        self.save(chapter("a", "Beginn", "Eins."))
        self.assertEqual(sorted(self.files()), ["01 - Beginn.md"])

    def test_a_change_of_case_only_renames_the_mirror(self):
        self.save(chapter("a", "brand", "Feuer."))
        self.save(chapter("a", "Brand", "Feuer."))
        self.assertEqual(sorted(self.files()), ["01 - Brand.md"])
        self.assertEqual(self.hand_files(), {})

    def test_a_byte_order_mark_or_line_ends_are_no_hand_work(self):
        self.save(chapter("a", "Anfang", "Eins.\nZwei."))
        path = self.folder / "01 - Anfang.md"
        text = path.read_bytes()
        path.write_bytes(b"\xef\xbb\xbf" + text.replace(b"\n", b"\r\n"))
        self.save(chapter("a", "Anfang", "Eins.\nDrei."))
        self.assertEqual(self.hand_files(), {})
        self.assertIn(b"Drei.", path.read_bytes())

    def test_a_file_that_is_no_utf8_is_set_aside_and_the_rest_is_written(self):
        self.save(chapter("a", "Anfang", "Eins."), chapter("b", "Brand", "Zwei."))
        (self.folder / "01 - Anfang.md").write_bytes(b"\xff\xfe kaputt")
        self.save(chapter("a", "Anfang", "Eins!"), chapter("b", "Brand", "Zwei!"))
        self.assertEqual(list(self.hand_files().values()), [b"\xff\xfe kaputt"])
        self.assertIn(b"Eins!", self.files()["01 - Anfang.md"])
        self.assertIn(b"Zwei!", self.files()["02 - Brand.md"])


@unittest.skipUnless(system.os_name() == "windows", "an open file blocks a replace only on Windows")
class LockedFileTests(MirrorCase):
    def test_a_held_file_is_left_the_rest_finished_and_caught_up_later(self):
        self.save(chapter("a", "Anfang", "Eins."), chapter("b", "Brand", "Zwei."))
        held = self.folder / "01 - Anfang.md"
        before = held.read_bytes()
        with open(held, "rb"):
            for number in range(10):
                result = self.save(
                    chapter("a", "Anfang", f"Eins {number}."), chapter("b", "Brand", "Zwei!")
                )
                self.assertEqual(result.warnings, ("backup.mirror_failed",))
            self.assertEqual(held.read_bytes(), before)
            self.assertIn(b"Zwei!", self.files()["02 - Brand.md"])
        result = self.save(chapter("a", "Anfang", "Eins neu."), chapter("b", "Brand", "Zwei!"))
        self.assertEqual(result.warnings, ())
        self.assertEqual(self.hand_files(), {})  # the old own text stayed known (F-438-3)
        self.assertIn(b"Eins neu.", held.read_bytes())

    def test_a_held_hand_version_is_never_deleted_to_make_room(self):
        self.save(chapter("a", "Anfang", "Eins."))
        held = self.folder / "01 - Anfang.md"
        held.write_bytes(b"meins")
        with open(held, "rb"):
            result = self.save(chapter("a", "Anfang", "Eins!"))
            self.assertEqual(result.warnings, ("backup.mirror_failed",))
        self.save(chapter("a", "Anfang", "Eins!"))
        self.assertEqual(list(self.hand_files().values()), [b"meins"])


class FirstRunTests(MirrorCase):
    """After the update there is no ledger: what the database gave before is adopted."""

    def setUp(self) -> None:
        super().setUp()
        self.save(chapter("a", "Anfang", "Eins."), chapter("b", "Brand", "Zwei."))
        (self.folder / "02 - Brand.md").write_bytes(b"geaendert")
        (self.folder / "07 - Fremd.md").write_bytes(b"fremd")
        mirror.ledger_path(self.folder).unlink()

    def test_unchanged_files_are_adopted_changed_ones_set_aside_once_foreign_ones_stay(self):
        self.save(chapter("a", "Anfang", "Eins!"), chapter("b", "Brand", "Zwei!"))
        self.save(chapter("a", "Anfang", "Eins?"), chapter("b", "Brand", "Zwei?"))
        self.assertEqual(list(self.hand_files().values()), [b"geaendert"])
        self.assertEqual(self.files()["07 - Fremd.md"], b"fremd")
        self.assertIn(b"Eins?", self.files()["01 - Anfang.md"])
        self.assertIn(b"Zwei?", self.files()["02 - Brand.md"])

    def test_an_unreadable_ledger_is_a_first_run(self):
        mirror.ledger_path(self.folder).write_bytes(b"{kaputt")
        self.save(chapter("a", "Anfang", "Eins!"), chapter("b", "Brand", "Zwei!"))
        self.save(chapter("a", "Anfang", "Eins?"), chapter("b", "Brand", "Zwei?"))
        self.assertEqual(list(self.hand_files().values()), [b"geaendert"])
        self.assertIn(b"Eins?", self.files()["01 - Anfang.md"])

    def test_a_failing_adoption_never_keeps_the_save_from_happening(self):
        """F-438-1: the adoption runs before the commit, and nothing of it may stop it."""
        with patch.object(
            self.services.documents._local_backups,
            "adopt_mirrors",
            side_effect=PermissionError("held by another program"),
        ):
            result = self.save(chapter("a", "Anfang", "Eins!"), chapter("b", "Brand", "Zwei!"))
        self.assertEqual(result.revision, 2)
        self.assertEqual(result.warnings, ("backup.mirror_failed",))
        stored = self.services.documents.load("manuscript", self.location.database)
        state: dict[str, Any] = stored.state
        self.assertEqual(state["chapters"][0]["body"], "Eins!")
        self.assertEqual(self.files()["02 - Brand.md"], b"geaendert")  # nothing proven, untouched

    def test_opening_after_a_migration_without_a_ledger_touches_nothing_that_differs(self):
        (self.folder / "01 - Anfang.md").unlink()
        self.assertTrue(self.services.backups._worlds.refresh_mirrors(self.world))
        self.assertEqual(self.files()["02 - Brand.md"], b"geaendert")
        self.assertIn(b"Eins.", self.files()["01 - Anfang.md"])
        self.assertEqual(self.hand_files(), {})


class CrashTests(MirrorCase):
    def setUp(self) -> None:
        super().setUp()
        self.save(chapter("a", "Anfang", "Eins."))

    def test_a_crash_after_the_ledger_and_before_the_files_makes_no_copy(self):
        with patch.object(mirror, "_publish", side_effect=SystemExit):
            with self.assertRaises(SystemExit):
                self.save(chapter("a", "Anfang", "Eins!"))
        self.revision += 1  # the document committed; only the mirrors were cut short
        self.save(chapter("a", "Anfang", "Eins?"))
        self.assertEqual(self.hand_files(), {})

    def test_a_crash_after_the_files_and_before_the_ledger_makes_no_copy(self):
        real = mirror._write_ledger
        calls: list[int] = []

        def first_only(directory, entries):
            calls.append(1)
            if len(calls) > 1:
                raise SystemExit
            real(directory, entries)

        with patch.object(mirror, "_write_ledger", side_effect=first_only):
            with self.assertRaises(SystemExit):
                self.save(chapter("a", "Anfang", "Eins!"))
        self.revision += 1  # the document committed; only the mirrors were cut short
        self.assertIn(b"Eins!", self.files()["01 - Anfang.md"])
        self.save(chapter("a", "Anfang", "Eins?"))
        self.assertEqual(self.hand_files(), {})

    def test_a_change_between_the_check_and_the_replace_is_set_aside(self):
        target = self.folder / "01 - Anfang.md"
        real = mirror._stage

        def stage_and_meanwhile_edit(path, text):
            staged = real(path, text)
            target.write_bytes(b"gerade getippt")
            return staged

        with patch.object(mirror, "_stage", side_effect=stage_and_meanwhile_edit):
            self.save(chapter("a", "Anfang", "Eins!"))
        self.assertEqual(list(self.hand_files().values()), [b"gerade getippt"])
        self.assertIn(b"Eins!", target.read_bytes())


class HandNameTests(unittest.TestCase):
    def test_the_name_is_never_a_mirror_and_always_fits_the_manifest(self):
        for title in ("01 - Titel.md", "01 - " + "😀" * 70 + ".md", "01 - " + "ä" * 70 + ".md"):
            for attempt in (1, 2):
                name = mirror.hand_name("2026-12-01 120304", title, attempt)
                self.assertIsNone(mirror.MIRROR_RE.match(name), name)
                self.assertEqual(
                    _validate_logical_path(f"manuscripts/{name}"), f"manuscripts/{name}"
                )
        with self.assertRaises(BackupContractError):
            _validate_logical_path("manuscripts/" + "x" * 300 + ".md")

    def test_two_in_the_same_second_get_two_names(self):
        with tempfile.TemporaryDirectory() as raw:
            folder = Path(raw)
            names = []
            for text in (b"eins", b"zwei"):
                (folder / "01 - A.md").write_bytes(text)
                names.append(mirror.set_aside(folder / "01 - A.md", now=lambda: _fixed()).name)
            self.assertEqual(len(set(names)), 2)
            self.assertEqual(
                sorted(path.read_bytes() for path in folder.iterdir()), [b"eins", b"zwei"]
            )


def _fixed():
    from datetime import datetime

    return datetime(2026, 12, 1, 12, 3, 4)


def _names_differ_by_case() -> bool:
    with tempfile.TemporaryDirectory() as raw:
        Path(raw, "a").touch()
        return not Path(raw, "A").exists()


@unittest.skipUnless(_names_differ_by_case(), "needs a file system that tells case apart")
class CaseSensitiveTests(MirrorCase):
    """F-438-2: on Linux `01 - brand.md` and `01 - Brand.md` are two files."""

    def test_two_names_that_differ_only_in_case_both_keep_their_text(self):
        self.save(chapter("a", "brand", "Feuer."))
        (self.folder / "01 - Brand.md").write_bytes(b"meins")
        self.save(chapter("a", "Brand", "Feuer!"))
        self.assertEqual(list(self.hand_files().values()), [b"meins"])
        self.assertIn(b"Feuer!", self.files()["01 - Brand.md"])

    def test_setting_aside_never_overwrites(self):
        (self.folder / "a.md").write_bytes(b"eins")
        target = self.folder / mirror.hand_name("2026-12-01 120304", "a.md")
        target.write_bytes(b"schon da")
        moved = mirror.set_aside(self.folder / "a.md", now=_fixed)
        self.assertEqual(target.read_bytes(), b"schon da")
        self.assertEqual(moved.read_bytes(), b"eins")


class RestoreTests(MirrorCase):
    def setUp(self) -> None:
        super().setUp()
        self.save(chapter("a", "Anfang", "Eins."))
        self.context = self.services.backups.context(self.world, "", self.location)

    def edit_by_hand(self) -> None:
        (self.folder / "01 - Anfang.md").write_bytes(b"meins")

    def test_restoring_a_version_keeps_the_hand_version(self):
        self.services.backups.commit(self.context, "Stand", push=False)
        entry = self.services.backups._history.entries(self.context)[-1]
        self.save(chapter("a", "Anfang", "Eins!"))
        self.edit_by_hand()
        self.services.backups.restore_version(
            self.context, self.location, self.world, "author", entry["id"]
        )
        self.assertIn(b"meins", b"".join(self.files().values()))

    def test_restoring_a_local_backup_keeps_the_hand_version(self):
        local_restore.backup_if_due(
            force=True, db_path=self.location.database, backups_dir=self.location.backups
        )
        name = self.services.backups.list_local(self.location.backups)[0]["name"]
        self.save(chapter("a", "Anfang", "Eins!"))
        self.edit_by_hand()
        self.services.backups.restore_local(name, self.location)
        self.assertEqual(list(self.hand_files().values()), [b"meins"])
        self.assertIn(b"Eins.", self.files()["01 - Anfang.md"])

    def test_the_first_run_before_a_restore_adopts_from_the_state_before_it(self):
        local_restore.backup_if_due(
            force=True, db_path=self.location.database, backups_dir=self.location.backups
        )
        name = self.services.backups.list_local(self.location.backups)[0]["name"]
        self.save(chapter("a", "Anfang", "Eins!"))
        mirror.ledger_path(self.folder).unlink()
        self.services.backups.restore_local(name, self.location)
        self.assertEqual(self.hand_files(), {})
        self.assertIn(b"Eins.", self.files()["01 - Anfang.md"])

    def test_every_writer_numbers_in_tree_order(self):
        """F-438-4: a restore names the files as a save does."""
        structure = {
            "folders": [],
            "items": [
                {"id": "chapter:b", "kind": "chapter", "chapterId": "b", "position": 0},
                {"id": "chapter:a", "kind": "chapter", "chapterId": "a", "position": 1},
            ],
        }
        self.save(
            chapter("a", "Anfang", "Eins."), chapter("b", "Brand", "Zwei."), structure=structure
        )
        saved = sorted(self.files())
        local_restore.backup_if_due(
            force=True, db_path=self.location.database, backups_dir=self.location.backups
        )
        name = self.services.backups.list_local(self.location.backups)[0]["name"]
        self.services.backups.restore_local(name, self.location)
        self.assertEqual(sorted(self.files()), saved)
        self.assertEqual(saved, ["01 - Brand.md", "02 - Anfang.md"])


class PurgeTests(MirrorCase):
    def test_purging_the_world_removes_its_ledger(self):
        self.save(chapter("a", "Anfang", "Eins."))
        ledger = mirror.ledger_path(self.folder)
        self.assertTrue(ledger.exists())
        self.services.worlds.delete(self.world, "author")
        self.services.worlds.purge(self.world, "author")
        self.assertFalse(ledger.exists())


class WithoutHardLinksTests(unittest.TestCase):
    """exFAT and some network drives: publishing under a new name is a rename there (T-522)."""

    def test_a_file_set_aside_is_renamed_and_never_deleted(self) -> None:
        from quiltor.infrastructure.persistence import world_request

        for refuses in (True, False):
            with (
                self.subTest(rename_refuses_existing=refuses),
                tempfile.TemporaryDirectory() as raw,
            ):
                path = Path(raw) / "01-Kapitel.md"
                path.write_text("Von der Autorin.", encoding="utf-8")
                with (
                    patch.object(os, "link", side_effect=OSError(1, "no hard links")),
                    patch.object(world_request, "RENAME_REFUSES_EXISTING_TARGET", refuses),
                ):
                    kept = mirror.set_aside(path)
                self.assertTrue(kept.name.startswith(HAND))
                self.assertEqual(
                    {entry.name: entry.read_text("utf-8") for entry in Path(raw).iterdir()},
                    {kept.name: "Von der Autorin."},
                )

    def test_a_name_goes_only_where_both_are_known_to_be_one_file(self) -> None:
        """With hard links: held is one name, and what cannot be told keeps both."""
        refused = PermissionError(13, "held by another program")
        for method, left in (("unlink", ["a.md"]), ("samefile", ["Von Hand", "a.md"])):
            with self.subTest(method), tempfile.TemporaryDirectory() as raw:
                path = Path(raw) / "a.md"
                path.write_text("Von der Autorin.", encoding="utf-8")
                real = getattr(Path, method)

                def held(
                    self: Path, *args: object, _path: Path = path, _real=real, **options: object
                ) -> object:
                    if self == _path:
                        raise refused
                    return _real(self, *args, **options)

                with patch.object(Path, method, held), self.assertRaises(PermissionError):
                    mirror.set_aside(path)
                entries = sorted(Path(raw).iterdir(), key=lambda entry: entry.name)
                self.assertEqual([entry.name[: len(HAND) - 1] for entry in entries], left)
                for entry in entries:
                    self.assertEqual(entry.read_text("utf-8"), "Von der Autorin.")

    def test_a_file_that_appears_under_the_old_name_meanwhile_stays(self) -> None:
        """An editor saves again right after the rename: that text is nobody's double."""
        from quiltor.infrastructure.persistence import world_request

        real = world_request.publish_exclusively
        with tempfile.TemporaryDirectory() as raw:
            path = Path(raw) / "a.md"
            path.write_text("Alt.", encoding="utf-8")

            def publish(staged: Path, final: Path) -> bool:
                done = real(staged, final)
                path.write_text("Neu.", encoding="utf-8")
                return done

            with (
                patch.object(os, "link", side_effect=OSError(1, "no hard links")),
                patch.object(world_request, "publish_exclusively", publish),
            ):
                kept = mirror.set_aside(path)
            self.assertEqual((kept.read_text("utf-8"), path.read_text("utf-8")), ("Alt.", "Neu."))


class VersionableNames(MirrorCase):
    def test_every_mirror_of_a_title_is_a_name_a_version_accepts(self) -> None:
        titles = [
            "Mu\u0308de",  # decomposed, as macOS hands it over
            "und\u2215oder \uff0f \u2044",
            "100%2e %%2f2f %5C",
            "\U0001f30a" * 70,
        ]
        self.save(*[chapter(f"c{i}", title, "Text") for i, title in enumerate(titles)])

        names = sorted(self.files())
        self.assertEqual(len(titles), len(names))
        for name in names:
            _validate_logical_path(f"manuscripts/{name}")
        self.assertEqual("01 - M\u00fcde.md", names[0])
        self.assertEqual("02 - undoder.md", names[1])

    def test_forbidden_and_control_characters_leave_the_name(self) -> None:
        titles = ['a<b>c:d"e/f\\g|h?i*j', "x\ty\nz", "u:\u0308"]
        self.save(*[chapter(f"c{i}", title, "Text") for i, title in enumerate(titles)])

        self.assertEqual(
            ["01 - abcdefghij.md", "02 - xyz.md", "03 - \u00fc.md"], sorted(self.files())
        )

    def test_what_a_removal_brings_together_is_composed(self) -> None:
        self.assertEqual("\u00fc", portable_name("u:\u0308"))
        _validate_logical_path(
            f"manuscripts/{mirror.hand_name('2026-12-01 120304', '01 - u:\u0308.md')}"
        )

    def test_a_long_run_of_percent_signs_is_cleaned_in_one_pass(self) -> None:
        # One pass per "%" took minutes for these, under the application's one lock.
        for title in ("%" * 60_000 + "2e", "%" * 60_000):
            started = time.perf_counter()
            name = portable_name(title)
            self.assertLess(time.perf_counter() - started, 5)
            self.assertEqual("2e" if title.endswith("2e") else title, name)

    def test_a_file_set_aside_keeps_a_name_a_version_accepts(self) -> None:
        name = mirror.hand_name("2026-12-01 120304", "01 - a\u2215b%2e.md")
        _validate_logical_path(f"manuscripts/{name}")

    def test_a_decomposed_mirror_of_an_earlier_release_is_renamed(self) -> None:
        with patch.object(mirror, "safe_name", lambda title: title):
            self.save(chapter("c1", "Mu\u0308de", "Text"))
        self.assertEqual(["01 - Mu\u0308de.md"], sorted(self.files()))

        self.save(chapter("c1", "Mu\u0308de", "Mehr Text"))

        self.assertEqual(["01 - M\u00fcde.md"], sorted(self.files()))


class UpdateFromEarlierNames(MirrorCase):
    """A world last saved under the names of an earlier release, which no version accepts."""

    TITLES = ("a\u2215b", "Mu\u0308de", "100%2e")

    def saved_by_an_earlier_release(self, *, ledger: bool) -> None:
        with patch.object(mirror, "safe_name", mirror.earlier_name):
            self.save(*[chapter(f"c{i}", t, "Text") for i, t in enumerate(self.TITLES)])
        if not ledger:  # up to v3.26.2
            mirror.ledger_path(self.folder).unlink()

    def save_after_the_update(self) -> None:
        self.save(*[chapter(f"c{i}", t, "Mehr") for i, t in enumerate(self.TITLES)])
        for name in self.files():
            _validate_logical_path(f"manuscripts/{name}")

    def test_the_old_mirrors_are_renamed(self) -> None:
        for ledger in (False, True):
            with self.subTest(ledger=ledger):
                self.saved_by_an_earlier_release(ledger=ledger)
                self.save_after_the_update()
                self.assertEqual(
                    ["01 - ab.md", "02 - M\u00fcde.md", "03 - 1002e.md"], sorted(self.files())
                )

    def test_an_earlier_name_too_long_for_the_file_system_is_no_error(self) -> None:
        # 70 characters of 4 bytes: the name up to v3.26.3 is longer than a file name may be.
        title = "\U0001d538" * 70
        self.save(chapter("a", title, "Text"))
        mirror.ledger_path(self.folder).unlink()

        result = self.save(chapter("a", title, "Mehr"))

        self.assertEqual((), result.warnings)

    def test_a_changed_old_mirror_is_set_aside_not_deleted(self) -> None:
        for ledger in (False, True):
            with self.subTest(ledger=ledger):
                self.saved_by_an_earlier_release(ledger=ledger)
                edited = f"Meine Fassung {ledger}.".encode()
                (self.folder / "01 - a\u2215b.md").write_bytes(edited)
                self.save_after_the_update()
                self.assertIn(edited, self.hand_files().values())


if __name__ == "__main__":
    unittest.main()


class SetAsideNames(MirrorCase):
    """A "Von Hand" file under a name a version refuses keeps its one stamp."""

    STAMP = f"{HAND}2026-01-01 000000 - "

    def test_it_gets_the_accepted_name_without_a_second_stamp(self) -> None:
        self.save(chapter("a", "Anfang", "Eins."))
        for case, (refused, accepted) in enumerate(
            (("Mu\u0308de.md", "M\u00fcde.md"), ("a\u2215b.md", "ab.md"))
        ):
            with self.subTest(refused=refused):
                (self.folder / (self.STAMP + refused)).write_bytes(b"meins")
                self.save(chapter("a", "Anfang", f"Zwei {case}."))
                self.save(chapter("a", "Anfang", f"Drei {case}."))
                self.assertIn(self.STAMP + accepted, self.hand_files())
                self.assertEqual(case + 1, len(self.hand_files()), sorted(self.hand_files()))

    def test_an_accepted_name_that_is_taken_is_not_replaced(self) -> None:
        self.save(chapter("a", "Anfang", "Eins."))
        (self.folder / (self.STAMP + "ab.md")).write_bytes(b"das erste")
        (self.folder / (self.STAMP + "a\u2215b.md")).write_bytes(b"das zweite")
        self.save(chapter("a", "Anfang", "Zwei."))
        self.assertEqual(
            {self.STAMP + "ab.md": b"das erste", self.STAMP + "ab (2).md": b"das zweite"},
            self.hand_files(),
        )


class VersionAfterTheUpdate(MirrorCase):
    """A refused figure name from an earlier release, while the author only writes (T-296)."""

    def saved_by_an_earlier_release(self, *, ledger: bool) -> Path:
        documents = self.services.documents
        stored = documents.load("figures", self.location.database)
        state = dict(stored.state)
        state["nodes"] = [{"id": "n1", "name": "a\u2215b", "x": 0, "y": 0}]
        profiles = self.location.story_world_mirrors
        with patch.object(mirror, "safe_name", mirror.earlier_name):
            documents.save_with_status("figures", state, stored.revision, self.location)
        if not ledger:  # up to v3.26.2
            mirror.ledger_path(profiles).unlink()
        self.assertEqual(["01 - a\u2215b.md"], [path.name for path in profiles.glob("*.md")])
        return profiles

    def test_a_renaming_that_fails_keeps_no_version_from_being_made(self) -> None:
        self.save(chapter("a", "Anfang", "Eins."))
        target = "quiltor.infrastructure.backup.snapshots.bring_over_refused"
        with (
            patch(target, side_effect=OSError("held")),
            self.assertLogs("quiltor", "WARNING") as said,
        ):
            self.assertTrue(self.keep_version()["created"])
        failed = [
            vars(record)["structured_fields"]
            for record in said.records
            if record.getMessage() == "backup.mirror_rename_failed"
        ]
        self.assertEqual(["OSError"], [fields["error_type"] for fields in failed])

    def keep_version(self) -> BackupResult:
        backups = self.services.backups
        context = backups.context(self.world, "", self.location)
        return backups.commit(context, "Stand", False)

    def test_the_version_is_kept_and_the_mirror_renamed(self) -> None:
        from quiltor.infrastructure.backup.snapshots import SnapshotStore

        for ledger in (False, True):
            with self.subTest(ledger=ledger):
                profiles = self.saved_by_an_earlier_release(ledger=ledger)
                self.save(chapter("a", "Anfang", f"Eins {ledger}."))
                with patch.object(SnapshotStore, "_log_left_out", autospec=True) as said:
                    self.assertTrue(self.keep_version()["created"])
                # Renamed and kept, so the version leaves nothing out.
                self.assertEqual([[]], [call.args[2] for call in said.call_args_list])
                self.assertEqual(["01 - ab.md"], [path.name for path in profiles.glob("*.md")])

    def test_a_changed_mirror_is_set_aside_and_kept(self) -> None:
        profiles = self.saved_by_an_earlier_release(ledger=False)
        (profiles / "01 - a\u2215b.md").write_bytes(b"Meine Fassung.")
        self.save(chapter("a", "Anfang", "Eins."))
        self.assertTrue(self.keep_version()["created"])
        hand = [path for path in profiles.glob("*.md") if path.name.startswith(HAND)]
        self.assertEqual([b"Meine Fassung."], [path.read_bytes() for path in hand])


class OwnFileUnderARefusedName(MirrorCase):
    """A file made in Finder never keeps the world from being kept (N3-F3)."""

    DECOMPOSED = "Ideen fu\u0308r spa\u0308ter.md"
    COMPOSED = "Ideen f\u00fcr sp\u00e4ter.md"

    def setUp(self) -> None:
        super().setUp()
        self.save(chapter("a", "Anfang", "Eins."))
        self.context = self.services.backups.context(self.world, "", self.location)

    def keep_version(self) -> SnapshotManifest:
        self.assertTrue(self.services.backups.commit(self.context, "Stand", False)["created"])
        return self.services.backups._history.entries(self.context)[-1]

    def test_it_is_kept_under_its_composed_name_and_stays_as_it_is(self) -> None:
        (self.folder / self.DECOMPOSED).write_bytes(b"meins")

        entry = self.keep_version()

        self.assertIn(f"manuscripts/{self.COMPOSED}", entry["files"])
        self.assertEqual(b"meins", (self.folder / self.DECOMPOSED).read_bytes())
        self.save(chapter("a", "Anfang", "Zwei."))
        self.services.backups.restore_version(
            self.context, self.location, self.world, "author", entry["id"]
        )
        self.assertEqual(b"meins", self.files()[self.DECOMPOSED])
        self.assertIn(b"Eins.", self.files()["01 - Anfang.md"])

    def test_one_that_no_composition_helps_is_left_out(self) -> None:
        (self.folder / "a\u2215b.md").write_bytes(b"meins")

        entry = self.keep_version()

        self.assertEqual(
            ["manuscripts/01 - Anfang.md"],
            [path for path in entry["files"] if path.startswith("manuscripts/")],
        )
        self.assertEqual(b"meins", self.files()["a\u2215b.md"])

    def logged_commit(self, message: str = "Stand") -> tuple[BackupResult, list[dict]]:
        """Keep a version through the real logger and its schema."""
        import io

        from quiltor.infrastructure.backup.snapshots import SnapshotStore
        from quiltor.infrastructure.observability.stdlib import StdlibStructuredLogger

        stream = io.StringIO()
        logger = StdlibStructuredLogger("quiltor.test.left_out", stream)
        answer = SnapshotStore(self.data / "history", structured_logger=logger).commit(
            self.context, message, push=False
        )
        return answer, [json.loads(line) for line in stream.getvalue().splitlines()]

    def left_out_lines(self, lines: list[dict]) -> list[tuple]:
        return [
            (line["folder"], line["reason"], line["count"])
            for line in lines
            if line["event"] == "backup.file_left_out"
        ]

    def test_the_log_names_the_reason_and_not_the_file(self) -> None:
        (self.folder / "a\u2215b.md").write_bytes(b"meins")

        answer, lines = self.logged_commit()

        self.assertTrue(answer["created"])
        self.assertEqual([("manuscripts", "name_refused", 1)], self.left_out_lines(lines))
        self.assertNotIn("a\u2215b", json.dumps(lines, ensure_ascii=False))

    def test_no_line_where_no_version_is_made(self) -> None:
        (self.folder / "a\u2215b.md").write_bytes(b"meins")
        self.logged_commit()

        answer, lines = self.logged_commit()

        self.assertFalse(answer["created"])
        self.assertEqual([], self.left_out_lines(lines))

    def test_a_large_file_and_a_folder_keep_no_version_from_being_made(self) -> None:
        from quiltor.application.backup_manifest import MAX_TEXT_FILE_BYTES

        (self.folder / "gross.md").write_bytes(b"x" * (MAX_TEXT_FILE_BYTES + 1))
        (self.folder / "x.md").mkdir()

        answer, lines = self.logged_commit()

        self.assertTrue(answer["created"])
        self.assertEqual(
            [("manuscripts", "not_a_file", 1), ("manuscripts", "too_large", 1)],
            self.left_out_lines(lines),
        )

    def unreadable(self, path: Path) -> None:
        if os.name == "nt":
            self.skipTest("Windows has no read permission to take away with chmod")
        if os.geteuid() == 0:
            self.skipTest("root reads a file without read permission")
        path.chmod(0)
        self.addCleanup(path.chmod, 0o600)

    def test_a_file_of_ones_own_that_cannot_be_read_is_left_out(self) -> None:
        (self.folder / "zu.md").write_bytes(b"meins")
        self.unreadable(self.folder / "zu.md")

        answer, lines = self.logged_commit()

        self.assertTrue(answer["created"])
        self.assertEqual([("manuscripts", "unreadable", 1)], self.left_out_lines(lines))

    def test_a_mirror_of_quiltors_that_cannot_be_read_is_an_error(self) -> None:
        self.unreadable(self.folder / "01 - Anfang.md")

        with self.assertRaises(PermissionError):
            self.logged_commit()

    def test_without_a_ledger_a_mirror_is_known_by_its_name(self) -> None:
        mirror.ledger_path(self.folder).unlink()
        real = Path.read_bytes

        def read_bytes(path: Path) -> bytes:
            if path.name == "01 - Anfang.md":
                raise PermissionError(13, "held")
            return real(path)

        with patch.object(Path, "read_bytes", read_bytes), self.assertRaises(PermissionError):
            self.logged_commit()

    def test_a_file_that_cannot_be_looked_at_is_judged_the_same_way(self) -> None:
        real = Path.is_file

        def is_file(path: Path) -> bool:
            if path.name in refused:
                raise PermissionError(13, "held")
            return real(path)

        (self.folder / "zu.md").write_bytes(b"meins")
        with patch.object(Path, "is_file", is_file):
            refused = {"zu.md"}
            answer, lines = self.logged_commit()
            refused = {"01 - Anfang.md"}
            with self.assertRaises(PermissionError):
                self.logged_commit("Noch einer")

        self.assertTrue(answer["created"])
        self.assertEqual([("manuscripts", "unreadable", 1)], self.left_out_lines(lines))

    def test_an_unreadable_file_is_left_out_on_any_system(self) -> None:
        real = Path.read_bytes

        def read_bytes(path: Path) -> bytes:
            if path.name in refused:
                raise PermissionError(13, "held")
            return real(path)

        (self.folder / "zu.md").write_bytes(b"meins")
        with patch.object(Path, "read_bytes", read_bytes):
            refused = {"zu.md"}
            answer, lines = self.logged_commit()
            refused = {"01 - Anfang.md"}
            with self.assertRaises(PermissionError):
                self.logged_commit("Noch einer")

        self.assertTrue(answer["created"])
        self.assertEqual([("manuscripts", "unreadable", 1)], self.left_out_lines(lines))

    def test_two_that_differ_in_the_composition_are_both_kept(self) -> None:
        (self.folder / self.COMPOSED).write_bytes(b"zusammengesetzt")
        (self.folder / self.DECOMPOSED).write_bytes(b"zerlegt")
        if (self.folder / self.COMPOSED).read_bytes() != b"zusammengesetzt":
            self.skipTest("this file system takes both forms for one name")

        files = described_files(self.keep_version())

        sizes = {path: record["size"] for path, record in files.items()}
        self.assertEqual(len(b"zusammengesetzt"), sizes[f"manuscripts/{self.COMPOSED}"])
        self.assertEqual(len(b"zerlegt"), sizes["manuscripts/Ideen f\u00fcr sp\u00e4ter (2).md"])


class RemoteCase(MirrorCase):
    """A world with one version on a backup server (the fake of the cloud-sync tests)."""

    def setUp(self) -> None:
        super().setUp()
        from dataclasses import replace

        from quiltor.application.backups import BackupAuthorization, BackupUseCases
        from quiltor.infrastructure.backup.snapshots import SnapshotStore
        from tests.python.test_cloud_sync_application import _Remote

        self.remote = _Remote()
        self.authorization = BackupAuthorization(self.remote.default_endpoint(), "token")
        self.history = SnapshotStore(self.data / "history", self.remote)
        # Built anew with the fakes rather than patched: the use cases hand the history and the
        # gateway on to parts of their own (RemoteVersions, T-525), and a patched field left those
        # on the real gateway, which asked the fake's endpoint over HTTP (T-546).
        built = self.services.backups
        backups = BackupUseCases(
            built._worlds,
            built._documents,
            built._local,
            self.history,
            self.remote,
            built._login,
            built._observer,
        )
        self.services = replace(self.services, backups=backups)
        self.context = backups.context(self.world, self.remote.default_endpoint(), self.location)
        self.save(chapter("a", "Anfang", "Eins."))

    def reload_revision(self) -> None:
        self.revision = self.services.documents.load("manuscript", self.location.database).revision

    def first_run_after_the_update(self) -> None:
        """Changed since the version, and no ledger yet: the state the adoption is for."""
        self.save(chapter("a", "Anfang", "Eins!"))
        mirror.ledger_path(self.folder).unlink()

    def assert_own_mirror_was_no_hand_version(self) -> None:
        self.reload_revision()
        self.save(chapter("a", "Anfang", "Eins?"))
        self.assertEqual(self.hand_files(), {})


class LabelOfARestoredServerVersion(RemoteCase):
    """A version restored from the endpoint reads as it did where it was made (T-163)."""

    def test_the_kind_the_endpoint_holds_is_recorded_here(self) -> None:
        self.history.commit(self.context, "Cloud sync", push=False)
        entry = self.history.entries(self.context)[-1]
        self.remote.push(
            self.context, entry, lambda d: self.history._read_blob(self.context, d), None
        )
        self.remote.labels[entry["id"]] = "manual"
        for name in ("index.jsonl", "labels.jsonl"):
            (self.context.root / name).unlink()

        restored: list = []
        self.services.backups.restore_remote(
            self.context.root.name,
            "author",
            entry["id"],
            self.remote.default_endpoint(),
            self.authorization,
            restored=restored,
        )
        for context, taken in restored:
            self.services.backups.adopt_remote_label(
                context, taken, self.authorization, contextlib.nullcontext()
            )

        # The restore also kept the state before it, with a label of its own.
        self.assertEqual("manual", self.history._labels(self.context).get(entry["id"]))


class FirstRunBeforeARestoreTests(RemoteCase):
    """F-438-6: every restore adopts from the state before it, not only the local backup."""

    def test_restoring_a_version(self):
        self.history.commit(self.context, "Stand", push=False)
        entry = self.history.entries(self.context)[-1]
        self.first_run_after_the_update()
        self.services.backups.restore_version(
            self.context, self.location, self.world, "author", entry["id"]
        )
        self.assert_own_mirror_was_no_hand_version()

    def test_restoring_from_the_backup_server(self):
        self.history.commit(self.context, "Stand", push=True, authorization=self.authorization)
        self.first_run_after_the_update()
        self.services.backups.restore_remote(
            self.world, "author", "", self.remote.default_endpoint(), self.authorization
        )
        self.assert_own_mirror_was_no_hand_version()


class CloudPullTests(RemoteCase):
    def setUp(self) -> None:
        super().setUp()
        from quiltor.application.synchronization import SynchronizationUseCases
        from quiltor.infrastructure.backup.sync_state import JsonSyncStateStore
        from quiltor.infrastructure.persistence.adapters.documents import (
            SQLiteDocumentRepository,
        )

        self.sync = SynchronizationUseCases(
            self.services.backups._worlds,
            SQLiteDocumentRepository(),
            self.history,
            self.remote,
            JsonSyncStateStore(self.data / "sync"),
        )
        pushed = self.sync.synchronize(self.context, "author", self.authorization, "sync")
        self.assertEqual(pushed["state"], "synced")

    def pull(self) -> None:
        status = self.sync.status(self.context, "author", self.authorization)
        self.sync.synchronize(
            self.context,
            "author",
            self.authorization,
            "use-remote",
            expected_generation=cast(SyncHead, status["remote"])["generation"],
            expected_local_fingerprint=status["localFingerprint"],
        )

    def test_the_first_run_before_a_pull_adopts_from_the_state_before_it(self):
        self.first_run_after_the_update()
        self.pull()
        self.assertIn(b"Eins.", self.files()["01 - Anfang.md"])
        self.assert_own_mirror_was_no_hand_version()

    def test_a_pull_keeps_the_hand_version(self):
        self.save(chapter("a", "Anfang", "Eins!"))
        (self.folder / "01 - Anfang.md").write_bytes(b"meins")
        self.pull()
        self.assertEqual(list(self.hand_files().values()), [b"meins"])
        self.assertIn(b"Eins.", self.files()["01 - Anfang.md"])


class FailedAdoptionTests(MirrorCase):
    """F-438-5: what a failed or partial first run leaves for the next save."""

    def setUp(self) -> None:
        super().setUp()
        self.save(chapter("a", "Anfang", "Eins."), chapter("b", "Brand", "Zwei."))
        mirror.ledger_path(self.folder).unlink()

    def test_a_failed_adoption_writes_no_ledger(self):
        with patch.object(
            self.services.documents._local_backups,
            "adopt_mirrors",
            side_effect=PermissionError("held by another program"),
        ):
            result = self.save(chapter("a", "Anfang", "Eins."), chapter("b", "Brand", "Zwei!"))
            figures = self.services.documents.load("figures", self.location.database)
            state = dict(figures.state)
            state["nodes"] = [{"id": "n1", "name": "Ann", "x": 0, "y": 0}]
            profiles = self.services.documents.save_with_status(
                "figures", state, figures.revision, self.location
            )
        self.assertEqual(result.warnings, ("backup.mirror_failed",))
        self.assertFalse(mirror.mirrors_adopted(self.folder))
        # The same for the profiles: one caller each, both have to pass the outcome on (F-438-7).
        self.assertEqual(profiles.warnings, ("backup.mirror_failed",))
        self.assertTrue((self.location.story_world_mirrors / "01 - Ann.md").exists())
        self.assertFalse(mirror.mirrors_adopted(self.location.story_world_mirrors))

    def test_one_unreadable_file_does_not_stop_the_adoption_of_the_others(self):
        real = Path.read_bytes

        def held(path: Path) -> bytes:
            if path.name == "01 - Anfang.md":
                raise PermissionError("held by another program")
            return real(path)

        with patch.object(Path, "read_bytes", held):
            with self.assertRaises(mirror.MirrorIncomplete):
                mirror.adopt(
                    self.folder,
                    mirror.manuscript_files(
                        [chapter("a", "Anfang", "Eins."), chapter("b", "Brand", "Zwei.")]
                    ),
                )
        self.assertEqual(sorted(self.ledger()["manuscripts"]), ["02 - Brand.md"])
        self.save(chapter("a", "Anfang", "Eins."), chapter("b", "Brand", "Zwei!"))
        self.assertEqual(self.hand_files(), {})

    def test_a_save_reports_an_unreadable_file_of_the_adoption(self):
        real = Path.read_bytes
        calls = {"n": 0}

        def held_once(path: Path) -> bytes:
            if path.name == "02 - Brand.md" and calls["n"] == 0:
                calls["n"] += 1
                raise PermissionError("held by another program")
            return real(path)

        with patch.object(Path, "read_bytes", held_once):
            result = self.save(chapter("a", "Anfang", "Eins!"), chapter("b", "Brand", "Zwei."))
        self.assertEqual(result.warnings, ("backup.mirror_failed",))
        self.assertEqual(self.hand_files(), {})
        self.assertIn(b"Eins!", self.files()["01 - Anfang.md"])
