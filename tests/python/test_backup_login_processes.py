"""Two Quiltor processes on one machine share one credential store (T-529).

The desktop app, the local server and the CLI each keep their own copy of the stored logins.
Each process here is a real one with a login runtime of its own, on one file vault in a
temporary folder, against the fake issuer, which hands out a new refresh token with every
renewal and refuses the spent one, as real providers do. Nothing here prints a token.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.application.backups import BackupGatewayError
from quiltor.application.backups.types import LoginStatus
from quiltor.infrastructure.backup import login
from quiltor.infrastructure.backup.login import BackupLoginRuntime
from quiltor.infrastructure.platform import system
from quiltor.infrastructure.platform.adapters import process_locks as lock_adapter
from quiltor.infrastructure.platform.adapters.credentials import RestrictedFileCredentialVault
from quiltor.infrastructure.platform.ports.process_locks import LockState, ReportUnavailable
from tests.python.fake_issuer import FakeIssuer
from tests.python.narrowing import present
from tests.python.test_backup_login import REDIRECT, FakeBackupEndpoint

SOURCES = Path(__file__).resolve().parents[2] / "src"

# One login runtime per process, driven line by line over stdin. It answers with what a
# person would see, never with a token.
WORKER = r"""
import json, sys
from pathlib import Path
from quiltor.infrastructure.backup.login import BackupLoginRuntime
from quiltor.infrastructure.platform.adapters.credentials import RestrictedFileCredentialVault

data = Path(sys.argv[1])
runtime = BackupLoginRuntime(
    vault=RestrictedFileCredentialVault(data / "vault.json"),
    data_directory=data,
    allow_insecure_loopback=True,
    change_marker=Path(sys.argv[2]),
    login_lock=data / "backup-login.lock",
)
if sys.argv[3] == "frozen":
    runtime._changed = lambda: None
for line in sys.stdin:
    command = json.loads(line)
    try:
        if command["op"] == "begin":
            answer = runtime.begin(command["base"], command["redirect"])
        elif command["op"] == "complete":
            done = runtime.complete(command["code"], command["state"], command["redirect"])
            answer = bool(done["signedIn"])
        elif command["op"] == "sign out":
            runtime.sign_out(command["base"])
            answer = None
        elif command["op"] == "token":
            answer = "token" if runtime.access_token(command["base"]) else "signed out"
        else:
            answer = runtime.status(command["base"])["signedIn"]
    except Exception as error:
        answer = "error " + type(error).__name__
    print(json.dumps(answer), flush=True)
"""


#: How long a test waits for a helper process to answer: a hang ends as a failure.
ANSWER_WAIT = 90.0


def _line(process: subprocess.Popen[str], wait: float) -> str:
    """The next line `process` writes, or the process killed and a failure after `wait`."""
    got: list[str] = []
    reader = threading.Thread(target=lambda: got.append(present(process.stdout).readline()))
    reader.daemon = True
    reader.start()
    reader.join(wait)
    if not got:
        process.kill()
        raise AssertionError("A helper process did not answer in time.")
    return got[0]


class Process:
    def __init__(self, data: Path, marker: Path, frozen: str = "") -> None:
        self._process = subprocess.Popen(
            [sys.executable, "-c", WORKER, str(data), str(marker), frozen],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
            env={**os.environ, "PYTHONPATH": str(SOURCES)},
        )

    def __call__(self, **command: Any) -> Any:
        assert self._process.stdin and self._process.stdout
        self._process.stdin.write(json.dumps(command) + "\n")
        self._process.stdin.flush()
        return json.loads(_line(self._process, ANSWER_WAIT))

    def close(self) -> None:
        assert self._process.stdin
        self._process.stdin.close()
        self._process.wait(timeout=10)


def _marker(data: Path, written: bool | str) -> Path:
    """Where a process notes that it changed the store. Unwritable when `written` is False:
    beneath a file, as for a read-only config folder. Each of the other protections has to
    hold without it (T-529)."""
    if written == "frozen":
        # There, but nobody changes it: as when one process cannot replace it. What a process
        # remembers then looks current, and every other protection has to hold (T-529).
        (data / "changed").write_text("0")
        return data / "changed"
    if written:
        return data / "changed"
    (data / "not-a-folder").write_text("")
    return data / "not-a-folder" / "changed"


class NoLocks:
    """Locks as on a folder where they do not work: never held, never waited for."""

    @contextmanager
    def hold(
        self, lock_file: Path, key: int, *, timeout: float, shared: bool = False
    ) -> Iterator[LockState]:
        yield "unavailable"

    def report_unavailable_to(self, report: ReportUnavailable) -> None:
        pass


class TwoProcessesTests(unittest.TestCase):
    marker_written: bool | str = True

    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.data = Path(temp.name)
        self.marker = _marker(self.data, self.marker_written)
        self.issuer = FakeIssuer().start()
        self.addCleanup(self.issuer.stop)
        self.endpoints = [FakeBackupEndpoint(self.issuer.url) for _ in range(2)]
        for endpoint in self.endpoints:
            self.addCleanup(endpoint.stop)
        self.bases = [endpoint.url for endpoint in self.endpoints]

    def _process(self) -> Process:
        process = Process(
            self.data, self.marker, "frozen" if self.marker_written == "frozen" else "-"
        )
        self.addCleanup(process.close)
        return process

    def _login(self, process: Process, base: str) -> None:
        url = process(op="begin", base=base, redirect=REDIRECT)
        code, state = self.issuer.authorize(url)
        self.assertTrue(process(op="complete", code=code, state=state, redirect=REDIRECT))

    def _signed_in_for_a_new_process(self) -> list[bool]:
        fresh = Process(
            self.data, self.marker, "frozen" if self.marker_written == "frozen" else "-"
        )
        try:
            return [fresh(op="status", base=base) for base in self.bases]
        finally:
            fresh.close()

    def test_a_renewal_in_one_process_does_not_sign_the_other_out(self) -> None:
        """The other one still remembers the spent refresh token."""
        first, second = self._process(), self._process()
        self.issuer.access_ttl = 0  # every token is expired the moment it is issued
        self._login(first, self.bases[0])
        self.assertTrue(second(op="status", base=self.bases[0]))

        self.assertEqual(second(op="token", base=self.bases[0]), "token")
        self.assertEqual(first(op="token", base=self.bases[0]), "token")

        self.assertEqual(self._signed_in_for_a_new_process(), [True, False])

    def test_a_login_renewed_elsewhere_is_taken_without_asking_the_issuer(self) -> None:
        first, second = self._process(), self._process()
        self.issuer.access_ttl = 0
        self._login(first, self.bases[0])
        self.issuer.access_ttl = 300
        self.assertEqual(second(op="token", base=self.bases[0]), "token")

        grants = self.issuer.token_grants
        self.assertEqual(first(op="token", base=self.bases[0]), "token")
        self.assertEqual(self.issuer.token_grants, grants, "the renewed login is still good")

    def test_a_sign_out_in_one_process_is_seen_by_the_other_at_once(self) -> None:
        """Signed out means nothing goes to the cloud any more, from any process (F-529-2)."""
        if self.marker_written == "frozen":
            self.skipTest("seen only through a marker that changes")
        first, second = self._process(), self._process()
        self._login(first, self.bases[0])
        self.assertTrue(second(op="status", base=self.bases[0]))
        self.assertEqual(second(op="token", base=self.bases[0]), "token")

        first(op="sign out", base=self.bases[0])

        self.assertFalse(second(op="status", base=self.bases[0]))
        self.assertEqual(second(op="token", base=self.bases[0]), "signed out")

    def test_two_processes_renewing_at_the_same_moment_both_stay_signed_in(self) -> None:
        """The lock lets one renew; the other takes what it stored (T-529, test 5)."""
        first, second = self._process(), self._process()
        for round_ in range(5):
            with self.subTest(round=round_):
                self.issuer.access_ttl = 0
                self._login(first, self.bases[0])
                self.issuer.access_ttl = 300
                answers: dict[str, str] = {}
                start = threading.Barrier(2, timeout=ANSWER_WAIT)

                def renew(name: str, process: Process, start=start, answers=answers) -> None:
                    start.wait()
                    answers[name] = process(op="token", base=self.bases[0])

                workers = [
                    threading.Thread(target=renew, args=(name, process))
                    for name, process in (("first", first), ("second", second))
                ]
                for worker in workers:
                    worker.start()
                for worker in workers:
                    worker.join(2 * ANSWER_WAIT)

                self.assertEqual(answers, {"first": "token", "second": "token"})
                self.assertEqual(self._signed_in_for_a_new_process()[0], True)

    def test_two_processes_signing_in_at_two_servers_keep_both(self) -> None:
        first, second = self._process(), self._process()
        # Both have read the store before either signs in.
        self.assertFalse(first(op="status", base=self.bases[0]))
        self.assertFalse(second(op="status", base=self.bases[1]))

        self._login(first, self.bases[0])
        self._login(second, self.bases[1])

        self.assertEqual(self._signed_in_for_a_new_process(), [True, True])


class RenewedElsewhereTests(unittest.TestCase):
    marker_written: bool | str = True

    """The issuer refuses a renewal because another process renewed first (T-529).

    Two runtimes in one process stand for two processes: each has its own copy of the store,
    as a process has. Only here can the other renewal land exactly between reading the store
    and asking the issuer.
    """

    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        data = Path(temp.name)
        marker = _marker(data, self.marker_written)
        self.issuer = FakeIssuer().start()
        self.addCleanup(self.issuer.stop)
        endpoint = FakeBackupEndpoint(self.issuer.url)
        self.addCleanup(endpoint.stop)
        self.base = endpoint.url

        def runtime() -> BackupLoginRuntime:
            made = BackupLoginRuntime(
                vault=RestrictedFileCredentialVault(data / "vault.json"),
                data_directory=data,
                allow_insecure_loopback=True,
                change_marker=marker,
                # Two runtimes in one thread stand for two processes. They take turns on the
                # lock only across processes, so here it is as where locks do not work: the
                # fresh reads have to hold on their own (T-529).
                process_locks=NoLocks(),
            )
            self.addCleanup(made.close)
            return made

        self.first, self.second = runtime(), runtime()
        if self.marker_written == "frozen":
            for made in (self.first, self.second):
                made._changed = lambda: None  # type: ignore[method-assign]

    def _needs_the_marker(self) -> None:
        if self.marker_written == "frozen":
            self.skipTest("seen only through a marker that changes")

    def test_a_refusal_after_a_renewal_elsewhere_keeps_that_renewal(self) -> None:
        self.issuer.access_ttl = 0
        code, state = self.issuer.authorize(self.first.begin(self.base, REDIRECT))
        self.first.complete(code, state, REDIRECT)
        self.second.status(self.base)
        self.issuer.access_ttl = 300

        refresh = self.first._refresh

        def renewed_elsewhere_first(record: dict[str, Any]) -> dict[str, Any] | None:
            # The other process renews and stores before this one reaches the issuer.
            self.assertTrue(self.second.access_token(self.base))
            return refresh(record)

        self.first._refresh = renewed_elsewhere_first  # type: ignore[method-assign]
        token = self.first.access_token(self.base)

        self.assertTrue(token, "the login renewed elsewhere is taken, not signed out")
        self.assertTrue(self.issuer.tokens[token]["active"])
        self.assertTrue(self.second.status(self.base)["signedIn"])

    def _expired_login(self) -> None:
        self.issuer.access_ttl = 0
        code, state = self.issuer.authorize(self.first.begin(self.base, REDIRECT))
        self.first.complete(code, state, REDIRECT)
        self.second.status(self.base)
        self.issuer.access_ttl = 300

    def test_a_refusal_waits_for_the_renewal_the_other_process_is_storing(self) -> None:
        """Refused, and the vault still holds the refused login: the other process has
        renewed and stores it a moment later (T-529)."""
        self._expired_login()
        spent = threading.Event()
        refresh_there = self.second._refresh

        def renew_then_store_late(record: dict[str, Any]) -> dict[str, Any] | None:
            renewed = refresh_there(record)
            spent.set()
            time.sleep(0.4)  # stored well within SIGN_OUT_GRACE
            return renewed

        self.second._refresh = renew_then_store_late  # type: ignore[method-assign]
        elsewhere = threading.Thread(target=self.second.access_token, args=(self.base,))
        refresh_here = self.first._refresh

        def refused_after_the_other(record: dict[str, Any]) -> dict[str, Any] | None:
            elsewhere.start()
            self.assertTrue(spent.wait(10))
            return refresh_here(record)

        self.first._refresh = refused_after_the_other  # type: ignore[method-assign]
        token = self.first.access_token(self.base)
        elsewhere.join(10)

        self.assertTrue(token, "the renewal stored during the pause is taken")
        self.assertTrue(self.second.status(self.base)["signedIn"])
        self.assertTrue(self.first.status(self.base)["signedIn"])

    def test_a_login_stored_elsewhere_after_a_sign_out_here_counts_here(self) -> None:
        """Signed out here, then another process signs in: this one sees it (F-529-2)."""
        self._needs_the_marker()
        code, state = self.issuer.authorize(self.first.begin(self.base, REDIRECT))
        self.first.complete(code, state, REDIRECT)
        self.first.sign_out(self.base)
        self.assertFalse(self.first.status(self.base)["signedIn"])

        code, state = self.issuer.authorize(self.second.begin(self.base, REDIRECT))
        self.second.complete(code, state, REDIRECT)

        self.assertTrue(self.first.status(self.base)["signedIn"])

    def test_an_older_unstored_renewal_does_not_overwrite_a_newer_one(self) -> None:
        """F-529-3: what this process could not store is not newer than what another stored."""
        code, state = self.issuer.authorize(self.first.begin(self.base, REDIRECT))
        self.first.complete(code, state, REDIRECT)
        stale = dict(self.first._fresh()["endpoints"][self.base], expires_at=1)
        self.first._unstored[self.base] = stale
        code, state = self.issuer.authorize(self.second.begin(self.base, REDIRECT))
        self.second.complete(code, state, REDIRECT)
        newer = self.second._fresh()["endpoints"][self.base]

        self.first._save(self.first._fresh())

        self.assertEqual(self.second._fresh()["endpoints"][self.base], newer)

    def test_a_refused_login_is_removed_only_while_it_is_what_is_stored(self) -> None:
        """Between the last read and the removal another process renewed it (T-529)."""
        self._expired_login()
        refused = dict(self.first._fresh()["endpoints"][self.base])
        self.assertTrue(self.second.access_token(self.base))

        self.first._sign_out(self.base, only=refused)

        self.assertTrue(self.second._fresh()["endpoints"].get(self.base))

    def test_a_write_elsewhere_right_after_this_one_is_not_missed(self) -> None:
        """Another process writes between this write and its marker (F-529-5)."""
        self._needs_the_marker()
        code, state = self.issuer.authorize(self.first.begin(self.base, REDIRECT))
        self.first.complete(code, state, REDIRECT)
        write = self.first._write

        def and_then_elsewhere(data: dict[str, Any]) -> None:
            write(data)
            self.second.sign_out(self.base)

        self.first._write = and_then_elsewhere  # type: ignore[method-assign]
        self.first._save(self.first._fresh())
        self.first._write = write  # type: ignore[method-assign]

        self.assertFalse(self.first.status(self.base)["signedIn"])


HOLDER = r"""
import sys
from pathlib import Path
from quiltor.infrastructure.platform import system

with system.process_locks().hold(Path(sys.argv[1]), 0, timeout=10) as state:
    print(state, flush=True)
    sys.stdin.readline()
"""


#: Tries the logins' lock once, from another process: "free" or "busy".
PROBE = r"""
import sys
from pathlib import Path
from quiltor.infrastructure.platform import system
from quiltor.infrastructure.platform.ports import ProcessLockTimeout

try:
    with system.process_locks().hold(Path(sys.argv[1]), 0, timeout=0):
        print("free", flush=True)
except ProcessLockTimeout:
    print("busy", flush=True)
"""


class HeldLockTests(unittest.TestCase):
    """Another process holds the logins' lock: a real one, the system's lock (T-529)."""

    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        # A table of its own, as a fresh process has. The adapter keeps every lock file open
        # for the life of the process (F-536-1): closed before the folder goes (Windows).
        self.locks = lock_adapter.ByteRangeLocks(system.process_locks()._ranges)
        self.addCleanup(self.locks.close_for_tests)
        self.data = Path(temp.name)
        self.lock_file = self.data / "backup-login.lock"
        self.issuer = FakeIssuer().start()
        self.addCleanup(self.issuer.stop)
        endpoint = FakeBackupEndpoint(self.issuer.url)
        self.addCleanup(endpoint.stop)
        self.base = endpoint.url
        self.events: list[str] = []
        self.enterContext(patch.object(login, "LOGIN_LOCK_WAIT", 0.3))
        self.runtime = self._runtime()

    def _runtime(self) -> BackupLoginRuntime:
        made = BackupLoginRuntime(
            vault=RestrictedFileCredentialVault(self.data / "vault.json"),
            data_directory=self.data,
            allow_insecure_loopback=True,
            change_marker=self.data / "changed",
            login_lock=self.lock_file,
            process_locks=self.locks,
            report=self.events.append,
        )
        self.addCleanup(made.close)
        return made

    def _held(self) -> subprocess.Popen[str]:
        holder = subprocess.Popen(
            [sys.executable, "-c", HOLDER, str(self.lock_file)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        )
        self.addCleanup(self._release, holder)
        self.assertEqual(_line(holder, ANSWER_WAIT).strip(), "held")
        return holder

    @staticmethod
    def _release(holder: subprocess.Popen[str]) -> None:
        if holder.poll() is None:
            present(holder.stdin).write("\n")
            present(holder.stdin).flush()
            try:
                holder.wait(10)
            except subprocess.TimeoutExpired:
                holder.kill()
        for stream in (holder.stdin, holder.stdout):
            if stream is not None:
                stream.close()

    def _sign_in(self, runtime: BackupLoginRuntime) -> LoginStatus:
        code, state = self.issuer.authorize(runtime.begin(self.base, REDIRECT))
        return runtime.complete(code, state, REDIRECT)

    def _probe(self) -> str:
        """How the lock looks to another process right now."""
        done = subprocess.run(
            [sys.executable, "-c", PROBE, str(self.lock_file)],
            capture_output=True,
            text=True,
            timeout=ANSWER_WAIT,
            check=True,
        )
        return done.stdout.strip()

    def test_a_renewal_holds_the_logins_while_it_asks_the_issuer(self) -> None:
        """F-529-7: not taken and given back before the renewal, held through it."""
        self.issuer.access_ttl = 0
        self._sign_in(self.runtime)
        self.issuer.access_ttl = 300
        seen: list[str] = []
        refresh = self.runtime._refresh

        def asking(record: dict[str, Any]) -> dict[str, Any] | None:
            seen.append(self._probe())
            return refresh(record)

        self.runtime._refresh = asking  # type: ignore[method-assign]
        self.assertTrue(self.runtime.access_token(self.base))
        self.assertEqual(seen, ["busy"])
        self.assertEqual(self._probe(), "free", "given back afterwards")

    def test_a_sign_out_holds_the_logins_while_it_removes_the_login(self) -> None:
        """F-529-7: the removal itself runs under the lock."""
        self._sign_in(self.runtime)
        seen: list[str] = []
        remove = self.runtime._sign_out

        def removing(base: str, *, only: dict[str, Any] | None = None) -> None:
            seen.append(self._probe())
            remove(base, only=only)

        self.runtime._sign_out = removing  # type: ignore[method-assign]
        self.runtime.sign_out(self.base)
        self.assertEqual(seen, ["busy"])
        self.assertFalse(self._runtime().status(self.base)["signedIn"])

    def test_a_renewal_while_another_process_holds_the_logins_is_busy_not_signed_out(self) -> None:
        self.issuer.access_ttl = 0
        self._sign_in(self.runtime)
        self.issuer.access_ttl = 300
        grants = self.issuer.token_grants
        self._held()

        with self.assertRaises(BackupGatewayError) as busy:
            self.runtime.access_token(self.base)

        self.assertTrue(busy.exception.retryable)
        self.assertEqual(self.issuer.token_grants, grants, "the issuer is not asked meanwhile")
        self.assertEqual(self.events, ["backup.login_busy"])
        self.assertTrue(self._runtime().status(self.base)["signedIn"])

    def test_a_sign_out_while_another_process_holds_the_logins_is_busy(self) -> None:
        self._sign_in(self.runtime)
        self._held()

        with self.assertRaises(BackupGatewayError):
            self.runtime.sign_out(self.base)

        self.assertTrue(self._runtime().status(self.base)["signedIn"])

    def test_a_login_made_while_the_logins_are_held_is_stored_with_the_next_request(self) -> None:
        holder = self._held()

        done = self._sign_in(self.runtime)

        self.assertTrue(done["signedIn"], "the login counts at once, in this process")
        self.assertEqual(self.events, ["backup.login_not_stored_yet"])
        self._release(holder)
        self.assertFalse(self._runtime().status(self.base)["signedIn"], "not stored yet")
        self.assertTrue(self.runtime.access_token(self.base))
        self.assertTrue(self._runtime().status(self.base)["signedIn"])

    def test_a_login_not_stored_yet_is_stored_when_the_process_ends(self) -> None:
        holder = self._held()
        self._sign_in(self.runtime)
        self._release(holder)

        self.runtime.close()

        self.assertTrue(self._runtime().status(self.base)["signedIn"])


class TwoProcessesWithoutMarkerTests(TwoProcessesTests):
    marker_written = False


class RenewedElsewhereWithoutMarkerTests(RenewedElsewhereTests):
    marker_written = False


class TwoProcessesWithFrozenMarkerTests(TwoProcessesTests):
    marker_written = "frozen"


class RenewedElsewhereWithFrozenMarkerTests(RenewedElsewhereTests):
    marker_written = "frozen"


if __name__ == "__main__":
    unittest.main()
