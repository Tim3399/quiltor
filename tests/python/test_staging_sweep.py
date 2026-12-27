"""T-435: staging files a killed process left are removed later, and nothing else is.

The sweep deletes files, so most tests here are about what it must leave alone.
"""

from __future__ import annotations

import io
import os
import sqlite3
import tempfile
import time
import unittest
from contextlib import closing, redirect_stdout
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.bootstrap import web
from quiltor.hosts.web import server
from quiltor.infrastructure.backup.snapshots import BackupContext, SnapshotStore
from quiltor.infrastructure.persistence import staging_sweep
from quiltor.infrastructure.persistence.sqlite import restore
from quiltor.infrastructure.platform.process_presence import ALONE, OTHERS, UNKNOWN
from tests.python.test_audit268_backupserver_storage import make_directory_link
from tests.python.test_two_processes import SERVER, Running, TwoProcessTestCase

WORLD = "0123456789abcdef" * 2
OTHER = "fedcba9876543210" * 2
IMPORT = f".{WORLD}.importing.sqlite3"
KEYED = f".{WORLD}.{OTHER}.importing.sqlite3"
BACKUP = "backup-20261201-101112-123456.tmp"
DAMAGED = "damaged-20261201-101112-123456.tmp"
BLOB = ".quiltor-blob-ab12_x9z"
OLD = staging_sweep.MIN_AGE_SECONDS + 60


class OsWith:
    """`os` as the sweep module sees it, with some names replaced; `os` itself stays whole."""

    def __init__(self, **replaced: Any) -> None:
        self.__dict__.update(replaced)

    def __getattr__(self, name: str) -> Any:
        return getattr(os, name)


class SweepTestCase(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name).resolve()
        self.data = self.base / "data"
        self.outside = self.base / "outside"
        self.outside.mkdir()
        self.worlds = self.data / "worlds"
        self.worlds.mkdir(parents=True)
        self.backups = self.data / "backups" / WORLD
        self.blobs = self.data / "history" / WORLD / "blobs" / "ab"
        self.now = time.time()

    def write(self, path: Path, age: float = OLD) -> Path:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"x")
        os.utime(path, (self.now - age, self.now - age))
        return path

    def sweep(self, data: Path | None = None, **options) -> tuple[int, int]:
        swept = staging_sweep.sweep_orphaned_staging(
            data or self.data, now=lambda: self.now, **options
        )
        return swept.removed, swept.failed

    def assert_all_stay(self, paths: list[Path], result: tuple[int, int] = (0, 0)) -> None:
        self.assertEqual(self.sweep(), result)
        self.assertEqual([path for path in paths if not os.path.lexists(path)], [])


class SetAsideLogTests(SweepTestCase):
    """T-441: a log restoring set aside goes only with its world gone, and by the moment in its
    name, since setting it aside keeps its old modification time (F-441-1)."""

    def orphan(self, moment_age: float, kind: str = "wal", mtime_age: float = 3 * OLD) -> Path:
        moment = datetime.fromtimestamp(self.now - moment_age).strftime("%Y%m%d-%H%M%S-%f")
        return self.write(self.worlds / f"{WORLD}.sqlite3-{kind}.orphan-{moment}", mtime_age)

    def test_an_old_log_of_a_world_that_is_gone_goes(self):
        orphans = [self.orphan(OLD), self.orphan(OLD, "journal")]
        self.assertEqual(self.sweep(), (2, 0))
        self.assertEqual([path for path in orphans if path.exists()], [])

    def test_a_log_set_aside_just_now_stays_although_the_file_is_old(self):
        self.assert_all_stay([self.orphan(60)])

    def test_a_log_whose_file_was_changed_just_now_stays(self):
        self.assert_all_stay([self.orphan(OLD, mtime_age=60)])

    def test_the_log_of_a_world_that_is_there_stays(self):
        self.write(self.worlds / f"{WORLD}.sqlite3")
        self.assert_all_stay([self.orphan(OLD)])

    def test_a_log_with_a_moment_that_is_no_date_stays(self):
        self.assert_all_stay(
            [self.write(self.worlds / f"{WORLD}.sqlite3-wal.orphan-20261399-101112-123456")]
        )


class SweepTests(SweepTestCase):
    def test_every_orphan_goes_with_what_belongs_to_it(self):
        orphans = [
            *(
                self.write(self.worlds / (name + side))
                for name in (IMPORT, KEYED)
                for side in ("", "-wal", "-shm", "-journal")
            ),
            self.write(self.backups / BACKUP),
            self.write(self.backups / f"{BACKUP}-journal"),
            self.write(self.backups / DAMAGED),
            self.write(self.backups / f"{DAMAGED}-journal"),
            self.write(self.blobs / BLOB),
        ]
        self.assertEqual(self.sweep(), (len(orphans), 0))
        self.assertEqual([path for path in orphans if path.exists()], [])
        self.assertEqual(self.sweep(), (0, 0))

    def test_side_files_without_their_main_file_go_too(self):
        orphan = self.write(self.worlds / f"{IMPORT}-wal")
        self.assertEqual(self.sweep(), (1, 0))
        self.assertFalse(orphan.exists())

    def test_other_names_stay(self):
        self.assert_all_stay(
            [
                *(
                    self.write(self.worlds / name)
                    for name in (
                        f"{WORLD}.sqlite3",
                        f"{WORLD}.sqlite3-wal",
                        f".{WORLD}.claim",
                        ".quiltor-restore-backup-ab12cd34",
                        ".quiltor-restore-stage-ab12cd34",
                        "model.part",
                        ".fremd",
                        f"{WORLD}.pre-migration-v14-1.sqlite3",
                        f"x{IMPORT}",
                        f"{IMPORT}x",
                        f"{IMPORT}-wal2",
                        f".{WORLD[:-1]}.importing.sqlite3",
                        f".{WORLD.replace('a', 'g')}.importing.sqlite3",
                        f".{WORLD}.{OTHER}.{OTHER}.importing.sqlite3",
                        # The names of the other two areas, in the wrong folder.
                        BACKUP,
                        BLOB,
                    )
                ),
                *(
                    self.write(self.backups / name)
                    for name in (
                        "backup-20261201-101112-123456.sqlite3",
                        "backup-20261201-101112-12345.tmp",
                        "backup-20261201-101112-123456.tmpx",
                        "backup-20261201-101112-123456.tmp-wal",
                        "xbackup-20261201-101112-123456.tmp",
                        "damaged-20261201-101112-123456.sqlite3",
                        "damaged-20261201-101112-12345.tmp",
                        "damaged-20261201-101112-123456.tmpx",
                        "damaged-20261201-101112-123456.tmp-wal",
                        "xdamaged-20261201-101112-123456.tmp",
                        "damaged.tmp",
                        IMPORT,
                        BLOB,
                    )
                ),
                *(
                    self.write(self.blobs / name)
                    for name in (
                        "c" * 62,
                        "tmpab12cd34",
                        f"{BLOB}x",
                        BLOB[:-1],
                        ".quiltor-blob-ab.2cd34",
                        f"x{BLOB}",
                        ".quiltor-restore-backup-ab12cd34",
                        IMPORT,
                        BACKUP,
                    )
                ),
            ]
        )

    def test_the_wrong_depth_stays(self):
        history = self.data / "history" / WORLD
        self.assert_all_stay(
            [
                self.write(self.data / IMPORT),
                self.write(self.worlds / "deeper" / IMPORT),
                self.write(self.worlds / WORLD / IMPORT),
                self.write(self.data / "backups" / BACKUP),
                self.write(self.backups / "deeper" / BACKUP),
                self.write(self.backups / WORLD / BACKUP),
                self.write(self.data / "backups" / "no-world" / BACKUP),
                self.write(self.data / "backups" / f"{WORLD}x" / BACKUP),
                self.write(history / "blobs" / "abc" / BLOB),
                self.write(history / "blobs" / BLOB),
                self.write(history / BLOB),
                self.write(self.blobs / "cd" / BLOB),
                self.write(history / "blobs" / "xyz" / BLOB),
                self.write(history / "blobs" / "zz" / BLOB),
                self.write(history / "other" / "ab" / BLOB),
                self.write(self.data / "history" / "no-world" / "blobs" / "ab" / BLOB),
            ]
        )

    def test_finished_copies_of_a_damaged_world_stay_with_their_folder(self):
        """T-515: only the unfinished copy beside the folder goes, nothing inside it."""
        kept = self.backups / restore.DAMAGED_DIR
        stay = [
            self.write(kept / name)
            for name in (
                "first.sqlite3",
                "latest.sqlite3",
                "world-20261201-101112-123456.sqlite3",
                "world-20261201-101112-123456.sqlite3-wal",
                "checked",
                DAMAGED,
            )
        ]
        os.utime(kept, (self.now - OLD, self.now - OLD))
        orphan = self.write(self.backups / DAMAGED)
        self.assert_all_stay([kept, *stay], (1, 0))
        self.assertFalse(orphan.exists())

    def test_a_young_one_stays(self):
        young = staging_sweep.MIN_AGE_SECONDS - 60
        self.assert_all_stay(
            [
                self.write(self.worlds / IMPORT, young),
                self.write(self.backups / BACKUP, young),
                self.write(self.backups / DAMAGED, young),
                self.write(self.blobs / BLOB, young),
            ]
        )

    def test_a_time_in_the_future_stays(self):
        self.assert_all_stay([self.write(self.worlds / IMPORT, -2 * OLD)])

    def test_an_old_main_file_with_a_fresh_wal_stays(self):
        self.assert_all_stay(
            [self.write(self.worlds / IMPORT), self.write(self.worlds / f"{IMPORT}-wal", 5)]
        )

    def test_one_that_changes_between_the_two_looks_stays(self):
        orphan = self.write(self.worlds / IMPORT)
        info = os.lstat(orphan)
        real = os.lstat
        seen = 0

        def lstat(path):
            nonlocal seen
            if Path(path) == orphan:
                seen += 1
                if seen == 2:
                    orphan.write_bytes(b"grown")
                    os.utime(orphan, ns=(info.st_atime_ns, info.st_mtime_ns))
            return real(path)

        with patch.object(staging_sweep.os, "lstat", lstat):
            self.assertEqual(self.sweep(), (0, 0))
        self.assertTrue(orphan.exists())

    def changed_at_the_second_look(self, watched: Path, change) -> None:
        """Run the sweep; `change` runs when the second look at `watched` begins."""
        real = os.lstat
        seen = 0

        def lstat(path):
            nonlocal seen
            if Path(path) == watched:
                seen += 1
                if seen == 2:
                    change()
            return real(path)

        with patch.object(staging_sweep.os, "lstat", lstat):
            self.assertEqual(self.sweep(), (0, 0))

    def test_a_wal_written_between_the_two_looks_keeps_the_whole_group(self):
        main = self.write(self.worlds / IMPORT)
        wal = self.write(self.worlds / f"{IMPORT}-wal")
        info = os.lstat(wal)
        # SQLite overwrites pages in place: same size, only the time moves.
        self.changed_at_the_second_look(
            main,
            lambda: os.utime(wal, ns=(info.st_atime_ns, info.st_mtime_ns + 1_000_000_000)),
        )
        self.assertTrue(main.exists())
        self.assertTrue(wal.exists())

    def test_a_file_replaced_by_another_between_the_two_looks_stays(self):
        orphan = self.write(self.worlds / IMPORT)
        info = os.lstat(orphan)

        def replace() -> None:
            other = self.write(self.worlds / "other")
            os.utime(other, ns=(info.st_atime_ns, info.st_mtime_ns))
            os.replace(other, orphan)

        self.changed_at_the_second_look(orphan, replace)
        again = os.lstat(orphan)
        self.assertEqual((again.st_size, again.st_mtime_ns), (info.st_size, info.st_mtime_ns))
        self.assertNotEqual(again.st_ino, info.st_ino)
        self.assertTrue(orphan.exists())

    def test_a_folder_of_that_name_stays_with_its_content(self):
        inner = self.write(self.worlds / IMPORT / "content")
        os.utime(inner.parent, (self.now - OLD, self.now - OLD))
        self.assert_all_stay([inner])

    def test_a_file_symlink_stays_and_so_does_its_target(self):
        target = self.write(self.outside / "precious")
        link = self.worlds / IMPORT
        try:
            os.symlink(target, link)
        except OSError:
            self.skipTest("cannot create a file symlink on this machine")
        if os.utime in os.supports_follow_symlinks:
            os.utime(link, (self.now - OLD, self.now - OLD), follow_symlinks=False)
        self.assert_all_stay([link, target])

    def test_a_file_reparse_point_stays(self):
        """Covers a machine that may not create symlinks: the attribute alone decides."""
        orphan = self.write(self.worlds / IMPORT)
        real = os.lstat

        def lstat(path):
            info = real(path)
            if Path(path) != orphan:
                return info
            names = ("st_mode", "st_size", "st_mtime", "st_mtime_ns", "st_ino", "st_dev")
            fields = {name: getattr(info, name) for name in names}
            return SimpleNamespace(**fields, st_file_attributes=0x400)

        with (
            patch.object(staging_sweep.stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400, create=True),
            patch.object(staging_sweep.os, "lstat", lstat),
        ):
            self.assertEqual(self.sweep(), (0, 0))
        self.assertTrue(orphan.exists())

    def test_a_second_hard_link_leaves_the_world_readable(self):
        """A crash right after `os.link`: the world has its name, the staging name is left."""
        staged = self.worlds / IMPORT
        with closing(sqlite3.connect(staged)) as database:
            database.execute("CREATE TABLE t(x)")
            database.commit()
        os.link(staged, self.worlds / f"{WORLD}.sqlite3")
        os.utime(staged, (self.now - OLD, self.now - OLD))
        self.assertEqual(self.sweep(), (1, 0))
        with closing(sqlite3.connect(self.worlds / f"{WORLD}.sqlite3")) as database:
            self.assertEqual(database.execute("SELECT count(*) FROM t").fetchone(), (0,))

    def test_what_belongs_to_a_stuck_main_file_stays_and_the_rest_goes_on(self):
        stuck = [self.write(self.worlds / (IMPORT + side)) for side in ("", "-shm", "-wal")]
        other = self.write(self.worlds / KEYED)
        real = Path.unlink

        def unlink(path, *args, **kwargs):
            if path == stuck[0]:
                raise PermissionError(13, "in use")
            return real(path, *args, **kwargs)

        with patch.object(Path, "unlink", unlink):
            self.assertEqual(self.sweep(), (1, 1))
        self.assertTrue(all(path.exists() for path in stuck))
        self.assertFalse(other.exists())

    @unittest.skipUnless(os.name == "nt", "only Windows refuses to remove an open file")
    def test_an_open_database_stays_with_its_side_files(self):
        with closing(sqlite3.connect(self.worlds / IMPORT)) as database:
            database.execute("PRAGMA journal_mode=WAL")
            database.execute("CREATE TABLE t(x)")
            database.commit()
            files = sorted(self.worlds.iterdir())
            self.assertEqual(len(files), 3)
            self.now += 2 * OLD
            self.assert_all_stay(files, (0, 1))

    def test_a_folder_that_cannot_be_listed_is_counted_and_the_rest_goes_on(self):
        self.write(self.worlds / IMPORT)
        blob = self.write(self.blobs / BLOB)
        real = os.scandir

        def scandir(path):
            if Path(path) == self.worlds:
                raise PermissionError(13, "denied")
            return real(path)

        with patch.object(staging_sweep.os, "scandir", scandir):
            self.assertEqual(self.sweep(), (1, 1))
        self.assertFalse(blob.exists())

    def test_missing_folders_are_no_failure(self):
        self.assertEqual(self.sweep(self.base / "nowhere"), (0, 0))

    def test_it_stops_when_told_and_when_its_time_is_over(self):
        orphan = self.write(self.worlds / IMPORT)
        blob = self.write(self.blobs / BLOB)
        self.assertEqual(self.sweep(stopped=lambda: True), (0, 0))
        with patch.object(staging_sweep, "MAX_SECONDS", -1):
            self.assertEqual(self.sweep(), (0, 0))
        self.assertTrue(orphan.exists() and blob.exists())


class LinkedFolderTests(SweepTestCase):
    def test_no_level_may_be_a_link(self):
        levels = [
            (self.worlds, IMPORT),
            (self.backups.parent, f"{WORLD}/{BACKUP}"),
            (self.backups, BACKUP),
            (self.data / "history", f"{WORLD}/blobs/ab/{BLOB}"),
            (self.data / "history" / WORLD, f"blobs/ab/{BLOB}"),
            (self.data / "history" / WORLD / "blobs", f"ab/{BLOB}"),
            (self.blobs, BLOB),
        ]
        for place in ("inside", "outside"):
            for index, (link, below) in enumerate(levels):
                with self.subTest(place=place, link=str(link.relative_to(self.data))):
                    data = self.base / f"data-{place}-{index}"
                    target = (
                        (data / "elsewhere") if place == "inside" else self.outside / str(index)
                    )
                    target.mkdir(parents=True)
                    here = data / link.relative_to(self.data)
                    here.parent.mkdir(parents=True, exist_ok=True)
                    make_directory_link(self, here, target)
                    orphan = self.write(target / below)
                    self.assertEqual(self.sweep(data), (0, 0))
                    self.assertTrue(orphan.exists())

    def test_a_link_out_of_the_data_folder_is_refused_by_its_real_path_too(self):
        self.worlds.rmdir()
        make_directory_link(self, self.worlds, self.outside)
        orphan = self.write(self.outside / IMPORT)
        real = os.lstat

        def blind(path):
            return os.stat(path) if Path(path) == self.worlds else real(path)

        # Blind the sweep's own lstat only: os.path.realpath on POSIX asks os.lstat whether a
        # part is a link, and patching os itself took the real-path check away too (D-T-435-5).
        with patch.object(staging_sweep, "os", OsWith(lstat=blind)):
            self.assertEqual(self.sweep(), (0, 0))
        self.assertTrue(orphan.exists())

    def test_a_folder_swapped_before_the_delete_is_noticed(self):
        self.write(self.worlds / IMPORT)
        real = staging_sweep._same

        def swap(one, other):
            self.worlds.rename(self.data / "moved")
            make_directory_link(self, self.worlds, self.data / "moved")
            return real(one, other)

        with patch.object(staging_sweep, "_same", swap):
            self.assertEqual(self.sweep(), (0, 0))
        self.assertTrue((self.data / "moved" / IMPORT).exists())

    def test_the_data_folder_itself_may_be_a_link(self):
        linked = self.base / "linked"
        make_directory_link(self, linked, self.data)
        orphan = self.write(self.worlds / IMPORT)
        self.assertEqual(self.sweep(linked), (1, 0))
        self.assertFalse(orphan.exists())


class WriterTests(SweepTestCase):
    def test_a_backup_that_fails_leaves_nothing(self):
        source = self.worlds / f"{WORLD}.sqlite3"
        with closing(sqlite3.connect(source)) as database:
            database.execute("CREATE TABLE t(x)")
            database.commit()
        for name, target in (
            ("half way", "sqlite3.connect"),
            ("at the rename", "os.replace"),
        ):
            with self.subTest(name=name):
                if target == "os.replace":
                    failing = patch.object(restore.os, "replace", side_effect=OSError("full"))
                else:
                    failing = patch.object(restore, "connect", return_value=self.broken())
                with failing, self.assertRaises((OSError, sqlite3.OperationalError)):
                    restore.backup_if_due(True, source, self.backups)
                self.assertEqual(list(self.backups.iterdir()), [])

    def broken(self) -> MagicMock:
        """A source whose copy fails with the half-written file already there."""
        source = MagicMock()
        source.__exit__.return_value = False

        def backup(destination):
            destination.execute("CREATE TABLE half(x)")
            destination.commit()
            raise sqlite3.OperationalError("disk I/O error")

        source.backup.side_effect = backup
        return source

    def test_the_copy_of_a_damaged_world_is_named_for_the_sweep_and_never_the_only_one(self):
        """T-515: at every step a crash can hit, the world or its finished copy is there."""
        source = self.worlds / f"{WORLD}.sqlite3"
        with closing(sqlite3.connect(source)) as database:
            database.execute("CREATE TABLE t(x)")
            database.commit()
        self.backups.mkdir(parents=True)
        steps: list[str] = []
        real_copy, real_replace = restore._copy, os.replace

        def look(step: str) -> None:
            steps.append(step)
            names = [path.name for path in self.backups.glob("*.tmp*")]
            self.assertEqual(len(names), 0 if step == "kept" else 1, step)
            for name in names:
                self.assertTrue(staging_sweep._AREAS[1].name.fullmatch(name), name)
            with closing(sqlite3.connect(source)) as database:
                self.assertEqual(database.execute("SELECT count(*) FROM t").fetchone(), (0,))

        def copy(database, target):
            look("reserved")
            real_copy(database, target)
            look("copied")

        def replace(old, new):
            look("before the rename")
            real_replace(old, new)
            look("kept")

        with patch.object(restore, "_copy", copy), patch.object(restore.os, "replace", replace):
            restore.keep_damaged_world(source, self.backups)
        self.assertEqual(steps, ["reserved", "copied", "before the rename", "kept"])
        self.assertTrue((self.backups / restore.DAMAGED_DIR / "first.sqlite3").is_file())

    def test_a_blob_that_fails_leaves_nothing_and_is_named_for_the_sweep(self):
        root = self.data / "history" / WORLD
        context = MagicMock(spec=BackupContext)
        context.root = root
        service = SnapshotStore.__new__(SnapshotStore)
        staged: list[str] = []

        def fail(path, _target, **_folders):
            staged.append(Path(path).name)
            raise OSError("in use")

        with patch.object(os, "replace", fail), self.assertRaises(OSError):
            service._write_blob(context, b"content")
        self.assertEqual([path for path in root.rglob("*") if path.is_file()], [])
        self.assertTrue(staging_sweep._AREAS[2].name.fullmatch(staged[0]), staged)
        digest = service._write_blob(context, b"content")
        self.assertEqual(service._read_blob(context, digest), b"content")


class StartTests(SweepTestCase):
    def application(self, state: str) -> web.WebApplication:
        app = web.WebApplication.__new__(web.WebApplication)
        app.presence = MagicMock(state=state)
        app.sweeping = None
        app.stop_sweeping = web.threading.Event()
        app.observability = MagicMock()
        app.application = MagicMock()
        app.application.worlds.data_directory = self.data
        return app

    def events(self, app: web.WebApplication) -> MagicMock:
        event: Any = app.observability.logger.event
        return event

    def swept(self, state: str) -> bool:
        orphan = self.write(self.worlds / IMPORT)
        app = self.application(state)
        app.sweep_staging()
        if app.sweeping is not None:
            app.sweeping.join(30)
        return not orphan.exists()

    def test_only_a_process_that_is_surely_alone_sweeps(self):
        self.assertTrue(self.swept(ALONE))
        for state in (OTHERS, UNKNOWN):
            with self.subTest(state=state):
                self.assertFalse(self.swept(state))

    def test_the_log_carries_counts_only(self):
        self.write(self.worlds / IMPORT)
        app = self.application(ALONE)
        app.sweep_staging()
        assert app.sweeping is not None
        app.sweeping.join(30)
        self.events(app).assert_called_once_with(
            "info", "storage.staging_swept", removed=1, failed=0
        )

    def test_a_failing_sweep_is_named_and_ends_nothing(self):
        app = self.application(ALONE)
        hook = MagicMock()
        with (
            patch.object(web, "sweep_orphaned_staging", side_effect=RuntimeError("no")),
            patch.object(web.threading, "excepthook", hook),
        ):
            app.sweep_staging()
            assert app.sweeping is not None
            app.sweeping.join(30)
        hook.assert_not_called()
        self.events(app).assert_called_once_with(
            "warning", "storage.staging_swept", error_type="RuntimeError"
        )


class BindOrderTests(unittest.TestCase):
    """The sweep starts only once the port is this process's own (T-468, F-435-8)."""

    def run_server(self, bind, order: list[str] | None = None) -> list[str]:
        order = [] if order is None else order
        app = MagicMock()
        app.version = "test"
        app.sweep_staging.side_effect = lambda: order.append("sweep")

        def bound(*_args, **_kwargs):
            order.append("bind")
            return bind(order)

        with (
            patch.object(server, "Server", side_effect=bound),
            patch.object(server, "force_utf8_streams"),
            redirect_stdout(io.StringIO()),
        ):
            try:
                server.run(port=1, no_open=True, application=app)
            except server.PortUnavailable:
                order.append("refused")
        return order

    def test_a_start_whose_port_is_refused_sweeps_nothing(self):
        def refuse(_order):
            raise OSError("taken")

        self.assertEqual(self.run_server(refuse), ["bind", "refused"])

    def test_a_start_sweeps_after_the_bind_and_before_it_serves(self):
        order: list[str] = []
        httpd = MagicMock()
        httpd.__enter__.return_value.serve_forever.side_effect = lambda: order.append("serve")
        self.assertEqual(self.run_server(lambda _order: httpd, order), ["bind", "sweep", "serve"])


# The sweep hangs until it is told to stop.
SLOW_SWEEP = (
    """
import time
from quiltor.bootstrap import web
def slow(_data, *, stopped):
    print("sweeping", flush=True)
    while not stopped():
        time.sleep(0.05)
    print("stopped sweeping", flush=True)
    return web_swept()
from quiltor.infrastructure.persistence.staging_sweep import Swept as web_swept
web.sweep_orphaned_staging = slow
"""
    + SERVER
)


class RealStartTests(TwoProcessTestCase):
    def orphan(self) -> Path:
        path = self.home / "data" / "worlds" / IMPORT
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"x")
        old = time.time() - OLD
        os.utime(path, (old, old))
        return path

    def gone(self, path: Path, seconds: float = 20) -> bool:
        deadline = time.monotonic() + seconds
        while path.exists() and time.monotonic() < deadline:
            time.sleep(0.05)
        return not path.exists()

    def logged(self, running: Running, text: str, seconds: float = 20) -> bool:
        """The server runs on and writes when it gets there, not when its effect shows."""
        deadline = time.monotonic() + seconds
        while text not in running.text() and time.monotonic() < deadline:
            time.sleep(0.05)
        return text in running.text()

    def test_a_start_beside_a_living_process_sweeps_nothing_and_one_alone_does(self):
        first = self.started()
        orphan = self.orphan()
        second = self.started()
        self.assertFalse(self.gone(orphan, 3))
        first.crash()
        second.crash()
        self.started()
        self.assertTrue(self.gone(orphan))

    def test_a_crash_in_the_middle_of_a_backup_is_swept_at_a_later_start(self):
        running = self.started()
        running.crash()
        path = self.home / "data" / "backups" / WORLD / BACKUP
        path.parent.mkdir(parents=True)
        path.write_bytes(b"half a world")
        old = time.time() - OLD
        os.utime(path, (old, old))
        server = self.started()
        self.assertTrue(self.gone(path))
        # Logged after the whole sweep, so a moment after the file is gone.
        self.assertTrue(self.logged(server, "storage.staging_swept"), server.text())
        self.assertNotIn(WORLD, server.text())

    def test_a_long_sweep_delays_neither_the_start_nor_the_end(self):
        running = self.start(code=SLOW_SWEEP)
        self.assertTrue(running.up(30), running.text())
        self.assertTrue(self.logged(running, "sweeping"), running.text())
        self.assertNotIn("stopped sweeping", running.text())
        running.stop()
        self.assertIn("stopped sweeping", running.text())

    def test_a_start_goes_on_though_worlds_is_a_link(self):
        data = self.home / "data"
        elsewhere = data / "elsewhere"
        elsewhere.mkdir(parents=True)
        make_directory_link(self, data / "worlds", elsewhere)
        orphan = self.orphan()
        self.started()
        self.assertFalse(self.gone(orphan, 2))
