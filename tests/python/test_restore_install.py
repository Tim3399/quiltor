"""Putting a prepared database in place of a world (T-436): old or new, never nothing.

The hard ends are real: a child process is killed at a named point, by its own handle.
"""

from __future__ import annotations

import errno
import os
import sqlite3
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
from contextlib import closing
from functools import partial
from pathlib import Path
from unittest.mock import patch

import _isolation  # noqa: F401
from database_files import names_without_leftovers

from quiltor.application.backup_manifest import BackupContractError
from quiltor.application.backups.errors import RestoreTargetChanged
from quiltor.application.worlds.errors import WorldRequestClaimed
from quiltor.infrastructure.persistence import installing
from quiltor.infrastructure.persistence.installing import install_world
from quiltor.infrastructure.persistence.sqlite import restore
from quiltor.infrastructure.persistence.sqlite.connection import connect
from quiltor.infrastructure.persistence.sqlite.copying import copy_database

SOURCE = Path(__file__).resolve().parents[2] / "src"
ROWS = 900


class SteppingClock:
    """Every look at it is some seconds later."""

    def __init__(self, step: float) -> None:
        self.now = 0.0
        self.step = step

    def __call__(self) -> float:
        self.now += self.step
        return self.now


def make(path: Path, text: str, *, rows: int = ROWS, page_size: int = 4096) -> Path:
    with closing(sqlite3.connect(path)) as database:
        database.execute(f"PRAGMA page_size = {page_size}")
        database.execute("PRAGMA journal_mode = WAL")
        database.execute("CREATE TABLE t(x TEXT)")
        database.executemany("INSERT INTO t VALUES(?)", [(f"{text} {'.' * 300}",)] * rows)
        database.commit()
    return path


def text_of(path: Path) -> str:
    """The one text every row holds; anything mixed or broken fails."""
    with closing(sqlite3.connect(path)) as database:
        assert database.execute("PRAGMA quick_check").fetchall() == [("ok",)]
        texts = {row[0].split(" ")[0] for row in database.execute("SELECT x FROM t")}
    assert len(texts) == 1, texts
    return texts.pop()


class InstallCase(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.worlds = self.root / "worlds"
        self.worlds.mkdir()
        self.target = self.worlds / "world.sqlite3"
        self.staged = make(self.root / "staged.sqlite3", "neu", rows=ROWS * 2)

    def names(self) -> list[str]:
        return names_without_leftovers(self.worlds)

    def child(self, body: str) -> subprocess.Popen[str]:
        """A process that runs `body` and stops where it calls stop(); see `end`."""
        script = textwrap.dedent(
            """
            import sqlite3, sys, time
            from pathlib import Path
            staged, target = Path(sys.argv[1]), Path(sys.argv[2])
            def stop():
                print("STOPPED", flush=True)
                time.sleep(120)
            """
        ) + textwrap.dedent(body)
        process = subprocess.Popen(
            [sys.executable, "-c", script, str(self.staged), str(self.target)],
            stdout=subprocess.PIPE,
            text=True,
            env={**os.environ, "PYTHONPATH": str(SOURCE)},
        )
        self.addCleanup(self.end, process)
        return process

    def end(self, process: subprocess.Popen[str]) -> None:
        """Hard, and only this process."""
        if process.poll() is None:
            process.kill()
        process.wait(timeout=30)
        if process.stdout is not None:
            process.stdout.close()

    def ended_at_its_stop(self, body: str) -> None:
        process = self.child(body)
        assert process.stdout is not None
        self.assertEqual(process.stdout.readline().strip(), "STOPPED")
        self.end(process)


class WriteIntoTests(InstallCase):
    def setUp(self) -> None:
        super().setUp()
        make(self.target, "alt")

    def test_the_world_takes_the_new_content_in_its_own_file(self):
        with (
            patch("os.replace", side_effect=AssertionError("the world was renamed")),
            patch("os.rename", side_effect=AssertionError("the world was renamed")),
        ):
            install_world(self.staged, self.target)
        self.assertEqual(text_of(self.target), "neu")
        self.assertEqual(self.names(), ["world.sqlite3"])
        self.assertTrue(self.staged.exists())

    def test_a_hard_end_in_the_middle_leaves_the_old_world(self):
        self.ended_at_its_stop(
            """
            from quiltor.infrastructure.persistence.sqlite import copying
            copying._PAGES_PER_STEP = 4
            looks = [0]
            def clock():
                looks[0] += 1
                if looks[0] == 20:
                    stop()
                return 0.0
            from quiltor.infrastructure.persistence.installing import install_world
            install_world(staged, target, clock=clock)
            """
        )
        self.assertEqual(text_of(self.target), "alt")

    def test_a_hard_end_right_after_the_commit_leaves_the_new_world(self):
        self.ended_at_its_stop(
            """
            from quiltor.infrastructure.persistence import installing
            real = installing.copy_database
            def copied(*args, **options):
                real(*args, **options)
                stop()
            installing.copy_database = copied
            installing.install_world(staged, target)
            """
        )
        self.assertEqual(text_of(self.target), "neu")

    def test_a_hard_end_before_the_copy_leaves_the_old_world(self):
        self.ended_at_its_stop(
            """
            from quiltor.infrastructure.persistence.installing import install_world
            install_world(staged, target, guard=lambda path: stop())
            """
        )
        self.assertEqual(text_of(self.target), "alt")

    def test_the_wal_of_a_dead_process_is_never_replayed_into_the_new_world(self):
        self.ended_at_its_stop(
            """
            database = sqlite3.connect(target, isolation_level=None)
            database.execute("PRAGMA wal_autocheckpoint = 0")
            database.execute("UPDATE t SET x = 'WAL ' || x")
            stop()
            """
        )
        self.assertGreater(Path(f"{self.target}-wal").stat().st_size, 0)
        install_world(self.staged, self.target)
        self.assertEqual(text_of(self.target), "neu")

    def test_an_open_reader_is_no_hindrance_and_keeps_its_view(self):
        with closing(sqlite3.connect(self.target, isolation_level=None)) as reader:
            reader.execute("BEGIN")
            seen = reader.execute("SELECT x FROM t LIMIT 1").fetchone()
            install_world(self.staged, self.target)
            self.assertEqual(reader.execute("SELECT x FROM t LIMIT 1").fetchone(), seen)
            reader.execute("COMMIT")
        self.assertEqual(text_of(self.target), "neu")

    def test_a_writer_that_never_ends_stops_the_restore_and_the_world_stays(self):
        with closing(sqlite3.connect(self.target, isolation_level=None)) as writer:
            writer.execute("BEGIN IMMEDIATE")
            with self.assertRaises(OSError) as raised:
                install_world(self.staged, self.target, clock=SteppingClock(4.0))
            self.assertEqual(raised.exception.errno, errno.EBUSY)
            writer.execute("ROLLBACK")
        self.assertEqual(text_of(self.target), "alt")

    def test_a_large_world_may_take_longer_than_the_wait_for_progress(self):
        clock = SteppingClock(6.0)
        with patch("quiltor.infrastructure.persistence.sqlite.copying._PAGES_PER_STEP", 8):
            install_world(self.staged, self.target, clock=clock)
        self.assertGreater(clock.now, 100)
        self.assertEqual(text_of(self.target), "neu")

    def test_what_lands_is_one_state_even_when_the_source_changes_between_two_steps(self):
        seen: list[str] = []

        def clock() -> float:
            looks = len(seen)
            seen.append("")
            if looks == 5:
                with (
                    closing(sqlite3.connect(self.staged)) as writer,
                    closing(sqlite3.connect(self.target)) as reader,
                ):
                    # The world is still the old one, as a whole.
                    seen[-1] = reader.execute("SELECT x FROM t LIMIT 1").fetchone()[0]
                    writer.execute("UPDATE t SET x = 'geändert ' || x")
                    writer.commit()
            return 0.0

        with patch("quiltor.infrastructure.persistence.sqlite.copying._PAGES_PER_STEP", 8):
            install_world(self.staged, self.target, clock=clock)
        self.assertTrue(any(text.startswith("alt ") for text in seen))
        self.assertEqual(text_of(self.target), "geändert")

    def test_a_writer_that_ends_in_time_costs_the_copy_nothing_of_its_patience(self):
        writer = sqlite3.connect(self.target, isolation_level=None)
        self.addCleanup(writer.close)
        writer.execute("BEGIN IMMEDIATE")
        looks = [0]

        def clock() -> float:
            looks[0] += 1
            if looks[0] == 2:
                writer.execute("ROLLBACK")
            return looks[0] * 6.0

        with patch("quiltor.infrastructure.persistence.sqlite.copying._PAGES_PER_STEP", 8):
            install_world(self.staged, self.target, clock=clock)
        self.assertGreater(looks[0], 10)
        self.assertEqual(text_of(self.target), "neu")

    def test_the_whole_wait_for_a_writer_is_little_more_than_the_patience(self):
        with closing(sqlite3.connect(self.target, isolation_level=None)) as writer:
            # Without a WAL even opening it has to wait.
            writer.execute("PRAGMA journal_mode = DELETE")
            writer.execute("BEGIN EXCLUSIVE")
            started = time.monotonic()
            with self.assertRaises((OSError, sqlite3.OperationalError)):
                install_world(self.staged, self.target, stalled_after=0.2)
            self.assertLess(time.monotonic() - started, 5)
            writer.execute("ROLLBACK")

    def test_another_page_size_is_taken_over_from_the_world(self):
        self.target.unlink()
        make(self.target, "alt", page_size=8192)
        install_world(self.staged, self.target)
        self.assertEqual(text_of(self.target), "neu")
        self.assertEqual(names_without_leftovers(self.root), ["staged.sqlite3", "worlds"])

    def test_the_guard_speaks_before_anything_is_written(self):
        asked: list[Path] = []

        def refuse(path: Path) -> None:
            asked.append(path)
            raise PermissionError("not yours")

        with self.assertRaises(PermissionError):
            install_world(self.staged, self.target, guard=refuse)
        self.assertEqual(asked, [self.target])
        self.assertEqual(text_of(self.target), "alt")

    def test_a_full_database_leaves_the_old_world(self):
        real = connect

        def small(path, **options):
            database = real(path, **options)
            if Path(path) == self.target:
                pages = database.execute("PRAGMA page_count").fetchone()[0]
                database.execute(f"PRAGMA max_page_count = {pages}")
            return database

        with (
            patch.object(installing, "connect", small),
            self.assertRaises(sqlite3.OperationalError) as raised,
        ):
            install_world(self.staged, self.target)
        self.assertEqual(raised.exception.sqlite_errorcode & 0xFF, sqlite3.SQLITE_FULL)
        self.assertEqual(text_of(self.target), "alt")


class UnreadableTargetTests(InstallCase):
    def refused(self) -> None:
        before = self.target.read_bytes()
        with self.assertRaises(BackupContractError) as raised:
            install_world(self.staged, self.target)
        self.assertEqual(raised.exception.code, "backup_restore_failed")
        self.assertEqual(self.target.read_bytes(), before)

    def test_a_file_that_is_no_database_is_not_touched(self):
        self.target.write_bytes(b"Das ist keine Datenbank." * 100)
        self.refused()

    def test_an_empty_file_is_not_touched(self):
        self.target.write_bytes(b"")
        self.refused()

    def test_a_damaged_header_is_not_touched(self):
        make(self.target, "alt")
        content = bytearray(self.target.read_bytes())
        content[16:100] = b"\xff" * 84
        self.target.write_bytes(bytes(content))
        self.refused()


class DamagedTargetTests(InstallCase):
    """What opens is written into, sound or not: that is how a damaged world is repaired."""

    def setUp(self) -> None:
        super().setUp()
        make(self.target, "alt")

    def damage(self, offset: int, content: bytes) -> None:
        damaged = bytearray(self.target.read_bytes())
        damaged[offset : offset + len(content)] = content
        self.target.write_bytes(bytes(damaged))
        with closing(sqlite3.connect(self.target)) as database:
            try:
                found = database.execute("PRAGMA quick_check").fetchall()
            except sqlite3.DatabaseError as error:
                found = [(str(error),)]
        self.assertNotEqual(found, [("ok",)])

    def test_damage_that_only_the_check_finds_is_repaired(self):
        # One more free byte than the leaf really has: readable, but not sound.
        self.damage(4096 * 4 + 7, bytes([60]))
        install_world(self.staged, self.target)
        self.assertEqual(text_of(self.target), "neu")

    def test_damaged_pages_are_repaired(self):
        self.damage(4096 * 3, b"\xa5" * 4096 * 2)
        install_world(self.staged, self.target)
        self.assertEqual(text_of(self.target), "neu")

    def test_a_schema_that_cannot_be_read_is_refused_and_not_touched(self):
        damaged = bytearray(self.target.read_bytes())
        damaged[100:108] = b"\xff" * 8  # the b-tree header of page 1
        self.target.write_bytes(bytes(damaged))
        with self.assertRaises(BackupContractError) as raised:
            install_world(self.staged, self.target)
        self.assertEqual(raised.exception.code, "backup_restore_failed")
        self.assertEqual(self.target.read_bytes(), bytes(damaged))

    def test_damage_met_while_copying_is_a_failed_restore(self):
        error = sqlite3.DatabaseError("database disk image is malformed")
        error.sqlite_errorcode = sqlite3.SQLITE_CORRUPT
        with (
            patch.object(installing, "copy_database", side_effect=error),
            self.assertRaises(BackupContractError) as raised,
        ):
            install_world(self.staged, self.target)
        self.assertEqual(raised.exception.code, "backup_restore_failed")
        self.assertEqual(text_of(self.target), "alt")


class ConfirmUnderTheLockTests(InstallCase):
    def guard_seeing(self, seen: list[str], other: sqlite3.Connection | None = None):
        """Refuses when the world no longer holds "alt"; the first look meets an open writer."""

        def guard(path: Path) -> None:
            with closing(sqlite3.connect(path)) as reader:
                text = reader.execute("SELECT x FROM t LIMIT 1").fetchone()[0].split(" ")[0]
            seen.append(text)
            if text != "alt":
                raise RestoreTargetChanged()
            if other is not None and len(seen) == 1:
                other.execute("BEGIN IMMEDIATE")
                other.execute("UPDATE t SET x = 'zweiter Prozess'")

        return guard

    def test_a_change_under_way_when_the_guard_looked_is_not_overwritten(self):
        for rows in (ROWS, 1):  # one row: the whole world would fit into a single step
            with self.subTest(rows=rows):
                self.target.unlink(missing_ok=True)
                self.staged.unlink()
                make(self.target, "alt", rows=rows)
                make(self.staged, "neu", rows=rows)
                other = sqlite3.connect(self.target, isolation_level=None)
                self.addCleanup(other.close)
                seen: list[str] = []
                looks = [0]

                def clock(looks=looks, other=other) -> float:
                    looks[0] += 1
                    if looks[0] == 2:
                        other.execute("COMMIT")
                    return 0.0

                with self.assertRaises(RestoreTargetChanged):
                    install_world(
                        self.staged, self.target, guard=self.guard_seeing(seen, other), clock=clock
                    )
                other.close()
                self.assertEqual(seen, ["alt", "zweiter"])
                self.assertEqual(text_of(self.target), "zweiter")

    def test_a_source_of_one_page_is_refused_because_it_cannot_be_confirmed(self):
        make(self.target, "alt")
        empty = self.root / "empty.sqlite3"
        with closing(sqlite3.connect(empty)) as database:
            database.execute("PRAGMA user_version = 1")
            self.assertEqual(database.execute("PRAGMA page_count").fetchone()[0], 1)
        with self.assertRaises(ValueError):
            install_world(empty, self.target, guard=lambda path: None)
        self.assertEqual(text_of(self.target), "alt")

    def test_the_second_look_is_under_the_write_lock(self):
        make(self.target, "alt")
        looks: list[bool] = []

        def guard(path: Path) -> None:
            with closing(sqlite3.connect(path, timeout=0, isolation_level=None)) as writer:
                try:
                    writer.execute("BEGIN IMMEDIATE")
                    writer.execute("ROLLBACK")
                    looks.append(False)
                except sqlite3.OperationalError:
                    looks.append(True)

        install_world(self.staged, self.target, guard=guard)
        self.assertEqual(looks, [False, True])
        self.assertEqual(text_of(self.target), "neu")


class PublishTests(InstallCase):
    def test_a_missing_world_is_there_whole(self):
        install_world(self.staged, self.target, guard=self.fail)
        # Looked at before the world is opened: opening may leave files of its own (T-604).
        self.assertEqual(sorted(path.name for path in self.worlds.iterdir()), ["world.sqlite3"])
        self.assertEqual(text_of(self.target), "neu")

    def test_what_is_only_in_the_staged_wal_is_published_as_well(self):
        self.ended_at_its_stop(
            """
            database = sqlite3.connect(staged, isolation_level=None)
            database.execute("PRAGMA wal_autocheckpoint = 0")
            database.execute("UPDATE t SET x = 'WAL ' || x")
            stop()
            """
        )
        install_world(self.staged, self.target)
        self.assertEqual(text_of(self.target), "WAL")

    def test_a_hard_end_before_publishing_leaves_no_world_and_after_it_a_whole_one(self):
        for moment, expected in (("before", None), ("after", "neu")):
            with self.subTest(moment=moment):
                self.ended_at_its_stop(
                    f"""
                    from quiltor.infrastructure.persistence import installing
                    real = installing.publish_exclusively
                    def publish(*paths):
                        if {moment!r} == "before":
                            stop()
                        published = real(*paths)
                        stop()
                        return published
                    installing.publish_exclusively = publish
                    installing.install_world(staged, target)
                    """
                )
                self.assertEqual(text_of(self.target) if self.target.exists() else None, expected)

    def test_a_world_that_appeared_meanwhile_is_not_overwritten(self):
        real = installing.publish_exclusively

        def late(staged: Path, target: Path) -> bool:
            make(self.target, "anders")
            return real(staged, target)

        with (
            patch.object(installing, "publish_exclusively", late),
            self.assertRaises(RestoreTargetChanged),
        ):
            install_world(self.staged, self.target)
        self.assertEqual(text_of(self.target), "anders")
        self.assertEqual(self.names(), ["world.sqlite3"])

    def test_a_leftover_claim_is_a_failure_that_says_so_in_the_log(self):
        with (
            patch.object(installing, "publish_exclusively", side_effect=WorldRequestClaimed()),
            self.assertLogs("quiltor", level="ERROR") as logged,
            self.assertRaises(BackupContractError) as raised,
        ):
            install_world(self.staged, self.target)
        self.assertEqual(raised.exception.code, "backup_restore_failed")
        self.assertIn(".world.claim", "\n".join(logged.output))
        self.assertEqual(self.names(), [])

    @unittest.skipIf(os.name == "nt", "claim files are the way of file systems without hard links")
    def test_a_real_leftover_claim_stays_and_nothing_is_published(self):
        claim = self.worlds / ".world.claim"
        claim.write_bytes(b"")
        with (
            patch("os.link", side_effect=OSError(errno.EPERM, "no hard links")),
            self.assertRaises(BackupContractError),
        ):
            install_world(self.staged, self.target)
        self.assertEqual(self.names(), [".world.claim"])

    def test_a_wal_without_its_world_is_set_aside_not_replayed_and_not_deleted(self):
        orphan = Path(f"{self.target}-wal")
        make(self.target, "alt")
        self.ended_at_its_stop(
            """
            database = sqlite3.connect(target, isolation_level=None)
            database.execute("PRAGMA wal_autocheckpoint = 0")
            database.execute("UPDATE t SET x = 'WAL ' || x")
            stop()
            """
        )
        self.target.unlink()
        content = orphan.read_bytes()
        self.assertTrue(content)
        install_world(self.staged, self.target)
        self.assertEqual(text_of(self.target), "neu")
        aside = [path for path in self.worlds.iterdir() if ".orphan-" in path.name]
        self.assertEqual([path.read_bytes() for path in aside], [content])

    def test_the_wal_of_a_world_that_appeared_meanwhile_is_left_alone(self):
        real = installing.shutil.copyfileobj
        wal = Path(f"{self.target}-wal")

        def appears(source, destination) -> None:
            real(source, destination)
            make(self.target, "anders")
            wal.write_bytes(b"its own")

        with (
            patch.object(installing.shutil, "copyfileobj", appears),
            self.assertRaises(RestoreTargetChanged),
        ):
            install_world(self.staged, self.target)
        self.assertEqual(wal.read_bytes(), b"its own")
        self.assertEqual(self.names(), ["world.sqlite3", "world.sqlite3-wal"])

    def test_an_empty_wal_is_no_hindrance(self):
        Path(f"{self.target}-wal").write_bytes(b"")
        Path(f"{self.target}-shm").write_bytes(b"x")
        install_world(self.staged, self.target)
        # Looked at before the world is opened: opening may leave files of its own (T-604).
        self.assertEqual(sorted(path.name for path in self.worlds.iterdir()), ["world.sqlite3"])
        self.assertEqual(text_of(self.target), "neu")

    def test_a_wal_that_cannot_be_moved_stops_the_restore(self):
        orphan = Path(f"{self.target}-wal")
        orphan.write_bytes(b"somebody's text")
        with (
            patch("os.rename", side_effect=PermissionError("held")),
            self.assertRaises(BackupContractError),
        ):
            install_world(self.staged, self.target)
        self.assertEqual(orphan.read_bytes(), b"somebody's text")
        self.assertEqual(self.names(), ["world.sqlite3-wal"])


class LocalRestoreTests(InstallCase):
    def test_a_writer_that_never_ends_stops_the_local_restore_too(self):
        make(self.target, "alt")
        with (
            closing(sqlite3.connect(self.target, isolation_level=None)) as writer,
            closing(connect(self.staged)) as source,
            closing(connect(self.target)) as destination,
        ):
            writer.execute("BEGIN IMMEDIATE")
            started = time.monotonic()
            with self.assertRaises(OSError):
                copy_database(source, destination, clock=SteppingClock(4.0))
            # Not the connection's own 15 s in every step.
            self.assertLess(time.monotonic() - started, 8)
            writer.execute("ROLLBACK")
        self.assertIs(restore.copy_database, copy_database)
        self.assertEqual(text_of(self.target), "alt")

    def test_the_local_restore_goes_through_the_bounded_copy(self):
        backups = self.root / "backups"
        database = self.worlds / "real.sqlite3"
        restore.initialize(database)
        restore.backup_if_due(force=True, db_path=database, backups_dir=backups)
        name = restore.list_backups(backups)[0]["name"]
        with closing(connect(database)) as writer:
            writer.execute("BEGIN IMMEDIATE")
            impatient = partial(copy_database, clock=SteppingClock(4.0))
            with (
                patch.object(restore, "copy_database", impatient),
                self.assertRaises(OSError) as raised,
            ):
                restore.restore_backup(
                    name,
                    db_path=database,
                    backups_dir=backups,
                    previous_revisions={"manuscript": 0, "figures": 0, "storyboards": 0},
                )
            self.assertEqual(raised.exception.errno, errno.EBUSY)
            writer.execute("ROLLBACK")


if __name__ == "__main__":
    unittest.main()
