"""T-332: the text files of the built client go out gzipped where the client takes it."""

from __future__ import annotations

import gzip
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.hosts.web import server, static_compression
from tests.python.test_audit268_identity_support import HostedHarness


class AcceptEncodingTests(unittest.TestCase):
    def test_the_q_values_decide(self) -> None:
        for header, wanted in (
            ("", False),
            ("gzip", True),
            ("x-gzip", True),
            ("br, gzip;q=0.8", True),
            ("*", True),
            ("*;q=0", False),
            ("gzip;q=0", False),
            ("gzip;q=0, *", False),
            ("gzip;q=0.5, identity;q=1", False),
            ("gzip;q=nonsense", False),
            ("br", False),
        ):
            with self.subTest(header=header):
                self.assertIs(static_compression.wants_gzip(header), wanted)

    def test_the_memory_it_holds_is_bounded(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            first, second = Path(directory) / "a.js", Path(directory) / "b.js"
            first.write_bytes(b"a" * 5000)
            second.write_bytes(bytes(range(256)) * 40)
            files = static_compression.CompressedFiles(limit=100)
            self.assertEqual("gzip", files.representation(first, "gzip").encoding)
            self.assertEqual("", files.representation(second, "gzip").encoding)
            self.assertLessEqual(files.held, 100)
            first.write_bytes(b"b" * 6000)
            again = files.representation(first, "gzip")
            self.assertEqual(b"b" * 6000, gzip.decompress(again.body or b""))
            self.assertLessEqual(files.held, 100)


class CompressedFilesTests(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)

    def file(self, name: str, content: bytes) -> Path:
        path = self.folder / name
        path.write_bytes(content)
        return path

    def test_a_held_copy_and_a_304_read_nothing(self) -> None:
        files = static_compression.CompressedFiles()
        path = self.file("a.js", b"a" * 5000)
        first = files.representation(path, "gzip")
        nothing = AssertionError("the file was read")
        with (
            patch.object(Path, "read_bytes", side_effect=nothing),
            patch.object(Path, "open", side_effect=nothing),
        ):
            self.assertEqual(first, files.representation(path, "gzip"))
            self.assertIsNone(files.representation(path, "").body)
            unchanged = files.representation(path, "gzip", lambda tag, _: tag == first.etag)
        self.assertTrue(unchanged.unchanged)

    def test_the_tag_follows_the_content_not_the_time(self) -> None:
        # Files of an installed package may all carry one time, and index.html keeps its size.
        path = self.file("a.js", b"a" * 5000)
        os.utime(path, (0, 0))

        def tags():
            files = static_compression.CompressedFiles()
            return [files.representation(path, accept).etag for accept in ("gzip", "")]

        first = tags()
        path.write_bytes(b"b" * 5000)
        os.utime(path, (0, 0))
        for before, after in zip(first, tags(), strict=True):
            self.assertNotEqual(before, after)

    def test_the_gzip_tag_is_one_no_proxy_takes_apart(self) -> None:
        path = self.file("a.js", b"a" * 5000)
        etag = static_compression.CompressedFiles().representation(path, "gzip").etag
        self.assertTrue(etag.startswith('"gzip-'), etag)
        self.assertFalse(etag.endswith('-gzip"'), etag)

    def test_below_the_smallest_size_nothing_is_compressed(self) -> None:
        files = static_compression.CompressedFiles()
        small = self.file("a.js", b"a" * (static_compression.MIN_BYTES - 1))
        large = self.file("b.js", b"b" * static_compression.MIN_BYTES)
        self.assertEqual("", files.representation(small, "gzip").encoding)
        self.assertEqual("gzip", files.representation(large, "gzip").encoding)

    def test_a_file_that_is_gone_makes_room(self) -> None:
        first = self.file("a.js", b"a" * 5000)
        second = self.file("b.js", b"b" * 5000)
        length = len(gzip.compress(b"a" * 5000, 6, mtime=0))
        files = static_compression.CompressedFiles(limit=length + 5)
        files.representation(first, "gzip")
        self.assertEqual("", files.representation(second, "gzip").encoding)
        first.unlink()
        self.assertEqual("gzip", files.representation(second, "gzip").encoding)
        self.assertLessEqual(files.held, length + 5)

    def test_one_file_is_one_copy_however_it_is_spelled(self) -> None:
        files = static_compression.CompressedFiles()
        path = self.file("a.js", b"a" * 5000)
        other = self.folder / "b.js"
        other.hardlink_to(path)  # a second name for one file, as another case is on macOS
        files.representation(path, "gzip")
        held = files.held
        files.representation(other, "gzip")
        self.assertEqual(held, files.held)


class StaticCompressionTests(HostedHarness):
    def _script(self) -> str:
        directory = self.application.public_assets / "assets"
        largest = max(directory.glob("*.js"), key=lambda path: path.stat().st_size)
        self.assertTrue(server.HASHED_ASSET.match(f"/assets/{largest.name}"))
        return f"/assets/{largest.name}"

    def get(self, path: str, method: str = "GET", **headers: str):
        status, received, body, _ = self.request(
            method, path, headers={name.replace("_", "-"): v for name, v in headers.items()}
        )
        return status, received, body

    def test_a_script_is_gzipped_for_a_client_that_takes_it(self) -> None:
        path = self._script()
        plain_status, plain, raw = self.get(path)
        status, packed, body = self.get(path, Accept_Encoding="br, gzip")

        self.assertEqual((plain_status, status), (200, 200))
        self.assertNotIn("content-encoding", plain)
        self.assertEqual(packed.get("content-encoding"), "gzip")
        self.assertEqual(gzip.decompress(body), raw)
        self.assertLess(len(body), len(raw) // 2)
        self.assertEqual(packed["content-length"], str(len(body)))
        for headers in (plain, packed):
            self.assertEqual(headers.get("vary"), "Accept-Encoding")
            self.assertEqual(headers.get("cache-control"), server.CACHE_IMMUTABLE)
        self.assertNotEqual(plain["etag"], packed["etag"])
        self.assertIn("javascript", packed["content-type"])

    def test_a_conditional_request_answers_304_for_its_own_coding_only(self) -> None:
        _, packed, _ = self.get("/", Accept_Encoding="gzip")
        _, plain, _ = self.get("/")
        for tag in (packed["etag"], f"W/{packed['etag']}", f'"other", {packed["etag"]}'):
            with self.subTest(tag=tag):
                status, headers, body = self.get("/", Accept_Encoding="gzip", If_None_Match=tag)
                self.assertEqual((status, body), (304, b""))
                self.assertEqual(headers.get("cache-control"), "no-cache")
                self.assertEqual(headers.get("etag"), packed["etag"])
        status, _, _ = self.get("/", Accept_Encoding="gzip", If_None_Match=plain["etag"])
        self.assertEqual(status, 200)
        # The page's headers can change without the file, so its date says nothing.
        status, _, _ = self.get("/", If_Modified_Since=plain["last-modified"])
        self.assertEqual(status, 200)
        script = self._script()
        _, held, _ = self.get(script)
        status, _, _ = self.get(script, If_Modified_Since=held["last-modified"])
        self.assertEqual(status, 304)

    def test_a_range_request_gets_the_file_as_it_is(self) -> None:
        path = self._script()
        _, _, raw = self.get(path)
        status, headers, body = self.get(path, Accept_Encoding="gzip", Range="bytes=0-9")
        self.assertEqual(status, 200)
        self.assertNotIn("content-encoding", headers)
        self.assertEqual(body, raw)

    def test_head_announces_what_get_sends(self) -> None:
        path = self._script()
        _, got, body = self.get(path, Accept_Encoding="gzip")
        status, head, nothing = self.get(path, "HEAD", Accept_Encoding="gzip")
        self.assertEqual((status, nothing), (200, b""))
        self.assertEqual(head["content-length"], str(len(body)))
        self.assertEqual(head["etag"], got["etag"])

    def test_head_of_the_root_answers_as_get_does(self) -> None:
        _, got, _body = self.get("/", Accept_Encoding="gzip")
        status, head, nothing = self.get("/", "HEAD", Accept_Encoding="gzip")
        self.assertEqual((status, nothing), (200, b""))
        for name in ("content-length", "content-encoding", "etag", "vary", "cache-control"):
            self.assertEqual(head.get(name), got.get(name), name)

    def test_a_name_the_file_system_refuses_is_not_found(self) -> None:
        # Too long, a NUL, a lone surrogate: each refused by another layer.
        for path in (f"/{'a' * 300}.js", "/a%00.js", "/%ED%A0%80.js", "/%ED%A0%80"):
            for method in ("GET", "HEAD"):
                with self.subTest(path=path[:12], method=method):
                    with self.assertNoLogs("quiltor", "ERROR"):
                        status, _, _ = self.get(path, method)
                    self.assertEqual(status, 404)

    def test_a_date_that_is_no_date_is_ignored(self) -> None:
        path = self._script()
        for date in ("Mon, 99999999999 Jan 2020 00:00:00 GMT", "yesterday", "1 Jan", ""):
            for method in ("GET", "HEAD"):
                with self.subTest(date=date, method=method):
                    with self.assertNoLogs("quiltor", "ERROR"):
                        status, _, _ = self.get(path, method, If_Modified_Since=date)
                    self.assertEqual(status, 200)

    def test_the_desktop_window_gets_the_file_as_it_is(self) -> None:
        with patch.object(self.application, "operation_profile", "desktop"):
            status, headers, _ = self.get(self._script(), Accept_Encoding="gzip")
        self.assertEqual(status, 200)
        self.assertNotIn("content-encoding", headers)

    def test_a_font_is_not_compressed_again(self) -> None:
        font = next((self.application.public_assets / "assets").glob("*.woff2"))
        status, headers, _ = self.get(f"/assets/{font.name}", Accept_Encoding="gzip")
        self.assertEqual(status, 200)
        self.assertNotIn("content-encoding", headers)


if __name__ == "__main__":
    unittest.main()
