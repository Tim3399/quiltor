"""The llama.cpp runtime is installed whole or not at all (T-527). No download, no server start."""

import contextlib
import io
import os
import shutil
import struct
import tarfile
import tempfile
import time
import unittest
import zipfile
from pathlib import Path
from typing import Any, cast
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.application.capabilities import Feature
from quiltor.infrastructure.inference import engine as engine_module
from quiltor.infrastructure.inference import installation as installation_module
from quiltor.infrastructure.inference import installer, runtime_payload, select
from quiltor.infrastructure.inference.install_manifest import LLAMA_CPP_RELEASE
from quiltor.infrastructure.inference.runtimes import llamacpp
from quiltor.infrastructure.platform import system


def elf(*needed: str, runpath: str | None = "$ORIGIN") -> bytes:
    strings, tags = b"\0", []
    for tag, value in [*((1, name) for name in needed), *([(29, runpath)] if runpath else [])]:
        tags.append((tag, len(strings)))
        strings += value.encode() + b"\0"
    tags += [(5, 0x1000), (0, 0)]
    dynamic = b"".join(struct.pack("<QQ", *tag) for tag in tags)
    start = 64 + 2 * 56
    head = b"\x7fELF\x02\x01\x01" + bytes(9)
    head += struct.pack("<HHIQQQIHHHHHH", 3, 62, 1, 0, 64, 0, 0, 64, 56, 2, 0, 0, 0)
    place = start + len(dynamic)
    load = struct.pack("<IIQQQQQQ", 1, 4, place, 0x1000, 0x1000, len(strings), len(strings), 1)
    dyn = struct.pack("<IIQQQQQQ", 2, 4, start, 0, 0, len(dynamic), len(dynamic), 8)
    return head + load + dyn + dynamic + strings


def pe(*needed: str) -> bytes:
    table = 20 * (len(needed) + 1)
    entries, names = b"", b""
    for name in needed:
        entries += struct.pack("<IIIII", 0, 0, 0, 0x1000 + table + len(names), 0)
        names += name.encode() + b"\0"
    body = entries + bytes(20) + names
    optional = struct.pack("<H", 0x20B) + bytes(110) + bytes(8) + struct.pack("<II", 0x1000, table)
    optional += bytes(240 - len(optional))
    head = b"MZ" + bytes(58) + struct.pack("<I", 64) + b"PE\0\0"
    head += struct.pack("<HHIIIHH", 0x8664, 1, 0, 0, 0, len(optional), 0) + optional
    section = b".rdata\0\0" + struct.pack("<IIII", len(body), 0x1000, len(body), len(head) + 40)
    return head + section + bytes(16) + body


def macho(*needed: str, weak: tuple[str, ...] = (), rpath: str = "@loader_path") -> bytes:
    commands = b""
    parts = [(0xC, f"@rpath/{name}", 24) for name in needed]
    parts += [(0x80000018, f"@rpath/{name}", 24) for name in weak]
    parts += [(0x8000001C, rpath, 12)]
    for kind, text, offset in parts:
        raw = text.encode() + b"\0"
        raw += bytes(-(offset + len(raw)) % 8)
        commands += struct.pack("<III", kind, offset + len(raw), offset) + bytes(offset - 12) + raw
    return struct.pack("<IIIIIIII", 0xFEEDFACF, 0, 0, 6, len(parts), len(commands), 0, 0) + commands


WINDOWS = {
    "llama-server.exe": pe("KERNEL32.dll", "llama-server-impl.dll"),
    "llama-server-impl.dll": pe("llama.dll", "ggml.dll"),
    "llama.dll": pe("ggml-base.dll"),
    "ggml.dll": pe("ggml-base.dll"),
    "ggml-base.dll": pe("libomp140.x86_64.dll", "KERNEL32.dll"),
    "ggml-cpu-x64.dll": pe("ggml-base.dll"),
    "ggml-cpu-zen4.dll": pe("ggml-base.dll"),
    "libomp140.x86_64.dll": pe("KERNEL32.dll"),
}
LINUX = {
    "llama-server": elf("libllama.so.0", "libc.so.6"),
    "libllama.so.0": elf("libggml-base.so.0"),
    "libggml-base.so.0": elf("libgomp.so.1"),
    "libggml-cpu-x64.so": elf("libggml-base.so.0"),
}
MACOS = {
    "llama-server": macho("libllama.0.dylib"),
    "libllama.0.dylib": macho("libggml-base.0.dylib"),
    "libggml-base.0.dylib": macho(),
    "libggml-cpu.0.dylib": macho("libggml-base.0.dylib"),
}
ALL = {"windows": WINDOWS, "linux": LINUX, "macos": MACOS}


def binary_of(os_name: str) -> str:
    return "llama-server.exe" if os_name == "windows" else "llama-server"


def fill(folder: Path, files: dict[str, bytes], *, without: str = "") -> None:
    folder.mkdir(parents=True, exist_ok=True)
    for name, body in files.items():
        if name != without:
            (folder / name).write_bytes(body)


class _Home(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        # Before any path is built: a QUILTOR_MODELS_DIR of the developer's would send the
        # tests' files into the real model folder.
        clean = patch.dict(os.environ)
        clean.start()
        self.addCleanup(clean.stop)
        for name in ("QUILTOR_AI_URL", "QUILTOR_AI_BINARY", "QUILTOR_MODELS_DIR"):
            os.environ.pop(name, None)
        self.paths = installer.InstallerPaths.from_home(self.root / "home")
        self.assertTrue(self.paths.models.is_relative_to(self.root))
        self.runtime = self.paths.runtime
        self.published = self.runtime / runtime_payload.FOLDER
        # The machine's own System32 or /usr/lib must not decide a test.
        nowhere = patch.object(runtime_payload, "_system_folders", return_value=[])
        nowhere.start()
        self.addCleanup(nowhere.stop)
        waits = patch.object(installer, "FILE_RETRY_WAITS", (0.0, 0.0))
        waits.start()
        self.addCleanup(waits.stop)

    @contextlib.contextmanager
    def on(self, os_name: str):
        with (
            patch.object(system, "os_name", return_value=os_name),
            patch.object(system, "strip_quarantine"),
            patch.object(
                system,
                "executable_name",
                side_effect=lambda stem: stem + (".exe" if os_name == "windows" else ""),
            ),
        ):
            yield

    def archive(self, os_name: str, files: dict[str, bytes]) -> Path:
        if os_name == "windows":
            path = self.root / "runtime.zip"
            with zipfile.ZipFile(path, "w") as bundle:
                for name, body in files.items():
                    bundle.writestr(name, body)
            return path
        # As upstream ships them: the versioned names are links to one real file.
        path = self.root / "runtime.tar.gz"
        with tarfile.open(path, "w:gz") as bundle:
            for name, body in files.items():
                real = name + ".9.9" if ".so." in name else name.replace(".0.dylib", ".0.9.dylib")
                member = tarfile.TarInfo(f"llama/{real}")
                member.size = len(body)
                bundle.addfile(member, io.BytesIO(body))
                if real != name:
                    link = tarfile.TarInfo(f"llama/{name}")
                    link.type, link.linkname = tarfile.SYMTYPE, real
                    bundle.addfile(link)
        return path

    def install(self, os_name: str = "windows", files: dict[str, bytes] | None = None) -> str:
        source = self.archive(os_name, {**(files or ALL[os_name]), "llama-bench.exe": b"tool"})

        class Artifact:
            filename = source.name
            expected_files = (binary_of(os_name),)

        console = io.StringIO()
        with (
            self.on(os_name),
            patch.object(installer, "platform_asset_pattern"),
            patch.object(installer, "latest_release_asset", return_value=Artifact()) as self.asked,
            patch.object(
                installer, "download", side_effect=lambda _a, to, *_: shutil.copy(source, to)
            ),
            contextlib.redirect_stdout(console),
        ):
            installer.install_runtime(paths=self.paths)
        return console.getvalue()

    def found(self, os_name: str = "windows") -> Path | None:
        return runtime_payload.installed_binary(self.runtime, binary_of(os_name))

    def workspaces(self) -> list[str]:
        return [item.name for item in self.runtime.glob(".llamacpp-*")]

    def refuse_copy_of(self, name: str, times: int = 99):
        real, left = shutil.copy2, [times]

        def copy(source, target, **options):
            if Path(target).name == name and left[0]:
                left[0] -= 1
                raise PermissionError(13, "held by another program", str(target))
            return real(source, target, **options)

        return patch.object(installer.shutil, "copy2", copy)


class InstallTests(_Home):
    def test_a_whole_archive_is_installed_and_found_on_every_system(self):
        for os_name in ALL:
            with self.subTest(os_name):
                shutil.rmtree(self.runtime, ignore_errors=True)
                self.install(os_name)
                self.assertEqual(self.found(os_name), self.published / binary_of(os_name))
                for name in ALL[os_name]:
                    self.assertTrue((self.published / name).is_file(), name)
                    self.assertFalse((self.published / name).is_symlink(), name)
                self.assertFalse((self.published / "llama-bench.exe").exists())
                self.assertEqual(self.workspaces(), [])

    def test_a_file_that_stays_held_fails_the_installation_and_a_retry_succeeds(self):
        with self.refuse_copy_of("ggml-base.dll"), self.assertRaises(SystemExit) as caught:
            self.install()
        message = str(caught.exception)
        self.assertIn("ggml-base.dll", message)
        self.assertIn("held by another program", message)
        self.assertNotIn(str(self.root), message)
        self.assertNotIn(self.root.name, message)
        self.assertIsNone(self.found())
        self.assertFalse(self.published.exists())
        self.assertEqual(self.workspaces(), [])
        self.install()
        self.assertEqual(self.found(), self.published / "llama-server.exe")

    def test_a_file_held_for_a_moment_is_copied_on_a_later_try(self):
        with self.refuse_copy_of("ggml-base.dll", times=2):
            self.install()
        self.assertIsNotNone(self.found())

    def test_an_archive_without_a_needed_library_is_not_installed(self):
        files = {name: body for name, body in WINDOWS.items() if not name.startswith("libomp")}
        with self.assertRaisesRegex(SystemExit, "libomp140"):
            self.install(files=files)
        self.assertIsNone(self.found())

    def test_a_folder_that_cannot_be_put_in_place_leaves_nothing_behind(self):
        with (
            patch.object(Path, "rename", side_effect=PermissionError(13, "held")),
            self.assertRaises(SystemExit) as caught,
        ):
            self.install()
        self.assertNotIn(self.root.name, str(caught.exception))
        self.assertIsNone(self.found())
        self.assertEqual(self.workspaces(), [])

    def test_a_complete_installation_is_not_fetched_again(self):
        self.install()
        self.assertIn("already present", self.install())
        self.asked.assert_not_called()


class OlderInstallationTests(_Home):
    def test_a_working_flat_installation_names_no_release_and_is_replaced_by_the_pin(self):
        for os_name in ALL:
            with self.subTest(os_name):
                shutil.rmtree(self.runtime, ignore_errors=True)
                fill(self.runtime, ALL[os_name])
                self.assertEqual(self.found(os_name), self.runtime / binary_of(os_name))
                self.assertIn("replacing", self.install(os_name))
                self.assertEqual(self.found(os_name), self.published / binary_of(os_name))
                self.assertTrue((self.runtime / binary_of(os_name)).exists(), "left untouched")

    def test_a_flat_installation_without_a_needed_library_is_replaced_by_installing(self):
        needed = {"windows": "ggml-base.dll", "linux": "libllama.so.0", "macos": "libllama.0.dylib"}
        for os_name, name in needed.items():
            with self.subTest(os_name):
                shutil.rmtree(self.runtime, ignore_errors=True)
                fill(self.runtime, ALL[os_name], without=name)
                self.assertIsNone(self.found(os_name))
                self.install(os_name)
                self.assertEqual(self.found(os_name), self.published / binary_of(os_name))
                self.assertTrue((self.runtime / binary_of(os_name)).exists(), "left untouched")

    def test_one_missing_cpu_variant_is_fine_but_none_at_all_is_not(self):
        fill(self.runtime, WINDOWS, without="ggml-cpu-zen4.dll")
        self.assertIsNotNone(self.found())
        (self.runtime / "ggml-cpu-x64.dll").unlink()
        self.assertIsNone(self.found())

    def test_a_library_the_system_provides_is_not_missing(self):
        fill(self.runtime, WINDOWS, without="libomp140.x86_64.dll")
        self.assertIsNone(self.found())
        elsewhere = self.root / "System32"
        fill(elsewhere, {"libomp140.x86_64.dll": b""})
        with patch.object(runtime_payload, "_system_folders", return_value=[elsewhere]):
            self.assertIsNotNone(self.found())

    def test_doubt_counts_as_working(self):
        cases = {
            "unknown format": {"llama-server.exe": b"a script or a build of one's own"},
            "cut table": {"llama-server.exe": WINDOWS["llama-server.exe"][:200]},
            "libraries elsewhere": {"llama-server.exe": elf("libllama.so.0", runpath="/opt/lib")},
            "optional library": {"llama-server.exe": macho(weak=("libllama.0.dylib",))},
            "older ggml with its own CPU code": {
                "llama-server.exe": pe("ggml.dll"),
                "ggml.dll": pe("KERNEL32.dll"),
            },
        }
        for label, files in cases.items():
            with self.subTest(label):
                shutil.rmtree(self.runtime, ignore_errors=True)
                fill(self.runtime, files)
                self.assertIsNotNone(self.found())

    def test_a_file_that_cannot_be_read_is_not_missing(self):
        for with_note in (False, True):
            with self.subTest(with_note=with_note):
                fill(self.runtime, WINDOWS)
                if with_note:
                    sizes = {name: len(body) for name, body in WINDOWS.items()}
                    runtime_payload.write_note(self.runtime, sizes)
                held = PermissionError(13, "held")
                with (
                    patch.object(Path, "open", side_effect=held),
                    patch.object(Path, "read_text", side_effect=held),
                    patch.object(Path, "stat", side_effect=held),
                ):
                    self.assertEqual(
                        runtime_payload.missing_files(self.runtime, "llama-server.exe"), []
                    )


class PublishedFolderTests(_Home):
    def test_a_lost_or_cut_file_is_noticed_and_installing_repairs_it(self):
        def lose(path: Path) -> None:
            path.unlink()

        def cut(path: Path) -> None:
            path.write_bytes(b"")

        for damage in (lose, cut):
            with self.subTest(damage.__name__):
                shutil.rmtree(self.runtime, ignore_errors=True)
                self.install()
                damage(self.published / "ggml-cpu-zen4.dll")
                self.assertIsNone(self.found())
                self.install()
                self.assertIsNotNone(self.found())
                self.assertEqual(self.workspaces(), [])

    def test_a_failed_repair_puts_the_old_folder_back(self):
        self.install()
        (self.published / "ggml.dll").unlink()
        real = Path.rename

        def rename(path, target):
            if path.name == "new":
                raise PermissionError(13, "held")
            return real(path, target)

        with patch.object(Path, "rename", rename), self.assertRaises(SystemExit):
            self.install()
        self.assertTrue((self.published / "llama-server.exe").exists())

    def test_an_end_between_the_two_renames_leaves_the_flat_installation_in_use(self):
        fill(self.runtime, WINDOWS)
        fill(self.published, WINDOWS, without="ggml.dll")
        self.assertEqual(self.found(), self.runtime / "llama-server.exe")
        self.published.rename(self.runtime / ".llamacpp-1-000000000000-00000000")
        self.assertEqual(self.found(), self.runtime / "llama-server.exe")

    def test_only_leftovers_of_an_ended_installation_are_removed(self):
        self.runtime.mkdir(parents=True)
        running = installer._create_workspace(self.runtime)
        ended = self.runtime / ".llamacpp-4242-aaaaaaaaaaaa-00000001"
        reused_pid = self.runtime / f".llamacpp-{os.getpid()}-aaaaaaaaaaaa-00000002"
        foreign = [self.runtime / name for name in (".llamacpp-mine", "mlx-venv", ".llamacpp")]
        for folder in (ended, reused_pid, *foreign):
            fill(folder, {"file": b""})
        # Older than the day in which no workspace is removed.
        then = time.time() - installer.MIN_AGE_SECONDS - 60
        for folder in (running, ended, reused_pid, *foreign):
            os.utime(folder, (then, then))
        real = installer.process_start
        with patch.object(
            installer, "process_start", side_effect=lambda pid: None if pid == 4242 else real(pid)
        ):
            self.install()
        self.assertFalse(ended.exists())
        self.assertFalse(reused_pid.exists())
        for folder in (running, *foreign):
            self.assertTrue(folder.exists(), folder.name)


class EveryReaderAsksTheSameQuestionTests(_Home):
    def test_settings_start_and_selection_agree(self):
        fill(self.paths.models, {"m.gguf": b""})
        home, data = self.paths.home, self.root
        with (
            self.on("windows"),
            patch.object(llamacpp, "spawn_logged", return_value=(object(), data)) as spawn,
        ):
            fill(self.runtime, WINDOWS, without="ggml.dll")
            self.assertFalse(installer.is_configured(home))
            self.assertIsNone(llamacpp.start(home, data, "http://127.0.0.1:1", None, None))
            spawn.assert_not_called()
            fill(self.runtime, WINDOWS)
            self.assertTrue(installer.is_configured(home))
            self.assertIsNotNone(llamacpp.start(home, data, "http://127.0.0.1:1", None, None))
            self.assertEqual(spawn.call_args.args[0][0], str(self.runtime / "llama-server.exe"))


class _Allowed:
    def __init__(self, *, download: bool = True) -> None:
        self.download = download

    def is_available(self, feature: Feature) -> bool:
        return self.download or feature is not Feature.CODE_DOWNLOAD


class OtherReleaseTests(_Home):
    """An installed llama.cpp of another release than the pin is replaced (T-273)."""

    URL = "http://127.0.0.1:1"

    def setUp(self) -> None:
        super().setUp()
        for name in ("QUILTOR_AI_MODEL", "QUILTOR_AI_RUNTIME"):
            os.environ.pop(name, None)
        silicon = patch.object(installer, "is_apple_silicon", return_value=False)
        silicon.start()
        self.addCleanup(silicon.stop)
        health = patch.object(installation_module, "check_health", return_value=False)
        self.health = health.start()
        self.addCleanup(health.stop)
        fill(self.paths.models, {"m.gguf": b""})

    def old_install(self, release: str = "b10218") -> None:
        self.install()
        sizes = {name: len(body) for name, body in WINDOWS.items()}
        (self.published / "old.marker").write_bytes(b"")
        runtime_payload.write_note(self.published, {**sizes, "old.marker": 0}, release)

    def release(self) -> str | None:
        return runtime_payload.installed_release(self.published)

    def adapter(self, **allowed: bool):
        return installation_module.LocalAssistantInstallation(
            cast(Any, _Allowed(**allowed)), home=self.paths.home
        )

    def update(self, adapter, *, failure: Exception | None = None):
        """One update_runtime call with fake archives; returns (waits, console, phases)."""
        source = self.archive("windows", WINDOWS)

        class Artifact:
            filename = source.name
            expected_files = ("llama-server.exe",)

        def fetch(_artifact, to, _name, on_progress):
            if failure:
                raise failure
            on_progress("Runtime", 50)
            shutil.copy(source, to)

        phases: list[tuple[str, int]] = []

        def start(operation):
            try:
                operation(lambda *seen: phases.append(seen))
            except (SystemExit, Exception):  # noqa: BLE001 - as the coordinator does
                pass
            return True

        console = io.StringIO()
        with (
            self.on("windows"),
            patch.object(installer, "platform_asset_pattern"),
            patch.object(installer, "latest_release_asset", return_value=Artifact()),
            patch.object(installer, "download", side_effect=fetch),
            patch.object(adapter.coordinator, "start", side_effect=start),
            contextlib.redirect_stdout(console),
        ):
            waits = adapter.update_runtime(self.URL)
        return waits, console.getvalue(), phases

    def argv(self, binary_override: str | None = None) -> list[str]:
        with (
            self.on("windows"),
            patch.object(llamacpp, "spawn_logged", return_value=(object(), self.root)) as spawn,
            contextlib.redirect_stderr(io.StringIO()) as self.stderr,
        ):
            llamacpp.start(self.paths.home, self.root, self.URL, binary_override, None)
        return spawn.call_args.args[0]

    def test_the_release_is_written_beside_the_binary(self):
        self.install()
        self.assertEqual(self.release(), LLAMA_CPP_RELEASE)

    def test_installing_replaces_a_missing_or_different_release(self):
        for release in ("b10218", ""):
            with self.subTest(release=release):
                shutil.rmtree(self.runtime, ignore_errors=True)
                self.old_install(release)
                self.assertIn("replacing", self.install())
                self.asked.assert_called_once()
                self.assertEqual(self.release(), LLAMA_CPP_RELEASE)
                self.assertFalse((self.published / "old.marker").exists())

    def test_a_start_fetches_the_pin_first_and_reports_progress(self):
        self.old_install()
        waits, _console, phases = self.update(self.adapter())
        self.assertTrue(waits)
        self.assertIn(("Runtime", 50), phases)
        self.assertEqual(self.release(), LLAMA_CPP_RELEASE)
        self.assertEqual(self.argv()[0], str(self.published / "llama-server.exe"))
        self.assertIn("--cors-origins", self.argv())

    def test_a_failed_fetch_starts_the_old_runtime_without_new_switches(self):
        for failure in (OSError("no network"), OSError(28, "No space left on device")):
            with self.subTest(str(failure)):
                shutil.rmtree(self.runtime, ignore_errors=True)
                self.old_install()
                adapter = self.adapter()
                _waits, console, _phases = self.update(adapter, failure=failure)
                self.assertIn("next start of Quiltor tries again", console)
                self.assertEqual(self.release(), "b10218")
                self.assertTrue((self.published / "old.marker").exists())
                # No second try in this process: the old one starts now.
                self.assertFalse(self.update(adapter)[0])
                argv = self.argv()
                self.assertEqual(argv[0], str(self.published / "llama-server.exe"))
                self.assertNotIn("--cors-origins", argv)
                self.assertIn("without --cors-origins", self.stderr.getvalue())
                # The next start of Quiltor tries again.
                self.assertTrue(self.update(self.adapter())[0])
                self.assertEqual(self.release(), LLAMA_CPP_RELEASE)

    def test_a_binary_the_user_names_keeps_the_switch(self):
        self.old_install()
        self.assertIn("--cors-origins", self.argv(str(self.published / "llama-server.exe")))

    def test_a_running_sidecar_is_not_replaced_under_itself(self):
        self.old_install()
        self.health.return_value = True
        self.assertFalse(self.update(self.adapter())[0])
        self.assertEqual(self.release(), "b10218")

    def test_a_locked_folder_defers_the_replacement(self):
        self.old_install()
        with patch.object(Path, "rename", side_effect=PermissionError(13, "in use")):
            _waits, console, _phases = self.update(self.adapter())
        self.assertIn("next start", console)
        self.assertEqual(self.release(), "b10218")
        self.assertTrue((self.published / "old.marker").exists())

    def test_an_edition_that_may_not_download_keeps_its_runtime(self):
        self.old_install()
        self.assertFalse(self.update(self.adapter(download=False))[0])
        with patch.object(installer.capabilities, "allows_code_download", return_value=False):
            self.assertIn("already present", self.install())
        self.asked.assert_not_called()
        self.assertEqual(self.release(), "b10218")

    def test_a_bundled_runtime_is_left_alone(self):
        bundle = self.root / "bundle"
        fill(bundle, WINDOWS)
        with patch.object(llamacpp, "bundled_runtime_dir", return_value=bundle):
            self.assertFalse(self.update(self.adapter())[0])
            argv = self.argv()
        self.assertEqual(argv[0], str(bundle / "llama-server.exe"))
        self.assertIn("--cors-origins", argv)

    def test_a_named_server_url_or_binary_or_mlx_fetches_nothing(self):
        self.old_install()
        with self.on("windows"):
            self.assertTrue(installer.runtime_outdated(self.paths.home))
            for name, value in (
                ("QUILTOR_AI_URL", self.URL),
                ("QUILTOR_AI_BINARY", "x"),
                ("QUILTOR_AI_RUNTIME", "mlx"),
            ):
                with self.subTest(name), patch.dict(os.environ, {name: value}):
                    self.assertFalse(installer.runtime_outdated(self.paths.home))

    def test_the_engine_starts_nothing_while_the_fetch_runs(self):
        asked: list[str] = []

        def waits(url: str) -> bool:
            asked.append(url)
            return len(asked) == 1

        with patch.object(select, "start_runtime", return_value=None) as start:
            engine = engine_module.LocalInferenceEngine(
                self.paths.home, self.root, cast(Any, _Allowed()), waits
            )
            start.assert_not_called()
            engine.reload()
        start.assert_called_once()
        self.assertEqual(asked, [engine.url, engine.url])


@unittest.skipUnless(system.os_name() == "windows", "only Windows refuses to replace a file in use")
class HeldFilesOnWindowsTests(_Home):
    def test_a_running_older_server_does_not_stop_the_installation(self):
        fill(self.runtime, WINDOWS, without="ggml-base.dll")
        with open(self.runtime / "llama.dll", "rb"):
            self.install()
        self.assertEqual(self.found(), self.published / "llama-server.exe")

    def test_a_held_published_folder_fails_the_repair_and_stays(self):
        self.install()
        (self.published / "ggml.dll").unlink()
        with open(self.published / "llama.dll", "rb"), self.assertRaises(SystemExit):
            self.install()
        self.assertTrue((self.published / "llama.dll").exists())
        self.install()
        self.assertIsNotNone(self.found())


class BuildsOfOnesOwnTests(_Home):
    def test_a_build_whose_ggml_comes_from_the_system_keeps_running(self):
        # Probe L3 of the review: ggml-base and its CPU backends lie in a system folder.
        system_folder = self.root / "lib"
        local = {"ggml-base.dll", "ggml-cpu-x64.dll", "ggml-cpu-zen4.dll"}
        fill(self.runtime, {name: body for name, body in WINDOWS.items() if name not in local})
        fill(system_folder, {name: WINDOWS[name] for name in local})
        with patch.object(runtime_payload, "_system_folders", return_value=[system_folder]):
            self.assertEqual(self.found(), self.runtime / "llama-server.exe")

    def test_a_published_folder_with_files_of_ones_own_is_kept_aside(self):
        self.install()
        (self.published / "ggml-cuda.dll").write_bytes(b"a build of one's own")
        (self.published / "ggml.dll").unlink()
        self.assertIsNone(self.found())
        said = self.install()
        kept = self.runtime / "llamacpp.previous"
        self.assertIn(str(kept), said)
        self.assertEqual((kept / "ggml-cuda.dll").read_bytes(), b"a build of one's own")
        self.assertEqual(self.found(), self.published / "llama-server.exe")
        self.assertEqual(self.workspaces(), [])

    def test_a_changed_size_counts_as_ones_own_too_and_nothing_is_overwritten(self):
        self.install()
        (self.runtime / "llamacpp.previous").mkdir()
        (self.published / "ggml.dll").write_bytes(b"patched")
        (self.published / "llama.dll").unlink()
        said = self.install()
        self.assertIn("llamacpp.previous-2", said)
        self.assertEqual(
            (self.runtime / "llamacpp.previous-2" / "ggml.dll").read_bytes(), b"patched"
        )

    def test_a_folder_of_only_quiltors_files_is_replaced_without_a_copy(self):
        self.install()
        (self.published / "ggml.dll").unlink()
        said = self.install()
        self.assertNotIn("previous", said)
        self.assertEqual(sorted(item.name for item in self.runtime.iterdir()), ["llamacpp"])


class DamagedFilesTests(_Home):
    def test_no_damaged_byte_lets_an_error_out_of_the_check(self):
        # Probe P1 of the review: one byte at a time, in each format the check reads.
        images = {
            "pe": WINDOWS["llama-server-impl.dll"],
            "elf": LINUX["llama-server"],
            "macho": MACOS["llama-server"],
        }
        target = self.root / "image"
        read = runtime_payload._read_imports.__wrapped__
        for label, image in images.items():
            with self.subTest(label):
                for position in range(len(image)):
                    for value in (0xFF, 0x80):
                        damaged = bytearray(image)
                        damaged[position] = value
                        target.write_bytes(bytes(damaged))
                        try:
                            read(target, 0, 0)
                        except Exception as error:
                            self.fail(f"byte {position} = {value:#x}: {error!r}")

    def test_an_empty_file_is_not_understood(self):
        target = self.root / "empty"
        target.write_bytes(b"")
        self.assertEqual(runtime_payload._read_imports.__wrapped__(target, 0, 0), ())

    def test_only_the_headers_are_read_not_the_whole_file(self):
        # Note N3: a GPU build's library can weigh hundreds of megabytes.
        target = self.root / "large.dll"
        target.write_bytes(WINDOWS["llama.dll"] + bytes(4 * 1024 * 1024))
        with patch.object(Path, "read_bytes", side_effect=AssertionError("read whole")):
            imports = runtime_payload._read_imports.__wrapped__(target, 0, 0)
        self.assertEqual(imports, ("ggml-base.dll",))


if __name__ == "__main__":
    unittest.main()
