"""Small helpers that two modules used to hold a copy of each; one home and one test now."""

from __future__ import annotations

import contextlib
import hashlib
import sqlite3
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import ANY, patch

import _isolation  # noqa: F401
from database_files import names_without_leftovers

from quiltor.delivery.http.world_quota import positive_env_int
from quiltor.domain.canonical_json import canonical_digest
from quiltor.infrastructure.importing.archive_members import safe_member
from quiltor.infrastructure.persistence.sqlite import temporal
from quiltor.infrastructure.persistence.writing_assistance import (
    file_sha256,
    migrate_legacy_directory,
)
from quiltor.infrastructure.platform.adapters import linux, macos


class CanonicalDigestTests(unittest.TestCase):
    def test_equal_values_have_the_digest_that_is_stored(self) -> None:
        stored = "907e1720c1dca277a9cfbbcdf6ed49205c4b6541132d090f0be4470aa5640318"
        self.assertEqual(
            canonical_digest({"b": [1, None, True], "a": {"z": "Zoë", "y": "👩"}}), stored
        )
        self.assertEqual(
            canonical_digest({"a": {"y": "👩", "z": "Zoë"}, "b": [1, None, True]}), stored
        )

    def test_a_lone_surrogate_is_refused_unless_the_caller_lets_it_pass(self) -> None:
        with self.assertRaises(UnicodeEncodeError):
            canonical_digest("\ud800")
        self.assertEqual(len(canonical_digest("\ud800", errors="surrogatepass")), 64)


class SharedHelperTests(unittest.TestCase):
    def test_an_environment_limit_is_a_positive_number_or_the_default(self):
        name = "QUILTOR_TEST_LIMIT"
        for value, expected in (("3", 3), ("1", 1), ("", 7), ("0", 7), ("-2", 7), ("viele", 7)):
            with self.subTest(value=value), patch.dict("os.environ", {name: value}):
                self.assertEqual(positive_env_int(name, 7), expected)
        self.assertEqual(positive_env_int(name, 7), 7)

    def test_an_archive_member_stays_inside_the_archive(self):
        for name in ("word/document.xml", "manifest.json", "a..b", ".hidden/x"):
            with self.subTest(name=name):
                self.assertTrue(safe_member(name))
        for name in ("", "/etc/passwd", "a\\b", "..", "../a", "a/../b", "a/.."):
            with self.subTest(name=name):
                self.assertFalse(safe_member(name))

    def test_a_temporal_row_names_the_optional_fields_it_had(self):
        stored = temporal.encode(
            {"id": "m", "note": "", "mood": "trüb", "title": "Flut"},
            {"id", "title", "date", "note"},
            ("title", "date", "note"),
        )
        self.assertEqual(
            stored, '{"mood": "trüb", "__quiltor_temporal_fields__": ["title", "note"]}'
        )
        self.assertEqual(temporal.decode(stored), ({"mood": "trüb"}, {"title", "note"}))
        self.assertEqual(
            temporal.encode({"id": "m"}, {"id"}, ("title",)),
            '{"__quiltor_temporal_fields__": []}',
        )

    def test_a_presence_without_a_moment_is_told_from_one_that_names_none(self):
        with contextlib.closing(sqlite3.connect(":memory:")) as database:
            database.execute(
                "CREATE TABLE presence_states"
                "(id TEXT PRIMARY KEY, element_id, place_id, moment_id, extra_json)"
            )
            temporal.upsert_presence_states(
                database,
                [
                    {"id": "a", "elementId": "ada", "placeId": "hafen"},
                    {"id": "b", "elementId": "ben", "placeId": "hafen", "momentId": None},
                ],
                {"ada", "ben"},
                {"hafen"},
                set(),
            )
            rows = database.execute("SELECT id, extra_json FROM presence_states ORDER BY id")
            self.assertEqual(
                [(row[0], temporal.decode(row[1])) for row in rows],
                [("a", ({}, set())), ("b", ({}, {"momentId"}))],
            )

    def test_the_legacy_folder_merges_equal_files_and_keeps_different_ones(self):
        with tempfile.TemporaryDirectory() as folder:
            legacy, target = Path(folder) / "language", Path(folder) / "writing-assistance"
            for root, name, content in (
                (legacy, "same.txt", b"same"),
                (target, "same.txt", b"same"),
                (legacy, "changed.txt", b"old"),
                (target, "changed.txt", b"new"),
                (legacy, "mixed/part.txt", b"part"),
                (target, "mixed", b"a file"),
            ):
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(content)
            migrate_legacy_directory(Path(folder))
            old = hashlib.sha256(b"old").hexdigest()
            part = hashlib.sha256(b"part").hexdigest().encode()
            mixed = hashlib.sha256(b"part.txt\0" + part + b"\0").hexdigest()
            self.assertEqual(
                {
                    path.relative_to(target).as_posix(): path.read_bytes()
                    for path in target.rglob("*")
                    if path.is_file()
                },
                {
                    "same.txt": b"same",
                    "changed.txt": b"new",
                    "mixed": b"a file",
                    f".legacy-import-conflicts/changed.txt.legacy-{old[:16]}": b"old",
                    f".legacy-import-conflicts/mixed.legacy-{mixed[:16]}/part.txt": b"part",
                },
            )

    def test_a_file_digest_covers_every_chunk(self):
        content = b"quiltor" * 200_000  # more than one chunk of 1 MiB
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "data"
            path.write_bytes(content)
            self.assertEqual(file_sha256(path), hashlib.sha256(content).hexdigest())

    def test_the_start_of_a_process_is_what_ps_reports(self):
        for start, program in ((linux.ps_start, "ps"), (macos.process_start, macos.PS)):
            command = [program, "-o", "lstart=", "-p", "4242"]
            for reported, expected in (
                ("Tue Dec 22 10:00:00 2026\n", "Tue Dec 22 10:00:00 2026"),
                ("\n", None),
            ):
                with (
                    self.subTest(start=start.__module__, reported=reported),
                    patch.object(
                        subprocess,
                        "run",
                        return_value=subprocess.CompletedProcess(command, 0, reported, ""),
                    ) as run,
                ):
                    self.assertEqual(start(4242), expected)
                    # T-607: one time zone and locale for every asking process.
                    run.assert_called_once_with(
                        command, capture_output=True, text=True, check=False, env=ANY
                    )
                    self.assertEqual(run.call_args.kwargs["env"]["LC_ALL"], "C")
                    self.assertEqual(run.call_args.kwargs["env"]["TZ"], "UTC")

    def test_a_linux_without_proc_asks_ps(self):
        with (
            patch.object(Path, "exists", return_value=False),
            patch.object(linux, "ps_start", return_value="then") as asked,
        ):
            self.assertEqual(linux.process_start(4242), "then")
        asked.assert_called_once_with(4242)

    def test_only_what_a_clean_close_leaves_beside_its_database_is_left_out(self):
        for name, files, expected in (
            ("a clean close", {"w": b"db", "w-wal": b"", "w-shm": b"index"}, ["w"]),
            ("a log with content", {"w": b"db", "w-wal": b"log"}, ["w", "w-wal"]),
            ("no database", {"w-wal": b"", "w-shm": b"index"}, ["w-shm", "w-wal"]),
            ("other files", {"w": b"db", "w-journal": b"", "x": b""}, ["w", "w-journal", "x"]),
        ):
            with self.subTest(name), tempfile.TemporaryDirectory() as temporary:
                for file, content in files.items():
                    (Path(temporary) / file).write_bytes(content)
                self.assertEqual(names_without_leftovers(Path(temporary)), expected)


if __name__ == "__main__":
    unittest.main()
