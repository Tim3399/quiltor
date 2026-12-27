"""T-332: the text files of the built client go out gzipped where the client takes it."""

from __future__ import annotations

import gzip
import tempfile
import unittest
from pathlib import Path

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
            self.assertEqual(b"b" * 6000, gzip.decompress(again.body))
            self.assertLessEqual(files.held, 100)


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
        status, _, _ = self.get("/", If_Modified_Since=plain["last-modified"])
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

    def test_a_font_is_not_compressed_again(self) -> None:
        font = next((self.application.public_assets / "assets").glob("*.woff2"))
        status, headers, _ = self.get(f"/assets/{font.name}", Accept_Encoding="gzip")
        self.assertEqual(status, 200)
        self.assertNotIn("content-encoding", headers)


if __name__ == "__main__":
    unittest.main()
