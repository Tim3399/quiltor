"""Build-profile, platform-port and adapter contracts."""

from __future__ import annotations

import ast
import base64
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from subprocess import CompletedProcess
from typing import cast
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.infrastructure.platform import directories, system
from quiltor.infrastructure.platform.adapters import credentials
from quiltor.infrastructure.platform.adapters.credentials import (
    LEFTOVER_AGE,
    WRITER,
    InMemoryCredentialVault,
    LinuxSecretServiceCredentialVault,
    RestrictedFileCredentialVault,
    WindowsDpapiCredentialVault,
    default_credential_vault,
)
from quiltor.infrastructure.platform.adapters.processes import NativeProcessSupervisor
from quiltor.infrastructure.platform.ports import CredentialVault, ProcessSupervisor
from quiltor.infrastructure.platform.ports.credentials import (
    CredentialVaultBroken,
    CredentialVaultError,
)
from quiltor.infrastructure.platform.runtime_target import (
    Architecture,
    DistributionChannel,
    HostKind,
    PlatformKind,
    ProcessRole,
    ReleaseChannel,
    current_profile,
    current_target,
    parse_profile,
    target_for_profile,
)
from tests.python.narrowing import present

REPO_ROOT = Path(__file__).resolve().parents[2]


def profile_document(**overrides):
    document = {
        "schemaVersion": 1,
        "id": "test-profile",
        "host": "desktop",
        "platform": "windows",
        "architecture": "x86_64",
        "distribution": "direct",
        "releaseChannel": "stable",
        "updateProvider": "direct",
        "constraints": {
            "sandboxed": False,
            "allowsCodeDownload": True,
            "allowsExternalProcess": True,
            "allowsSelfUpdate": True,
            "allowsArbitraryFileAccess": True,
            "allowsBackgroundExecution": True,
        },
    }
    document.update(overrides)
    return document


#: Another Quiltor process that stores again and again for two seconds, as a renewal does.
REWRITER = r"""
import sys, time
from pathlib import Path
from unittest.mock import MagicMock
from quiltor.infrastructure.platform.adapters import credentials

vault = getattr(credentials, sys.argv[1])(Path(sys.argv[2]), MagicMock())
if isinstance(vault, credentials.WindowsDpapiCredentialVault):
    vault._protect = vault._unprotect = lambda payload: payload
print("writing", flush=True)
end, count = time.monotonic() + 2.0, 0
while time.monotonic() < end:
    count += 1
    vault.write("service", "account", str(count))
"""

#: Opens the file without any sharing for half a second: no read, no replace meanwhile.
UNSHARED_HOLDER = r"""
import ctypes, sys, time
from ctypes import wintypes
kernel = ctypes.WinDLL("kernel32", use_last_error=True)
kernel.CreateFileW.restype = wintypes.HANDLE
kernel.CreateFileW.argtypes = (wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD,
    ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE)
kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
handle = kernel.CreateFileW(sys.argv[1], 0x80000000, 0, None, 3, 0x80, None)
assert handle != wintypes.HANDLE(-1).value, ctypes.get_last_error()
print("open", flush=True)
time.sleep(0.5)
kernel.CloseHandle(handle)
"""


class BuildProfileTests(unittest.TestCase):
    def test_an_explicit_profile_is_the_distribution_source_of_truth(self):
        document = profile_document(
            distribution="app-store",
            constraints={
                "sandboxed": True,
                "allowsCodeDownload": False,
                "allowsExternalProcess": False,
                "allowsSelfUpdate": False,
                "allowsArbitraryFileAccess": False,
                "allowsBackgroundExecution": False,
            },
        )
        with patch.dict(os.environ, {"QUILTOR_BUILD_PROFILE": json.dumps(document)}, clear=True):
            profile = current_profile()
        self.assertEqual(profile.distribution, DistributionChannel.APP_STORE)
        self.assertTrue(profile.constraints.sandboxed)
        self.assertFalse(profile.constraints.allows_external_process)
        self.assertFalse(profile.constraints.allows_background_execution)

    def test_a_profile_may_be_supplied_as_a_file(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "profile.json"
            path.write_text(json.dumps(profile_document()), encoding="utf-8")
            with patch.dict(os.environ, {"QUILTOR_BUILD_PROFILE": str(path)}, clear=True):
                self.assertEqual(current_profile().identifier, "test-profile")

    def test_auto_only_resolves_machine_fields_not_distribution_policy(self):
        document = profile_document(platform="auto", architecture="auto")
        with patch(
            "quiltor.infrastructure.platform.runtime_target.system.os_name", return_value="linux"
        ):
            with patch(
                "quiltor.infrastructure.platform.runtime_target.system.machine_arch",
                return_value="arm64",
            ):
                profile = parse_profile(document)
        self.assertEqual(profile.platform, PlatformKind.LINUX)
        self.assertEqual(profile.architecture, Architecture.ARM64)
        self.assertEqual(profile.distribution, DistributionChannel.DIRECT)
        self.assertEqual(profile.release_channel, ReleaseChannel.STABLE)

    def test_the_host_can_be_bound_by_the_composition_root(self):
        with patch.dict(
            os.environ,
            {
                "QUILTOR_BUILD_PROFILE": json.dumps(profile_document()),
                "QUILTOR_RUNTIME_HOST": "mcp",
            },
            clear=True,
        ):
            target = current_target()
            self.assertEqual(target.host, HostKind.DESKTOP)
            self.assertEqual(target.process_role, ProcessRole.MCP)
            self.assertEqual(target.release_channel, ReleaseChannel.STABLE)

    def test_portable_python_artifact_resolves_the_actual_machine_capabilities(self):
        profile = parse_profile(
            profile_document(
                host="python",
                platform="any",
                architecture="platform-independent",
                distribution="python-package",
            )
        )
        with (
            patch(
                "quiltor.infrastructure.platform.runtime_target.system.os_name",
                return_value="linux",
            ),
            patch(
                "quiltor.infrastructure.platform.runtime_target.system.machine_arch",
                return_value="arm64",
            ),
        ):
            target = target_for_profile(profile, frozen=False)
        self.assertEqual(target.platform, PlatformKind.LINUX)
        self.assertEqual(target.architecture, Architecture.ARM64)
        self.assertEqual(target.process_role, ProcessRole.SERVER)

    def test_self_hosted_web_profile_describes_a_server_process_not_a_browser(self):
        profile = parse_profile(
            profile_document(
                host="web",
                platform="linux",
                distribution="self-hosted",
            )
        )
        with patch.dict(os.environ, {}, clear=True):
            target = target_for_profile(profile, frozen=False)
        self.assertEqual(target.process_role, ProcessRole.SERVER)

    def test_source_profile_carries_release_and_background_policy(self):
        source = json.loads(
            (
                REPO_ROOT / "src/quiltor/infrastructure/platform/quiltor-build-profile.json"
            ).read_text(encoding="utf-8")
        )
        profile = parse_profile(source)
        self.assertEqual(profile.release_channel, ReleaseChannel.STABLE)
        self.assertTrue(profile.constraints.allows_background_execution)

    def test_missing_constraints_fail_loudly(self):
        document = profile_document(constraints={"sandboxed": False})
        with self.assertRaisesRegex(ValueError, "missing"):
            parse_profile(document)


class DirectoryTests(unittest.TestCase):
    def test_legacy_home_keeps_durable_paths_while_separating_kinds(self):
        root = Path("somewhere")
        resolved = directories.from_legacy_home(root)
        self.assertEqual(resolved.data, root.resolve() / "data")
        self.assertEqual(resolved.models, root.resolve() / "models")
        self.assertEqual(
            len(
                {
                    resolved.data,
                    resolved.config,
                    resolved.cache,
                    resolved.models,
                    resolved.logs,
                    resolved.temp,
                }
            ),
            6,
        )

    def test_data_override_changes_no_other_directory(self):
        with tempfile.TemporaryDirectory() as folder:
            root, data = Path(folder) / "home", Path(folder) / "world-data"
            with patch.dict(
                os.environ,
                {"QUILTOR_HOME": str(root), "QUILTOR_DATA_DIR": str(data)},
                clear=True,
            ):
                resolved = directories.current()
        self.assertEqual(resolved.data, data.resolve())
        self.assertEqual(resolved.models, root.resolve() / "models")


class CredentialVaultTests(unittest.TestCase):
    def test_adapters_satisfy_the_small_port(self):
        with tempfile.TemporaryDirectory() as folder:
            adapters = (
                InMemoryCredentialVault(),
                RestrictedFileCredentialVault(Path(folder) / "credentials.json"),
            )
            for adapter in adapters:
                with self.subTest(adapter=type(adapter).__name__):
                    self.assertIsInstance(adapter, CredentialVault)
                    adapter.write("service", "account", "secret")
                    self.assertEqual(adapter.read("service", "account"), "secret")
                    adapter.delete("service", "account")
                    self.assertIsNone(adapter.read("service", "account"))

    def test_a_read_error_is_not_an_empty_vault(self):
        """T-523: the next write would drop every other entry."""

        def same(payload: bytes) -> bytes:
            return payload

        for kind in (RestrictedFileCredentialVault, WindowsDpapiCredentialVault):
            with self.subTest(kind=kind.__name__), tempfile.TemporaryDirectory() as folder:
                vault = kind(Path(folder) / "vault")
                if isinstance(vault, WindowsDpapiCredentialVault):
                    self.enterContext(patch.object(vault, "_protect", side_effect=same))
                    self.enterContext(patch.object(vault, "_unprotect", side_effect=same))
                vault.write("service", "one", "secret")
                before = vault.path.read_bytes()
                held = PermissionError(13, "held")
                with (
                    patch.object(Path, "read_text", side_effect=held),
                    patch.object(Path, "read_bytes", side_effect=held),
                ):
                    for attempt in (
                        lambda vault=vault: vault.read("service", "one"),
                        lambda vault=vault: vault.write("service", "two", "other"),
                        lambda vault=vault: vault.delete("service", "one"),
                    ):
                        with self.assertRaises(PermissionError):
                            attempt()
                self.assertEqual(vault.path.read_bytes(), before)

    def test_the_file_backend_reports_a_file_put_aside(self):
        notify = MagicMock()
        with patch.dict(os.environ, {"QUILTOR_CREDENTIAL_BACKEND": "file"}):
            vault = default_credential_vault(notify)
        self.assertIs(cast(RestrictedFileCredentialVault, vault).on_set_aside, notify)

    def test_secret_tool_tells_a_failure_from_nothing_stored(self):
        vault = LinuxSecretServiceCredentialVault()
        run = "quiltor.infrastructure.platform.adapters.credentials.subprocess.run"
        with patch(run, return_value=CompletedProcess([], 1, "", "")):
            self.assertIsNone(vault.read("service", "account"))
            vault.delete("service", "account")
        with patch(run, return_value=CompletedProcess([], 1, "", "private detail")):
            for attempt in (vault.read, vault.delete):
                with self.assertRaises(CredentialVaultError) as caught:
                    attempt("service", "account")
                self.assertNotIn("private detail", str(caught.exception))

    def test_dpapi_file_adapter_persists_only_protected_payload(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "credentials.dpapi"
            vault = WindowsDpapiCredentialVault(path)

            def transform(payload: bytes) -> bytes:
                return bytes(byte ^ 0xA5 for byte in payload)

            with patch.object(vault, "_protect", side_effect=transform):
                with patch.object(vault, "_unprotect", side_effect=transform):
                    vault.write("service", "account", "not-on-disk")
                    self.assertNotIn(b"not-on-disk", path.read_bytes())
                    self.assertEqual(vault.read("service", "account"), "not-on-disk")

    @unittest.skipUnless(os.name == "nt", "DPAPI is a Windows platform service")
    def test_windows_vault_never_writes_the_cleartext_secret(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "credentials.dpapi"
            vault = WindowsDpapiCredentialVault(path)
            try:
                vault.write("service", "account", "not-on-disk")
            except CredentialVaultError as exc:
                self.skipTest(f"this Windows account has no available DPAPI profile: {exc}")
            self.assertNotIn(b"not-on-disk", path.read_bytes())
            self.assertEqual(vault.read("service", "account"), "not-on-disk")


class DpapiFileTests(unittest.TestCase):
    """What a write and a broken file do to the vault, in temporary folders and without DPAPI."""

    kind: type[RestrictedFileCredentialVault] = WindowsDpapiCredentialVault

    def _stored(self, content: bytes) -> bytes:
        """`content` as this kind of vault would have written it."""
        return base64.b64encode(content)

    def _vault(self, path: Path | None = None) -> RestrictedFileCredentialVault:
        if path is None:
            path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "vault"
        vault = self.kind(path, MagicMock())
        if isinstance(vault, WindowsDpapiCredentialVault):
            for name in ("_protect", "_unprotect"):
                self.enterContext(patch.object(vault, name, side_effect=lambda payload: payload))
        return vault

    def _broken_vault(self, content: bytes = b"not base64") -> RestrictedFileCredentialVault:
        vault = self._vault()
        vault.path.write_bytes(content)
        return vault

    def _files(self, vault: RestrictedFileCredentialVault) -> dict[str, bytes]:
        return {path.name: path.read_bytes() for path in vault.path.parent.iterdir()}

    def _aside(self, vault: RestrictedFileCredentialVault) -> list[Path]:
        return list(vault.path.parent.glob("vault.broken-*"))

    def test_a_broken_file_is_put_aside_only_for_a_new_entry(self):
        for content in (b"not base64", b"\xff", self._stored(b"no json"), self._stored(b"{}")):
            with self.subTest(content):
                vault = self._broken_vault(content)
                for attempt in (vault.read, vault.delete):
                    with self.assertRaises(CredentialVaultBroken):
                        attempt("service", "account")
                self.assertEqual(self._files(vault), {"vault": content})
                cast(MagicMock, vault.on_set_aside).assert_not_called()

                inode = vault.path.stat().st_ino
                vault.write("service", "account", "new")
                self.assertEqual(vault.read("service", "account"), "new")
                [kept] = self._aside(vault)
                self.assertEqual(set(self._files(vault)), {"vault", kept.name})
                # Renamed, not copied: so its access rights are the original's.
                self.assertEqual((kept.read_bytes(), kept.stat().st_ino), (content, inode))
                cast(MagicMock, vault.on_set_aside).assert_called_once_with()

    def test_a_refused_decryption_keeps_the_file_and_may_pass(self):
        vault = self._broken_vault()
        vault.path.unlink()
        vault.write("service", "account", "old")
        refused = CredentialVaultBroken("refused")
        with patch.object(vault, "_decode", side_effect=refused):
            with self.assertRaises(CredentialVaultBroken):
                vault.read("service", "account")
        self.assertEqual(vault.read("service", "account"), "old")

    def test_a_read_error_puts_nothing_aside(self):
        vault = self._broken_vault()
        with patch.object(Path, "read_bytes", side_effect=PermissionError(13, "held")):
            with self.assertRaises(PermissionError):
                vault.write("service", "account", "new")
        self.assertEqual(self._files(vault), {"vault": b"not base64"})

    def test_any_number_of_broken_files_is_kept_and_none_stops_a_write(self):
        vault = self._broken_vault()
        contents = {f"broken {number}".encode() for number in range(5)}
        for content in contents:
            vault.path.write_bytes(content)
            vault.write("service", "account", "new")
            self.assertEqual(vault.read("service", "account"), "new")
        self.assertEqual({path.read_bytes() for path in self._aside(vault)}, contents)
        self.assertEqual(len(self._files(vault)), 6)

    def test_a_failure_while_replacing_puts_the_broken_file_back(self):
        failure = OSError(28, "full")
        for step in ("encrypt", "stage", "name", "aside", "into place"):
            with self.subTest(step):
                vault = self._broken_vault()
                stop = {
                    "encrypt": lambda vault=vault: patch.object(
                        vault, "_encode", side_effect=CredentialVaultError("refused")
                    ),
                    "stage": lambda: patch.object(os, "fsync", side_effect=failure),
                    "name": lambda: patch.object(os, "replace", side_effect=failure),
                    "aside": lambda: patch.object(Path, "rename", side_effect=failure),
                    "into place": lambda: patch.object(Path, "replace", side_effect=failure),
                }[step]
                with stop(), self.assertRaises((OSError, CredentialVaultError)):
                    vault.write("service", "account", "new")
                self.assertEqual(self._files(vault), {"vault": b"not base64"})
                cast(MagicMock, vault.on_set_aside).assert_not_called()

    def test_a_crash_at_any_step_leaves_the_old_file_or_the_new_entry(self):
        class Crash(BaseException):
            """Not an Exception: nothing may tidy up after it, as after a power cut."""

        for step, owner, name, crashed in (
            ("before the new file is complete", os, "fsync", "old"),
            ("before the new file has its name", os, "replace", "old"),
            ("before the old one is aside", Path, "rename", "old"),
            ("between the two renames", Path, "replace", "new"),
        ):
            with self.subTest(step):
                vault = self._broken_vault()
                with patch.object(owner, name, side_effect=Crash), self.assertRaises(Crash):
                    vault.write("service", "account", "new")

                again = self._vault(vault.path)
                if crashed == "new":
                    self.assertFalse(vault.path.exists())
                    self.assertEqual(again.read("service", "account"), "new")
                    self.assertEqual(set(self._files(vault)), {"vault", self._aside(vault)[0].name})
                else:
                    with self.assertRaises(CredentialVaultBroken):
                        again.read("service", "account")
                    self.assertEqual(vault.path.read_bytes(), b"not base64")
                    again.write("service", "account", "new")
                    aside = self._aside(vault)[0].name
                    self.assertEqual(set(self._files(vault)), {"vault", aside})
                    # Nothing left over may come back once the entry is deleted.
                    again.delete("service", "account")
                    self.assertIsNone(again.read("service", "account"))
                    self.assertEqual(set(self._files(vault)), {self._aside(vault)[0].name})

    def test_a_leftover_new_file_does_not_bring_a_deleted_entry_back(self):
        vault = self._broken_vault()
        vault.path.unlink()
        vault.write("service", "account", "secret")
        vault.path.with_name("vault.new").write_bytes(vault.path.read_bytes())
        vault.delete("service", "account")
        self.assertIsNone(vault.read("service", "account"))

    def test_another_process_may_finish_the_replacement(self):
        vault = self._broken_vault()
        real = Path.replace

        def finished_elsewhere(path, target):
            real(path, target)
            raise FileNotFoundError(2, "gone")

        with patch.object(Path, "replace", finished_elsewhere):
            vault.write("service", "account", "new")
        self.assertEqual(vault.read("service", "account"), "new")
        self.assertEqual(set(self._files(vault)), {"vault", self._aside(vault)[0].name})

    def test_a_write_that_stops_leaves_the_old_entries(self):
        class Crash(BaseException):
            """Not an Exception: nothing may tidy up after it, as after a power cut."""

        real = Path.replace

        def stopped(path, target):
            # Only the new file: reading looks for a replacement to finish, by the same call.
            if path.suffix == ".tmp":
                raise Crash
            return real(path, target)

        for step, crash in (
            ("before the new file is complete", patch.object(os, "fsync", side_effect=Crash)),
            ("before it is in place", patch.object(Path, "replace", stopped)),
        ):
            for old in ("old", None):
                with self.subTest(step, old=old):
                    vault = self._vault()
                    if old:
                        vault.write("service", "account", old)
                    with crash, self.assertRaises(Crash):
                        vault.write("service", "account", "new")
                    # Something is left over, and nobody takes it for the vault.
                    self.assertTrue(set(self._files(vault)) - {"vault"})
                    again = self._vault(vault.path)
                    self.assertEqual(again.read("service", "account"), old)
                    again.write("service", "account", "newer")
                    self.assertEqual(set(self._files(vault)), {"vault"})
                    self.assertEqual(again.read("service", "account"), "newer")

    def test_a_write_that_fails_leaves_the_old_entries_and_nothing_else(self):
        for owner, name in ((os, "fsync"), (Path, "replace")):
            with self.subTest(name):
                vault = self._vault()
                vault.write("service", "account", "old")
                before = self._files(vault)
                with (
                    patch.object(owner, name, side_effect=PermissionError(13, "held")),
                    self.assertRaises(PermissionError),
                ):
                    vault.write("service", "account", "new")
                self.assertEqual(self._files(vault), before)

    def test_signing_out_leaves_no_unfinished_file(self):
        vault = self._vault()
        vault.write("service", "account", "old")
        vault.path.with_name(".vault.stopped.tmp").write_bytes(b"secret")
        vault.delete("service", "account")
        self.assertEqual(self._files(vault), {})

    def test_the_file_another_process_is_writing_stays(self):
        """T-529: taking it away made the other process's write fail and lose a renewal."""
        # Another writer, maybe with the same process id in another container (F-529-1).
        other = "w" + "0" * 16 if WRITER != "w" + "0" * 16 else "w" + "1" * 16
        for step in ("write", "delete"):
            with self.subTest(step):
                vault = self._vault()
                vault.write("service", "account", "old")
                writing = vault.path.with_name(f".vault.{other}.abc.tmp")
                stopped = vault.path.with_name(f".vault.{other}.def.tmp")
                own = vault.path.with_name(f".vault.{WRITER}.ghi.tmp")
                for leftover in (writing, stopped, own):
                    leftover.write_bytes(b"secret")
                long_ago = time.time() - LEFTOVER_AGE - 1
                os.utime(stopped, (long_ago, long_ago))
                if step == "write":
                    vault.write("service", "account", "new")
                else:
                    vault.delete("service", "account")
                self.assertTrue(writing.exists(), "the file another process is writing")
                self.assertFalse(stopped.exists(), "what a stopped process left long ago")
                self.assertFalse(own.exists(), "what this process left")

    def test_a_file_taken_away_by_another_cleanup_is_written_again(self):
        """Another process took it for a stopped write: after a clock jump, or an older
        version that knows no writer marks (T-529)."""
        vault = self._vault()
        vault.write("service", "account", "old")
        real = Path.replace
        taken = []

        def taken_away_once(path, target):
            if path.suffix == ".tmp" and not taken:
                taken.append(path)
                path.unlink()
            return real(path, target)

        with patch.object(Path, "replace", taken_away_once):
            vault.write("service", "account", "new")
        self.assertEqual(len(taken), 1)
        self.assertEqual(vault.read("service", "account"), "new")
        self.assertEqual(set(self._files(vault)), {"vault"})

    @staticmethod
    def _held(name: str = "replace", path: object = None) -> PermissionError:
        """What Windows raises while another process has the file open (F-529-4).

        A replace carries WinError 5. A read carries only errno 13 and the file's name, as a
        file without rights does; there the system is asked who refuses.
        """
        if name == "read_bytes":
            return PermissionError(13, "Permission denied", str(path))
        error = PermissionError(13, "Access is denied", None, 5)
        if getattr(error, "winerror", None) != 5:
            setattr(error, "winerror", 5)  # noqa: B010  # not set on POSIX
        return error

    def test_a_vault_file_another_process_has_open_is_read_and_written_a_moment_later(self):
        for name in ("read_bytes", "replace"):
            with self.subTest(name):
                vault = self._vault()
                vault.write("service", "account", "old")
                real, refused = getattr(Path, name), []

                def held_twice(path, *args, real=real, refused=refused, name=name):
                    the_vault = path.name == "vault" or path.suffix == ".tmp"
                    if the_vault and len(refused) < 2:
                        refused.append(path)
                        raise self._held(name, path)
                    return real(path, *args)

                with (
                    patch.object(Path, name, held_twice),
                    patch.object(credentials.system, "who_refuses", return_value="holder"),
                ):
                    vault.write("service", "account", "new")
                self.assertEqual(len(refused), 2)
                self.assertEqual(vault.read("service", "account"), "new")

    def test_a_vault_file_this_user_may_not_read_is_an_error_at_once(self):
        vault = self._vault()
        vault.write("service", "account", "old")
        refused = self._held("read_bytes", vault.path)
        with (
            patch.object(Path, "read_bytes", side_effect=refused) as read,
            patch.object(credentials.system, "who_refuses", return_value="rights"),
            self.assertRaises(PermissionError),
        ):
            vault.read("service", "account")
        self.assertEqual(read.call_count, 1, "no rights is no reason to wait")

    @unittest.skipUnless(system.os_name() == "windows", "only Windows refuses a held file")
    def test_a_vault_file_another_quiltor_keeps_writing_is_always_read(self):
        """F-529-10: while another process replaces the file, a read is refused, and by the
        time the system is asked, nobody holds it any more."""
        vault = self._vault()
        vault.write("service", "account", "0")
        writer = subprocess.Popen(
            [sys.executable, "-c", REWRITER, type(vault).__name__, str(vault.path)],
            stdout=subprocess.PIPE,
            text=True,
            env={**os.environ, "PYTHONPATH": str(Path(credentials.__file__).parents[4])},
        )
        self.addCleanup(present(writer.stdout).close)
        self.addCleanup(writer.wait, 30)
        self.assertEqual(present(writer.stdout).readline().strip(), "writing")
        reads = 0
        while writer.poll() is None:
            self.assertIsNotNone(vault.read("service", "account"))
            reads += 1
            # A moment between reads, as between two requests: reading without a pause would
            # leave the writer no moment to replace the file, which no person causes.
            time.sleep(0.002)
        self.assertEqual(writer.returncode, 0)
        self.assertGreater(reads, 50, "read while the other one wrote")

    @unittest.skipUnless(system.os_name() == "windows", "only Windows refuses a held file")
    def test_a_vault_file_another_process_holds_unshared_is_read_after_it(self):
        """A real foreign handle without sharing, as an editor or a scanner keeps it."""
        vault = self._vault()
        vault.write("service", "account", "old")
        holder = subprocess.Popen(
            [sys.executable, "-c", UNSHARED_HOLDER, str(vault.path)],
            stdout=subprocess.PIPE,
            text=True,
        )
        self.addCleanup(present(holder.stdout).close)
        self.addCleanup(holder.wait, 10)
        self.assertEqual(present(holder.stdout).readline().strip(), "open")
        self.assertEqual(vault.read("service", "account"), "old")
        vault.write("service", "account", "new")
        self.assertEqual(vault.read("service", "account"), "new")

    def test_a_vault_file_held_too_long_is_an_error_not_empty_and_not_stored(self):
        for name in ("read_bytes", "replace"):
            with self.subTest(name):
                vault = self._vault()
                vault.write("service", "account", "old")
                before = self._files(vault)
                with (
                    patch.object(credentials, "HELD_RETRY_DELAYS", (0.01,)),
                    patch.object(Path, name, side_effect=self._held(name, vault.path)),
                    patch.object(credentials.system, "who_refuses", return_value="holder"),
                    self.assertRaises(PermissionError),
                ):
                    vault.write("service", "account", "new")
                self.assertEqual(self._files(vault), before)
                self.assertEqual(vault.read("service", "account"), "old")

    @unittest.skipUnless(system.os_name() == "windows", "only Windows refuses a held file")
    def test_a_vault_file_another_process_reads_is_written_after_it(self):
        """A real second process holds the file open for reading, as Windows sees it."""
        vault = self._vault()
        vault.write("service", "account", "old")
        holder = subprocess.Popen(
            [
                sys.executable,
                "-c",
                "import sys, time\n"
                "with open(sys.argv[1], 'rb') as held:\n"
                "    print('open', flush=True)\n"
                "    time.sleep(0.5)\n",
                str(vault.path),
            ],
            stdout=subprocess.PIPE,
            text=True,
        )
        self.addCleanup(present(holder.stdout).close)
        self.addCleanup(holder.wait, 10)
        self.assertEqual(present(holder.stdout).readline().strip(), "open")
        vault.write("service", "account", "new")
        self.assertEqual(vault.read("service", "account"), "new")

    def test_every_file_is_created_for_its_owner_only(self):
        """Seen at the call, so it is checked on Windows as well."""
        vault = self._vault()
        real, created = os.open, []

        def opened(path, flags, mode=0o777, **kwargs):
            if flags & os.O_CREAT:
                created.append((bool(flags & os.O_EXCL), mode))
            return real(path, flags, mode, **kwargs)

        with patch.object(os, "open", opened):
            vault.write("service", "account", "first")
            vault.path.write_bytes(b"broken")
            vault.write("service", "account", "second")
        self.assertEqual(created, [(True, 0o600)] * 2)


class PlainFileTests(DpapiFileTests):
    kind = RestrictedFileCredentialVault

    def _stored(self, content: bytes) -> bytes:
        return content


class ProcessSupervisorTests(unittest.TestCase):
    def test_spawn_applies_os_flags_and_binds_lifetime_once(self):
        adapter = NativeProcessSupervisor()
        process = MagicMock()
        with patch(
            "quiltor.infrastructure.platform.adapters.processes.subprocess.Popen",
            return_value=process,
        ) as popen:
            with patch(
                "quiltor.infrastructure.platform.adapters.processes.system.spawn_flags",
                return_value=17,
            ):
                with patch(
                    "quiltor.infrastructure.platform.adapters.processes.system.bind_child_lifetime"
                ) as bind:
                    returned = adapter.spawn(["tool", "--flag"], text=True)
        self.assertIsInstance(adapter, ProcessSupervisor)
        self.assertIs(returned, process)
        self.assertEqual(popen.call_args.kwargs["creationflags"], 17)
        bind.assert_called_once_with(process)


class DependencyBoundaryTests(unittest.TestCase):
    def test_product_code_has_no_legacy_namespace_imports(self):
        offenders = []
        sources = (REPO_ROOT / "src" / "quiltor").rglob("*.py")
        for path in sources:
            tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
            for node in ast.walk(tree):
                names = []
                if isinstance(node, ast.Import):
                    names = [alias.name for alias in node.names]
                elif isinstance(node, ast.ImportFrom) and node.module:
                    names = [node.module]
                for name in names:
                    # Only Import and ImportFrom nodes produce names above.
                    line = cast(ast.stmt, node).lineno
                    if name == "backend" or name.startswith("backend."):
                        offenders.append(f"{path.relative_to(REPO_ROOT)}:{line} {name}")
                    if name == "hosts" or name.startswith("hosts."):
                        offenders.append(f"{path.relative_to(REPO_ROOT)}:{line} {name}")
        self.assertEqual(offenders, [])


if __name__ == "__main__":
    unittest.main()
