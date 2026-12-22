"""Small helpers that two modules used to hold a copy of each; one home and one test now."""

from __future__ import annotations

import hashlib
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.delivery.http.world_quota import positive_env_int
from quiltor.infrastructure.importing.archive_members import safe_member
from quiltor.infrastructure.persistence.sqlite import temporal
from quiltor.infrastructure.persistence.writing_assistance import file_sha256
from quiltor.infrastructure.platform.adapters import linux, macos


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

    def test_a_file_digest_covers_every_chunk(self):
        content = b"quiltor" * 200_000  # more than one chunk of 1 MiB
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "data"
            path.write_bytes(content)
            self.assertEqual(file_sha256(path), hashlib.sha256(content).hexdigest())

    def test_the_start_of_a_process_is_what_ps_reports(self):
        command = ["ps", "-o", "lstart=", "-p", "4242"]
        for start in (linux.ps_start, macos.process_start):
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
                    run.assert_called_once_with(
                        command, capture_output=True, text=True, check=False
                    )


if __name__ == "__main__":
    unittest.main()
