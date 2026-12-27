"""T-434: staging files a killed backup server left behind are removed at the next start.

The sweep deletes files, so most tests here are about what it must leave alone. The
end-to-end test kills a real server process, the one it started itself.
"""

from __future__ import annotations

import contextlib
import hashlib
import http.client
import io
import os
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import _isolation  # noqa: F401

from tests.python.request_timeout import REQUEST_TIMEOUT
from tests.python.test_audit268_backupserver_storage import make_directory_link
from tests.python.test_audit268_backupserver_support import (
    PUBLIC_URL,
    REFERENCE_SERVER,
    ScriptedIssuer,
    load_server,
)

ORPHAN = ".quiltor-upload-ab12cd34"
REPO_ROOT = Path(__file__).resolve().parents[2]


class SweepTests(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.outside = Path(temporary.name).resolve() / "outside"
        self.outside.mkdir()
        self.root = Path(temporary.name).resolve() / "served"
        self.blobs = self.root / "account-a" / "world-1" / "blobs"
        self.blobs.mkdir(parents=True)
        self.server = load_server(self.root, "http://127.0.0.1:1")

    def write(self, path: Path, content: bytes = b"x") -> Path:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
        return path

    def sweep(self) -> tuple[int, int]:
        with self.server._storage_process_lock():
            return self.server._sweep_interrupted_uploads()

    def test_an_orphan_goes_in_every_account_and_world(self):
        orphans = [
            self.write(self.root / account / world / "blobs" / ORPHAN)
            for account in ("account-a", "account-b")
            for world in ("world-1", "world-2")
        ]
        self.assertEqual(self.sweep(), (4, 0))
        self.assertEqual([path for path in orphans if path.exists()], [])
        self.assertEqual(self.sweep(), (0, 0))

    def test_blobs_and_other_names_stay(self):
        kept = [
            self.write(self.blobs / name)
            for name in (
                "0" * 64,
                "quiltor-upload-ab12cd34",
                ORPHAN + "5",
                ORPHAN[:-1],
                ORPHAN + ".json",
                ORPHAN.upper(),
                ".quiltor-upload-AB12CD34",
                ".quiltor-upload-ab.2cd34",
                "x" + ORPHAN,
                ".quiltor-uploadab12",
                ".quiltor-other",
            )
        ]
        self.assertEqual(self.sweep(), (0, 0))
        self.assertTrue(all(path.exists() for path in kept))

    def test_an_interrupted_manifest_or_sync_head_goes_and_its_neighbours_stay(self):
        world = self.root / "account-a" / "world-1"
        orphans = [self.write(world / ORPHAN), self.write(world / "snapshots" / ORPHAN)]
        kept = [
            self.write(world / "sync.json"),
            self.write(world / "snapshots" / ("0" * 64 + ".json")),
            self.write(world / (ORPHAN + ".json")),
            self.write(world / "snapshots" / ("x" + ORPHAN)),
        ]
        directory = self.write(world / ".quiltor-upload-folder_1" / "content")
        self.assertEqual(self.sweep(), (2, 0))
        self.assertEqual([path for path in orphans if path.exists()], [])
        self.assertTrue(all(path.exists() for path in [*kept, directory]))

    def test_every_write_of_the_server_uses_a_name_and_place_the_sweep_knows(self):
        """A crash right before the rename: what is left must be what the sweep removes."""
        world = self.root / "account-a" / "world-1"
        left = []

        def crash(path, target):
            left.append(path)
            raise KeyboardInterrupt

        with patch.object(Path, "replace", crash), patch.object(Path, "unlink"):
            for target in (world / "sync.json", world / "snapshots" / ("0" * 64 + ".json")):
                with self.assertRaises(KeyboardInterrupt):
                    self.server._atomic_write(target, b"payload")
        self.assertEqual([path.exists() for path in left], [True, True])
        self.assertEqual(self.sweep(), (2, 0))

    def test_the_wrong_depth_stays(self):
        kept = [
            self.write(self.root / ORPHAN),
            self.write(self.root / "account-a" / ORPHAN),
            self.write(self.root / "account-a" / "world-1" / "other" / ORPHAN),
            self.write(self.root / "account-a" / "world-1" / "snapshots" / "deeper" / ORPHAN),
            self.write(self.root / "account-a" / "stray-file"),
            self.write(self.blobs / "deeper" / ORPHAN),
            self.write(self.root / ".quiltor-expired" / "account-x-1" / "blobs" / ORPHAN),
            self.write(self.root / "account-a" / ".hidden" / "blobs" / ORPHAN),
            self.write(self.outside / "world-1" / "blobs" / ORPHAN),
        ]
        self.assertEqual(self.sweep(), (0, 0))
        self.assertTrue(all(path.exists() for path in kept))

    def test_a_directory_of_that_name_stays_with_its_content(self):
        inner = self.write(self.blobs / ORPHAN / "content")
        self.assertEqual(self.sweep(), (0, 0))
        self.assertTrue(inner.exists())

    def test_a_linked_directory_is_never_entered(self):
        target = self.write(self.outside / "world-1" / "blobs" / ORPHAN)
        for link, pointing_to in (
            (self.root / "account-linked", self.outside),
            (self.root / "account-a" / "world-linked", self.outside / "world-1"),
            (self.root / "account-a" / "world-3" / "blobs", self.outside / "world-1" / "blobs"),
            (self.blobs / ORPHAN, self.outside),
            (self.root / "account-a" / "world-4" / "snapshots", self.outside / "world-1" / "blobs"),
        ):
            with self.subTest(link=link.name):
                link.parent.mkdir(parents=True, exist_ok=True)
                make_directory_link(self, link, pointing_to)
                self.assertEqual(self.sweep(), (0, 0))
                self.assertTrue(target.exists())
                self.assertTrue(os.path.lexists(link))

    def test_a_world_linked_after_the_first_look_is_refused_and_counted(self):
        target = self.write(self.outside / "world-1" / "blobs" / ORPHAN)
        link = self.root / "account-a" / "world-linked"
        make_directory_link(self, link, self.outside / "world-1")
        with patch.object(self.server, "_is_linked", return_value=False):
            self.assertEqual(self.sweep(), (0, 4))  # one per staging directory
        self.assertTrue(target.exists())

    def test_a_file_symlink_stays_and_so_does_its_target(self):
        target = self.write(self.outside / "precious")
        link = self.blobs / ORPHAN
        try:
            os.symlink(target, link)
        except OSError:
            self.skipTest("cannot create a file symlink on this machine")
        self.assertEqual(self.sweep(), (0, 0))
        self.assertTrue(target.exists())
        self.assertTrue(link.is_symlink())

    def test_a_file_reparse_point_stays(self):
        """Covers a machine that may not create symlinks: the attribute alone decides."""
        orphan = self.write(self.blobs / ORPHAN)
        real = os.lstat

        class Reparse:
            def __init__(self, info):
                self.st_mode = info.st_mode
                self.st_file_attributes = 0x400

        def lstat(path, *args, **kwargs):
            info = real(path, *args, **kwargs)
            return Reparse(info) if Path(path) == orphan else info

        with (
            patch.object(self.server.stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400, create=True),
            patch.object(self.server.os, "lstat", lstat),
        ):
            removed = self.server._sweep_interrupted_uploads()
        self.assertEqual(removed, (0, 0))
        self.assertTrue(orphan.exists())

    def test_a_file_that_cannot_be_removed_is_counted_and_the_rest_goes_on(self):
        stuck = self.write(self.blobs / ".quiltor-upload-aaaaaaaa")
        other = self.write(self.blobs / ".quiltor-upload-bbbbbbbb")
        real = Path.unlink

        def unlink(path, *args, **kwargs):
            if path == stuck:
                raise PermissionError(13, "in use", str(path))
            return real(path, *args, **kwargs)

        output = io.StringIO()
        with patch.object(Path, "unlink", unlink), contextlib.redirect_stdout(output):
            self.server._sweep_at_start()
        self.assertEqual((stuck.exists(), other.exists()), (True, False))
        self.assertIn("Could not clean up 1", output.getvalue())
        for private in ("account-a", "world-1", ORPHAN, str(self.root)):
            self.assertNotIn(private, output.getvalue())

    @unittest.skipUnless(os.name == "nt", "only Windows refuses to remove an open file")
    def test_an_open_file_is_counted(self):
        orphan = self.write(self.blobs / ORPHAN)
        with open(orphan, "rb"):
            self.assertEqual(self.sweep(), (0, 1))
        self.assertTrue(orphan.exists())
        self.assertEqual(self.sweep(), (1, 0))

    def test_a_directory_that_cannot_be_listed_is_counted(self):
        real = os.listdir

        def listdir(path="."):
            if Path(path) == self.blobs:
                raise PermissionError(13, "denied")
            return real(path)

        other = self.write(self.root / "account-b" / "world-1" / "blobs" / ORPHAN)
        with patch.object(self.server.os, "listdir", listdir):
            self.assertEqual(self.sweep(), (1, 1))
        self.assertFalse(other.exists())


class RealProcessTests(unittest.TestCase):
    """A real server process; only the process this test started is ever killed."""

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve() / "served"
        self.issuer = ScriptedIssuer().start()
        self.addCleanup(self.issuer.stop)
        self.issuer.grant("token-a")
        self.logs = Path(temporary.name)

    def spawn(self) -> tuple[subprocess.Popen, int, Path]:
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        kept = {k: v for k, v in os.environ.items() if not k.startswith("QUILTOR_")}
        environment = {
            **kept,
            "PYTHONPATH": str(REPO_ROOT / "src"),
            "PYTHONUNBUFFERED": "1",
            "QUILTOR_BACKUP_ROOT": str(self.root),
            "QUILTOR_BACKUP_OIDC_ISSUER": self.issuer.url,
            "QUILTOR_BACKUP_OIDC_CLIENT_ID": "quiltor-backup-server",
            "QUILTOR_BACKUP_OIDC_CLIENT_SECRET": "not-a-real-secret",
            "QUILTOR_BACKUP_PUBLIC_URL": PUBLIC_URL,
            "QUILTOR_BACKUP_OIDC_ALLOW_INSECURE_LOOPBACK": "1",
            "QUILTOR_BACKUP_DEFAULT_LIMIT_BYTES": "1000000",
        }
        log = self.logs / f"server-{port}.log"
        with open(log, "wb") as handle:
            process = subprocess.Popen(
                [sys.executable, str(REFERENCE_SERVER), "--port", str(port)],
                env=environment,
                stdout=handle,
                stderr=handle,
            )
        self.addCleanup(self.kill, process)
        return process, port, log

    @staticmethod
    def kill(process: subprocess.Popen) -> None:
        if process.poll() is None:
            process.kill()
        process.wait(timeout=20)

    def start(self) -> tuple[subprocess.Popen, int]:
        process, port, log = self.spawn()
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            if process.poll() is not None:
                break
            with contextlib.suppress(OSError):
                socket.create_connection(("127.0.0.1", port), timeout=1).close()
                return process, port
            time.sleep(0.05)
        self.fail("the server did not start: " + log.read_text(errors="replace"))

    def put(self, port: int, payload: bytes) -> int:
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=REQUEST_TIMEOUT)
        try:
            digest = hashlib.sha256(payload).hexdigest()
            headers = {"Authorization": "Bearer token-a"}
            connection.request("PUT", f"/v1/worlds/world-1/blobs/{digest}", payload, headers)
            return connection.getresponse().status
        finally:
            connection.close()

    def staged(self) -> list[Path]:
        return list(self.root.rglob(".quiltor-upload-*"))

    def begin_upload(self, port: int) -> socket.socket:
        client = socket.create_connection(("127.0.0.1", port), timeout=REQUEST_TIMEOUT)
        self.addCleanup(client.close)
        head = (
            f"PUT /v1/worlds/world-1/blobs/{'0' * 64} HTTP/1.1\r\nHost: x\r\n"
            "Authorization: Bearer token-a\r\nContent-Length: 500000\r\n\r\n"
        )
        client.sendall(head.encode() + b"z" * 400000)
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            # The bytes that reached the file, not just its creation: the orphan must be
            # large enough to push the later upload over the limit.
            if any(os.stat(path).st_size > 200001 for path in self.staged()):
                return client
            time.sleep(0.05)
        self.fail("the upload never reached its staging file")

    def test_a_killed_upload_is_gone_after_the_restart_and_the_quota_is_free(self):
        stored = b"s" * 1000
        process, port = self.start()
        self.assertEqual(self.put(port, stored), 201)
        self.begin_upload(port)
        self.kill(process)
        self.assertEqual(len(self.staged()), 1, "a killed server leaves its staging file")

        _, port = self.start()
        left = [path.name for path in self.staged()]
        # Both at once: an orphan that stays is also charged, and the answer becomes 507.
        self.assertEqual((left, self.put(port, b"y" * 800000)), ([], 201))
        blob = self.root / "account-a" / "world-1" / "blobs" / hashlib.sha256(stored).hexdigest()
        self.assertEqual(blob.read_bytes(), stored)

    @unittest.skipIf(os.name == "nt", "Windows has no SIGINT for another process")
    def test_ctrl_c_mid_upload_and_an_immediate_restart(self):
        """The lock goes before the process is gone, so the next server may start that early."""
        stored = b"s" * 1000
        process, port = self.start()
        self.assertEqual(self.put(port, stored), 201)
        client = self.begin_upload(port)
        running = self.staged()
        self.assertEqual(len(running), 1)
        # While the server runs, a second one is refused and leaves the upload alone.
        refused, _, log = self.spawn()
        self.assertNotEqual(refused.wait(timeout=30), 0)
        self.assertIn("Backup storage lock refused", log.read_text(errors="replace"))
        self.assertEqual(self.staged(), running)

        process.send_signal(signal.SIGINT)
        # Try again at once, until the lock is free: that is the narrowest window there is.
        deadline = time.monotonic() + 30
        while True:
            successor, port, log = self.spawn()
            while successor.poll() is None and time.monotonic() < deadline:
                with contextlib.suppress(OSError):
                    socket.create_connection(("127.0.0.1", port), timeout=1).close()
                    break
                time.sleep(0.05)
            if successor.poll() is None and time.monotonic() < deadline:
                break
            self.assertLess(time.monotonic(), deadline, log.read_text(errors="replace"))
            self.assertIn("Backup storage lock refused", log.read_text(errors="replace"))
        self.assertEqual(process.wait(timeout=20), 0)

        # The cut-off upload was never confirmed, and nothing of it is left.
        client.settimeout(REQUEST_TIMEOUT)
        answer = b""
        with contextlib.suppress(OSError):
            answer = client.recv(200)
        self.assertNotIn(b" 20", answer.partition(b"\r\n")[0])
        self.assertEqual(self.staged(), [])
        blob = self.root / "account-a" / "world-1" / "blobs" / hashlib.sha256(stored).hexdigest()
        self.assertEqual(blob.read_bytes(), stored)
        self.assertEqual(self.put(port, b"y" * 800000), 201)

    def test_a_second_process_never_touches_a_running_upload(self):
        _, port = self.start()
        client = self.begin_upload(port)
        # Windows refuses to delete the file of a running upload by itself. A staging file
        # nobody holds open shows on every system that the lock is what protects it.
        (self.staged()[0].parent / ORPHAN).write_bytes(b"x")
        running = sorted(self.staged())
        second, _, log = self.spawn()
        self.assertNotEqual(second.wait(timeout=30), 0)
        self.assertIn("Backup storage lock refused", log.read_text(errors="replace"))
        self.assertEqual(sorted(self.staged()), running)
        client.sendall(b"z" * 100000)
        # All 500000 bytes arrived; the digest in the path is wrong on purpose.
        self.assertIn(b" 400 ", client.recv(200))


if __name__ == "__main__":
    unittest.main()
