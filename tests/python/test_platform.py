"""Build-profile, platform-port and adapter contracts."""

from __future__ import annotations

import ast
import base64
import json
import os
import tempfile
import unittest
from pathlib import Path
from subprocess import CompletedProcess
from typing import cast
from unittest.mock import MagicMock, patch

from quiltor.infrastructure.platform import directories
from quiltor.infrastructure.platform.adapters.credentials import (
    InMemoryCredentialVault,
    LinuxSecretServiceCredentialVault,
    RestrictedFileCredentialVault,
    WindowsDpapiCredentialVault,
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

    def _broken_vault(self, content: bytes = b"not base64") -> WindowsDpapiCredentialVault:
        """A DPAPI vault in a temporary folder whose file is broken; no real DPAPI involved."""
        folder = self.enterContext(tempfile.TemporaryDirectory())
        vault = WindowsDpapiCredentialVault(Path(folder) / "vault", MagicMock())
        self.enterContext(patch.object(vault, "_protect", side_effect=lambda payload: payload))
        self.enterContext(patch.object(vault, "_unprotect", side_effect=lambda payload: payload))
        vault.path.write_bytes(content)
        return vault

    def _files(self, vault: WindowsDpapiCredentialVault) -> dict[str, bytes]:
        return {path.name: path.read_bytes() for path in vault.path.parent.iterdir()}

    def test_a_broken_dpapi_file_is_put_aside_only_for_a_new_entry(self):
        for content in (b"not base64", base64.b64encode(b"no json"), base64.b64encode(b"{}")):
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
                self.assertEqual(set(self._files(vault)), {"vault", "vault.broken-1"})
                kept = vault.path.with_name("vault.broken-1")
                # Renamed, not copied: so its access rights are the original's.
                self.assertEqual((kept.read_bytes(), kept.stat().st_ino), (content, inode))
                cast(MagicMock, vault.on_set_aside).assert_called_once_with()

    def test_a_refused_decryption_keeps_the_file_and_may_pass(self):
        vault = self._broken_vault()
        vault.path.unlink()
        vault.write("service", "account", "old")
        refused = CredentialVaultBroken("refused")
        with patch.object(vault, "_unprotect", side_effect=refused):
            with self.assertRaises(CredentialVaultBroken):
                vault.read("service", "account")
        self.assertEqual(vault.read("service", "account"), "old")

    def test_a_read_error_puts_nothing_aside(self):
        vault = self._broken_vault()
        with patch.object(Path, "read_bytes", side_effect=PermissionError(13, "held")):
            with self.assertRaises(PermissionError):
                vault.write("service", "account", "new")
        self.assertEqual(self._files(vault), {"vault": b"not base64"})

    def test_a_fourth_broken_dpapi_file_is_refused(self):
        vault = self._broken_vault()
        for number in (1, 2, 3):
            vault.path.with_name(f"vault.broken-{number}").write_bytes(b"kept")
        before = self._files(vault)
        with self.assertRaises(CredentialVaultError):
            vault.write("service", "account", "new")
        self.assertEqual(self._files(vault), before)

    def test_a_failure_while_replacing_puts_the_broken_file_back(self):
        failure = OSError(28, "full")
        for step in ("encrypt", "stage", "aside", "into place"):
            with self.subTest(step):
                vault = self._broken_vault()
                stop = {
                    "encrypt": lambda vault=vault: patch.object(
                        vault, "_protect", side_effect=CredentialVaultError("refused")
                    ),
                    "stage": lambda: patch.object(os, "fsync", side_effect=failure),
                    "aside": lambda: patch.object(Path, "rename", side_effect=failure),
                    "into place": lambda: patch.object(Path, "replace", side_effect=failure),
                }[step]
                with stop(), self.assertRaises((OSError, CredentialVaultError)):
                    vault.write("service", "account", "new")
                files = self._files(vault)
                self.assertEqual(files.pop("vault"), b"not base64")
                self.assertLessEqual(set(files), {"vault.new"})
                cast(MagicMock, vault.on_set_aside).assert_not_called()

    def test_a_crash_at_any_step_leaves_the_old_file_or_the_new_entry(self):
        class Crash(BaseException):
            """Not an Exception: nothing may tidy up after it, as after a power cut."""

        for step, name, crashed in (
            ("before the new file is complete", "fsync", "old"),
            ("before the old one is aside", "rename", "old"),
            ("between the two renames", "replace", "new"),
        ):
            with self.subTest(step):
                vault = self._broken_vault()
                owner = os if name == "fsync" else Path
                with patch.object(owner, name, side_effect=Crash), self.assertRaises(Crash):
                    vault.write("service", "account", "new")

                again = WindowsDpapiCredentialVault(vault.path)
                with (
                    patch.object(again, "_protect", side_effect=lambda payload: payload),
                    patch.object(again, "_unprotect", side_effect=lambda payload: payload),
                ):
                    if crashed == "new":
                        self.assertFalse(vault.path.exists())
                        self.assertEqual(again.read("service", "account"), "new")
                        self.assertEqual(set(self._files(vault)), {"vault", "vault.broken-1"})
                    else:
                        with self.assertRaises(CredentialVaultBroken):
                            again.read("service", "account")
                        self.assertEqual(vault.path.read_bytes(), b"not base64")
                        again.write("service", "account", "new")
                        # Nothing left over may come back once the entry is deleted.
                        again.delete("service", "account")
                        self.assertIsNone(again.read("service", "account"))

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
        self.assertEqual(set(self._files(vault)), {"vault", "vault.broken-1"})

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
