"""A restore on a disk that is really full keeps the old state and says so (T-436).

Linux only. The data folder lies on a small tmpfs: either the one CI mounted and named in
QUILTOR_TEST_SMALL_DISK, or one this test makes for itself in a user namespace. Runners that
forbid user namespaces need the variable; without either the test is skipped, and a skip is
no evidence. The server is the real one, spoken to over HTTP.
"""

from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

import _isolation  # noqa: F401

from tests.python.request_timeout import REQUEST_TIMEOUT

ROOT = Path(__file__).resolve().parents[2]
SMALL_DISK = "QUILTOR_TEST_SMALL_DISK"
SIZE_MB = 24


def scenario(disk: Path, *, fill: bool = True) -> dict[str, Any]:
    """Save OLD, keep a large version of it, save NEW, fill the disk, restore. Returns what happened."""

    data = disk / "data"
    scratch = Path(tempfile.mkdtemp(prefix="quiltor-full-disk-tmp-"))
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    env = {
        **os.environ,
        "QUILTOR_HOME": str(disk),
        "QUILTOR_DATA_DIR": str(data),
        "QUILTOR_CREDENTIAL_BACKEND": "memory",
        "PYTHONPATH": os.pathsep.join([str(ROOT / "src"), str(ROOT)]),
        # sqlite's and tempfile's scratch space stays off the full disk, and a start sweeps
        # restore folders in a temp of its own, not the machine's (F-473-2).
        "TMPDIR": str(scratch),
    }
    server = subprocess.Popen(
        [sys.executable, "apps/web/server.py", str(port), "--no-open"],
        cwd=ROOT,
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )

    def call(path: str, body: Any = None, method: str | None = None, etag: str | None = None):
        request = urllib.request.Request(
            f"http://127.0.0.1:{port}{path}",
            None if body is None else json.dumps(body).encode(),
            {"Content-Type": "application/json", **({"If-Match": etag} if etag else {})},
            method=method,
        )
        try:
            with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT) as answer:
                return answer.status, json.loads(answer.read() or b"{}"), answer.headers.get("ETag")
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read() or b"{}"), None

    def body() -> str:
        return call(f"/api/manuscript?world={world}")[1]["payload"]["chapters"][0]["body"]

    def write(text: str) -> int:
        _, document, etag = call(f"/api/manuscript?world={world}")
        document["payload"]["chapters"][0].update(title="Kapitel", body=text)
        document["revision"] = int("".join(c for c in etag or "" if c.isdigit()))
        return call(f"/api/manuscript?world={world}", document, "PUT", etag)[0]

    try:
        for _ in range(200):
            try:
                urllib.request.urlopen(f"http://127.0.0.1:{port}/api/version", timeout=2)
                break
            except OSError:
                time.sleep(0.1)
        world = call("/api/worlds/create", {"title": "Voll", "backupUrl": ""})[1]["world"]["id"]
        large = "ALT " + "x" * 3_000_000
        assert write(large) == 200
        assert call("/api/backup", {"worldId": world, "message": "v1", "push": False})[0] == 200
        version = call(f"/api/history?world={world}")[1]["commits"][0]["hash"]
        assert write("NEU") == 200
        # The safety version is made now, so the restore itself is what meets the full disk.
        assert call("/api/backup", {"worldId": world, "message": "v2", "push": False})[0] == 200
        ballast = disk / "ballast"
        if fill:
            with ballast.open("wb", buffering=0) as handle:
                try:
                    while True:
                        handle.write(b"\0" * 4096)
                except OSError:
                    pass
        status, answer, _ = call(f"/api/history/restore?world={world}", {"id": version})
        ballast.unlink(missing_ok=True)
        listed = [entry["id"] for entry in call("/api/worlds")[1]["worlds"]]
        result = {
            "status": status,
            "code": (answer.get("error") or {}).get("code"),
            "listed": world in listed,
            "body": body()[:4].strip() if world in listed else None,
        }
        # With room again the same restore works.
        result["again"] = call(f"/api/history/restore?world={world}", {"id": version})[0]
        result["bodyAfter"] = body()[:4].strip()
        return result
    finally:
        server.kill()
        server.wait()
        shutil.rmtree(scratch, ignore_errors=True)


class RestoreOnAFullDiskTests(unittest.TestCase):
    def test_the_old_state_survives_and_the_restore_works_once_there_is_room(self):
        if not os.environ.get(SMALL_DISK) and not Path("/proc/self/ns/user").exists():
            self.skipTest("a small tmpfs needs Linux")
        mounted = os.environ.get(SMALL_DISK)
        if mounted:
            result = scenario(Path(tempfile.mkdtemp(dir=mounted)))
        else:
            unshare = shutil.which("unshare")
            if (
                unshare is None
                or subprocess.run([unshare, "-rm", "true"], capture_output=True).returncode
            ):
                self.skipTest(f"no user namespaces here and {SMALL_DISK} is not set")
            with tempfile.TemporaryDirectory() as folder:
                inner = f'mount -t tmpfs -o size={SIZE_MB}m none "$1" && exec "$2" "$3" "$1"'
                done = subprocess.run(
                    [unshare, "-rm", "sh", "-c", inner, "sh", folder, sys.executable, __file__],
                    # As a script the file has only its own folder on the path.
                    env={
                        **os.environ,
                        "PYTHONPATH": os.pathsep.join(
                            [str(ROOT), *filter(None, [os.environ.get("PYTHONPATH")])]
                        ),
                    },
                    capture_output=True,
                    text=True,
                    timeout=300,
                )
            self.assertEqual(done.returncode, 0, done.stderr[-2000:])
            result = json.loads(done.stdout.strip().splitlines()[-1])
        self.assertGreaterEqual(result["status"], 400, result)
        self.assertTrue(result["code"], result)
        self.assertTrue(result["listed"], result)
        self.assertEqual(result["body"], "NEU", result)
        self.assertEqual((result["again"], result["bodyAfter"]), (200, "ALT"), result)


if __name__ == "__main__":
    if len(sys.argv) == 2 and not sys.argv[1].startswith("-"):
        print(json.dumps(scenario(Path(sys.argv[1]))))
    else:
        unittest.main()
