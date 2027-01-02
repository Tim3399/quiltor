"""The world of one request is found again, and publishing never overwrites (T-431, Baustein).

`publish_exclusively` gives a staged file its final name unless that name exists. The tests
use real files. A file system without hard links (exFAT, FAT32, some network shares) cannot be
had on every machine: it is imitated by making `os.link` fail with an `OSError`, and what
that proves is the code's behaviour on that error, not a real exFAT drive. The Windows branch
leans on `os.rename` refusing an existing target, which a test checks on the real call.
"""

from __future__ import annotations

import errno
import os
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

import _isolation  # noqa: F401
from database_files import names_without_leftovers

from quiltor.application.worlds.errors import ConflictingWorldRequest, WorldRequestClaimed
from quiltor.infrastructure.persistence import world_request
from quiltor.infrastructure.persistence.sqlite import config, world_catalog, world_purge
from quiltor.infrastructure.persistence.world_request import (
    SCOPE_CREATE,
    SCOPE_PROJECT,
    create_fingerprint,
    create_requested_world,
    find_requested_world,
    owner_matches,
    publish_exclusively,
    request_world_id,
)
from quiltor.infrastructure.platform.system import RENAME_REFUSES_EXISTING_TARGET

NO_LINKS = (
    OSError(errno.EPERM, "Operation not permitted"),
    OSError(errno.ENOTSUP, "Operation not supported"),
    OSError(1, "Incorrect function"),
)
KEY = "0123abcd-4567-89ab-cdef-0123456789ab"
OTHER_KEY = "89abcdef-4567-89ab-cdef-0123456789ab"


class FilesTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.folder = Path(self.temp.name)

    def staged(self, content: bytes = b"new world", name: str = "staged.tmp") -> Path:
        path = self.folder / name
        path.write_bytes(content)
        return path

    def final(self, content: bytes | None = None) -> Path:
        path = self.folder / ("a" * 32 + ".sqlite3")
        if content is not None:
            path.write_bytes(content)
        return path

    def claim(self) -> Path:
        return self.folder / f".{'a' * 32}.claim"


class PublishExclusivelyTests(FilesTestCase):
    def test_a_free_name_is_taken(self) -> None:
        staged, final = self.staged(), self.final()
        self.assertTrue(publish_exclusively(staged, final))
        self.assertEqual(final.read_bytes(), b"new world")

    def test_an_existing_name_is_left_exactly_as_it_was(self) -> None:
        staged, final = self.staged(), self.final(b"the author's world")
        self.assertFalse(publish_exclusively(staged, final))
        self.assertEqual(final.read_bytes(), b"the author's world")
        self.assertTrue(staged.exists())

    def test_without_hard_links_a_free_name_is_still_taken(self) -> None:
        for failure in NO_LINKS:
            with self.subTest(failure=str(failure)):
                folder = self.folder / f"free-{NO_LINKS.index(failure)}"
                folder.mkdir()
                staged = folder / "staged.tmp"
                staged.write_bytes(b"new world")
                final = folder / ("b" * 32 + ".sqlite3")
                with patch("os.link", side_effect=failure):
                    self.assertTrue(publish_exclusively(staged, final))
                self.assertEqual(final.read_bytes(), b"new world")
                self.assertEqual(list(folder.glob(".*.claim")), [])

    def test_without_hard_links_an_existing_name_is_left_exactly_as_it_was(self) -> None:
        for failure in NO_LINKS:
            with self.subTest(failure=str(failure)):
                folder = self.folder / f"taken-{NO_LINKS.index(failure)}"
                folder.mkdir()
                staged = folder / "staged.tmp"
                staged.write_bytes(b"new world")
                final = folder / ("b" * 32 + ".sqlite3")
                final.write_bytes(b"the author's world")
                with patch("os.link", side_effect=failure):
                    self.assertFalse(publish_exclusively(staged, final))
                self.assertEqual(final.read_bytes(), b"the author's world")
                self.assertEqual(list(folder.glob(".*.claim")), [])

    def test_a_failure_that_is_not_about_links_is_not_taken_for_one_that_is(self) -> None:
        # A full disk is not a file system without links; the fallback must not paper over it
        # by rejecting only the names it knows. Anything that is not FileExistsError falls
        # back, and what the fallback itself cannot do is raised, not swallowed.
        staged, final = self.staged(), self.final()
        with (
            patch("os.link", side_effect=OSError(errno.ENOSPC, "No space left")),
            patch("os.rename", side_effect=OSError(errno.ENOSPC, "No space left")),
            patch("os.replace", side_effect=OSError(errno.ENOSPC, "No space left")),
            self.assertRaises(OSError),
        ):
            publish_exclusively(staged, final)
        self.assertFalse(final.exists())

    def test_with_working_hard_links_no_fallback_is_entered(self) -> None:
        staged, final = self.staged(), self.final()
        with (
            patch.object(world_request, "_publish_by_rename") as by_rename,
            patch.object(world_request, "_publish_with_claim") as with_claim,
        ):
            self.assertTrue(publish_exclusively(staged, final))
        by_rename.assert_not_called()
        with_claim.assert_not_called()

    def test_the_fallback_of_this_system_is_the_one_entered_without_links(self) -> None:
        staged, final = self.staged(), self.final()
        name = "_publish_by_rename" if RENAME_REFUSES_EXISTING_TARGET else "_publish_with_claim"
        other = "_publish_with_claim" if RENAME_REFUSES_EXISTING_TARGET else "_publish_by_rename"
        with (
            patch("os.link", side_effect=NO_LINKS[0]),
            patch.object(world_request, name, return_value=True) as used,
            patch.object(world_request, other) as unused,
        ):
            self.assertTrue(publish_exclusively(staged, final))
        used.assert_called_once()
        unused.assert_not_called()

    def _race(self, folder: Path) -> tuple[dict[int, object], Path]:
        """Two threads publish a file each under one name at the same moment."""
        folder.mkdir()
        final = folder / ("c" * 32 + ".sqlite3")
        outcomes: dict[int, object] = {}
        barrier = threading.Barrier(2)

        def publish(index: int, path: Path) -> None:
            barrier.wait()
            try:
                outcomes[index] = publish_exclusively(path, final)
            except WorldRequestClaimed:
                outcomes[index] = "claimed"

        threads = []
        for index in range(2):
            path = folder / f"staged-{index}.tmp"
            path.write_bytes(f"world {index}".encode())
            threads.append(threading.Thread(target=publish, args=(index, path)))
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=20)
        return outcomes, final

    def _assert_one_winner(self, outcomes: dict[int, object], final: Path) -> None:
        winners = [index for index, outcome in outcomes.items() if outcome is True]
        self.assertEqual(len(winners), 1, outcomes)
        self.assertEqual(final.read_bytes(), f"world {winners[0]}".encode())

    def test_two_publishers_at_once_give_the_name_to_exactly_one(self) -> None:
        outcomes, final = self._race(self.folder / "with-links")
        self._assert_one_winner(outcomes, final)

    def test_two_publishers_at_once_give_the_name_to_exactly_one_without_links(self) -> None:
        with patch("os.link", side_effect=NO_LINKS[0]):
            outcomes, final = self._race(self.folder / "without-links")
        self._assert_one_winner(outcomes, final)


@unittest.skipUnless(
    RENAME_REFUSES_EXISTING_TARGET, "the fallback of a system that replaces is the claim"
)
class RenameFallbackTests(FilesTestCase):
    def test_rename_refuses_an_existing_target(self) -> None:
        # The whole exclusivity of the Windows fallback rests on this call.
        staged, final = self.staged(), self.final(b"the author's world")
        with self.assertRaises(FileExistsError):
            os.rename(staged, final)
        self.assertEqual(final.read_bytes(), b"the author's world")

    def test_a_free_name_is_taken_and_an_existing_one_is_not(self) -> None:
        staged, final = self.staged(), self.final()
        self.assertTrue(world_request._publish_by_rename(staged, final))
        self.assertEqual(final.read_bytes(), b"new world")
        again = self.staged(b"another", "again.tmp")
        self.assertFalse(world_request._publish_by_rename(again, final))
        self.assertEqual(final.read_bytes(), b"new world")


class ClaimFallbackTests(FilesTestCase):
    """The branch for POSIX file systems without hard links; it runs on every system here."""

    def test_a_free_name_is_taken_and_the_claim_is_gone(self) -> None:
        staged, final = self.staged(), self.final()
        self.assertTrue(world_request._publish_with_claim(staged, final))
        self.assertEqual(final.read_bytes(), b"new world")
        self.assertFalse(self.claim().exists())

    def test_an_existing_name_is_left_exactly_as_it_was_and_the_claim_is_gone(self) -> None:
        staged, final = self.staged(), self.final(b"the author's world")
        self.assertFalse(world_request._publish_with_claim(staged, final))
        self.assertEqual(final.read_bytes(), b"the author's world")
        self.assertFalse(self.claim().exists())

    def test_a_claim_of_someone_else_is_never_touched_however_old_it_is(self) -> None:
        staged, final = self.staged(), self.final()
        claim = self.claim()
        claim.write_bytes(b"the holder's")
        os.utime(claim, (0, 0))  # a claim from 1970: nobody takes it away
        with patch("time.sleep") as slept, self.assertRaises(WorldRequestClaimed):
            world_request._publish_with_claim(staged, final)
        with patch("time.sleep") as slept_again, self.assertRaises(WorldRequestClaimed):
            world_request._publish_with_claim(staged, final)
        slept.assert_not_called()  # nothing waits while the application lock is held
        slept_again.assert_not_called()
        self.assertFalse(final.exists())
        self.assertEqual(claim.read_bytes(), b"the holder's")
        self.assertEqual(claim.stat().st_mtime, 0)

    def test_a_publisher_that_did_not_get_the_claim_leaves_the_holders_claim(self) -> None:
        staged, final = self.staged(), self.final()
        self.claim().write_bytes(b"x")
        with self.assertRaises(WorldRequestClaimed):
            world_request._publish_with_claim(staged, final)
        self.assertTrue(self.claim().exists())

    def test_the_claim_is_removed_when_the_replace_fails(self) -> None:
        staged, final = self.staged(), self.final()
        with patch("os.replace", side_effect=OSError(errno.EIO, "I/O error")):
            with self.assertRaises(OSError):
                world_request._publish_with_claim(staged, final)
        self.assertFalse(self.claim().exists())
        self.assertFalse(final.exists())

    def test_a_claim_left_behind_blocks_only_its_own_name(self) -> None:
        staged, final = self.staged(), self.final()
        self.claim().write_bytes(b"x")
        other = self.folder / ("d" * 32 + ".sqlite3")
        self.assertTrue(world_request._publish_with_claim(self.staged(b"y", "y.tmp"), other))
        with self.assertRaises(WorldRequestClaimed):
            world_request._publish_with_claim(staged, final)


class RequestedWorldTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.paths = config.SQLitePaths.from_data_directory(Path(self.temp.name))

    def _create(self, title="Atlas", backup="", owner="alice", key=KEY):
        return create_requested_world(self.paths, title, backup, owner, key)

    def _files(self) -> list[str]:
        return [n for n in names_without_leftovers(self.paths.worlds) if not n.startswith(".")]

    def test_the_id_follows_from_account_kind_and_key(self) -> None:
        one = request_world_id("alice", SCOPE_CREATE, KEY)
        self.assertEqual(one, request_world_id("alice", SCOPE_CREATE, KEY))
        self.assertNotEqual(one, request_world_id("bob", SCOPE_CREATE, KEY))
        self.assertNotEqual(one, request_world_id("alice", SCOPE_PROJECT, KEY))
        self.assertNotEqual(one, request_world_id("alice", SCOPE_CREATE, KEY[:-1] + "c"))
        self.assertRegex(one, r"^[0-9a-f]{32}$")

    def test_no_owner_and_an_empty_owner_are_the_same_account(self) -> None:
        self.assertEqual(
            request_world_id(None, SCOPE_CREATE, KEY), request_world_id("", SCOPE_CREATE, KEY)
        )
        self.assertTrue(owner_matches(None, ""))
        self.assertTrue(owner_matches("", None))
        self.assertFalse(owner_matches(None, "alice"))
        # What a world made without an owner is stamped with reads as no owner (the catalog's rule).
        self.assertTrue(owner_matches(config.LOCAL_OWNER, None))
        self.assertFalse(owner_matches("alice", None))

    def test_the_same_request_twice_is_one_world(self) -> None:
        first = self._create()
        again = self._create()
        self.assertEqual(first["id"], again["id"])
        self.assertEqual((again["title"], again["backupUrl"]), ("Atlas", ""))
        self.assertEqual(len(self._files()), 1)

    def test_two_requests_with_the_same_title_are_two_worlds(self) -> None:
        other = "89abcdef-4567-89ab-cdef-0123456789ab"
        first, second = self._create(), self._create(key=other)
        self.assertNotEqual(first["id"], second["id"])
        self.assertEqual(len(self._files()), 2)

    def test_the_same_key_for_other_data_is_a_conflict_and_changes_nothing(self) -> None:
        self._create()
        with self.assertRaises(ConflictingWorldRequest):
            self._create(title="Other")
        with self.assertRaises(ConflictingWorldRequest):
            self._create(backup="https://backup.example.com")
        self.assertEqual(len(self._files()), 1)
        found = find_requested_world(
            self.paths, "alice", SCOPE_CREATE, KEY, create_fingerprint("Atlas", "")
        )
        self.assertEqual(found["title"] if found else None, "Atlas")

    def test_another_account_with_the_same_key_gets_a_world_of_its_own(self) -> None:
        mine, theirs = self._create(owner="alice"), self._create(owner="bob")
        self.assertNotEqual(mine["id"], theirs["id"])
        self.assertIsNone(
            find_requested_world(
                self.paths, "carol", SCOPE_CREATE, KEY, create_fingerprint("Atlas", "")
            )
        )

    def test_a_world_of_another_account_on_the_same_id_is_a_conflict(self) -> None:
        # The id carries the account, so this takes a collision; the owner is compared anyway.
        mine = self._create(owner="alice")
        with patch.object(world_request, "request_world_id", return_value=mine["id"]):
            with self.assertRaises(ConflictingWorldRequest):
                find_requested_world(
                    self.paths, "bob", SCOPE_CREATE, KEY, create_fingerprint("Atlas", "")
                )

    def test_a_world_renamed_since_is_still_the_one_of_the_request(self) -> None:
        first = self._create()
        path = world_catalog.world_db_path(first["id"], paths=self.paths)
        with world_catalog.open_existing(path) as database:
            database.execute("UPDATE meta SET value='Neuer Name' WHERE key='world_title'")
        again = self._create()
        self.assertEqual((again["id"], again["title"]), (first["id"], "Neuer Name"))
        self.assertEqual(len(self._files()), 1)

    def test_a_world_in_the_trash_is_not_answered_with(self) -> None:
        first = self._create()
        world_catalog.delete_world(first["id"], "alice", paths=self.paths)
        with self.assertRaises(WorldRequestClaimed):
            self._create()
        # Out of the trash again it is the request's world as before.
        world_catalog.restore_world(first["id"], "alice", paths=self.paths)
        self.assertEqual(self._create()["id"], first["id"])

    def test_scope_and_key_are_each_compared_on_their_own(self) -> None:
        # The id carries both, so each alone takes a collision on the id; both are compared.
        mine = self._create()
        fingerprint = create_fingerprint("Atlas", "")
        with patch.object(world_request, "request_world_id", return_value=mine["id"]):
            for scope, key in ((SCOPE_PROJECT, KEY), (SCOPE_CREATE, OTHER_KEY)):
                with self.subTest(scope=scope, key=key), self.assertRaises(ConflictingWorldRequest):
                    find_requested_world(self.paths, "alice", scope, key, fingerprint)

    def test_a_claim_that_is_held_while_the_world_is_already_there_answers_with_the_world(
        self,
    ) -> None:
        first = self._create()
        with patch.object(world_request, "publish_exclusively", side_effect=WorldRequestClaimed):
            # The staged file is made and the claim is met, the world is found.
            again = self._create()
        self.assertEqual(again["id"], first["id"])

    def test_a_claim_that_is_held_and_no_world_is_there_stays_a_claim(self) -> None:
        with (
            patch.object(world_request, "publish_exclusively", side_effect=WorldRequestClaimed),
            self.assertRaises(WorldRequestClaimed),
        ):
            self._create()

    def test_a_world_whose_permanent_removal_has_begun_is_read_as_in_the_trash(self) -> None:
        # The mark only ever sits on a world in the trash (T-435): the request is told "claimed",
        # as for any world there, and a new key makes a new world.
        first = self._create()
        world_catalog.delete_world(first["id"], "alice", paths=self.paths)
        path = world_catalog.world_db_path(first["id"], paths=self.paths)
        world_purge._mark_purge_started(first["id"], path, 1.0)
        self.assertTrue(
            world_catalog.list_worlds("alice", paths=self.paths, deleted=True)[0]["purgeStarted"]
        )
        with self.assertRaises(WorldRequestClaimed):
            self._create()
        self.assertNotEqual(self._create(key=OTHER_KEY)["id"], first["id"])

    def test_the_other_kind_of_request_does_not_find_it(self) -> None:
        self._create()
        self.assertIsNone(
            find_requested_world(
                self.paths, "alice", SCOPE_PROJECT, KEY, create_fingerprint("Atlas", "")
            )
        )

    def test_without_an_owner_the_repeat_finds_the_world_too(self) -> None:
        first = create_requested_world(self.paths, "Atlas", "", None, KEY)
        again = create_requested_world(self.paths, "Atlas", "", None, KEY)
        self.assertEqual(first["id"], again["id"])

    def test_without_hard_links_the_same_request_is_still_one_world(self) -> None:
        with patch("os.link", side_effect=NO_LINKS[2]):
            first = self._create()
            again = self._create()
        self.assertEqual(first["id"], again["id"])
        self.assertEqual(len(self._files()), 1)

    def test_a_world_that_nobody_stamped_on_that_id_is_a_conflict_not_an_answer(self) -> None:
        world_id = request_world_id("alice", SCOPE_CREATE, KEY)
        path = world_catalog.world_db_path(world_id, paths=self.paths)
        world_catalog.initialize(path)
        with self.assertRaises(ConflictingWorldRequest):
            self._create()

    def test_no_staging_file_is_left_behind(self) -> None:
        self._create()
        self._create()
        with patch("os.link", side_effect=NO_LINKS[0]):
            self._create(key="89abcdef-4567-89ab-cdef-0123456789ab")
        self.assertEqual([p.name for p in self.paths.worlds.glob(".*")], [])


if __name__ == "__main__":
    unittest.main()
