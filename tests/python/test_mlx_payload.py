"""A half MLX environment or model is not installed, and installing again completes it (T-527).

Built folders only: nothing is downloaded, no MLX runs, and no real Mac was involved.
"""

import contextlib
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor import resources
from quiltor.infrastructure.inference import installer, mlx_payload
from quiltor.infrastructure.inference.install_manifest import PINNED_MODELS
from quiltor.infrastructure.inference.runtimes import mlx

REPOSITORY = installer.DEFAULT_MLX_MODEL_REPO
FILES = tuple(PINNED_MODELS[REPOSITORY].files)


class MlxCompletenessTests(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name).resolve()
        # Before any path is built: these name the developer's real folders.
        clean = patch.dict(os.environ)
        clean.start()
        self.addCleanup(clean.stop)
        for name in list(os.environ):
            if name.startswith("QUILTOR_"):
                del os.environ[name]
        self.paths = installer.InstallerPaths.from_home(root / "home")
        self.assertTrue(self.paths.mlx_models.is_relative_to(root))
        self.venv = self.paths.mlx_venv
        self.packages = self.venv / "lib" / "python3.12" / "site-packages"
        self.model = self.paths.mlx_models / REPOSITORY.split("/")[-1]

    def environment(self, *packages: str) -> None:
        self.packages.mkdir(parents=True, exist_ok=True)
        for python in (self.venv / "bin" / "python3", installer._venv_python(self.venv)):
            python.parent.mkdir(parents=True, exist_ok=True)
            python.touch()
        for name in packages:
            (self.packages / f"{name}-1.0.dist-info").mkdir(exist_ok=True)
            (self.packages / f"{name}-1.0.dist-info" / "RECORD").touch()

    def model_files(self, *names: str) -> None:
        self.model.mkdir(parents=True, exist_ok=True)
        for name in names:
            text = json.dumps({"weight_map": {"a": "model.safetensors"}})
            (self.model / name).write_text(text if name.endswith("index.json") else "{}")

    def starts(self) -> bool:
        with patch.object(mlx, "spawn_logged", return_value=(object(), self.paths.home)):
            base = self.paths.home
            return mlx.start(base, base, "http://127.0.0.1:1", None, None) is not None

    def install_environment(self) -> list[str]:
        with (
            patch.object(installer, "is_store_distribution", return_value=False),
            patch.object(installer, "is_apple_silicon", return_value=True),
            patch.object(installer.subprocess, "run", side_effect=self.pip) as run,
            contextlib.redirect_stdout(io.StringIO()),
        ):
            installer.install_mlx_runtime(paths=self.paths)
        return ["pip" if "pip" in call.args[0] else "venv" for call in run.call_args_list]

    def pip(self, command: list[str], **_options) -> None:
        """A pip run that finishes every package, as a real one would."""
        if "pip" in command:
            self.environment(*mlx_payload.PACKAGES)

    def install_model(self, *, stop_at: str = "") -> list[str]:
        fetched: list[str] = []

        def download(_artifact, target, name, _progress):
            if name == stop_at:
                raise ConnectionError("dropped")
            fetched.append(name)
            target.write_text("{}")

        with (
            patch.object(installer, "_model_artifacts", return_value=dict.fromkeys(FILES)) as asked,
            patch.object(installer, "download", download),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            installer.install_mlx_model(REPOSITORY, paths=self.paths)
        self.asked = asked.called
        return fetched

    def test_a_whole_installation_is_found_and_not_fetched_again(self):
        self.environment(*mlx_payload.PACKAGES)
        self.model_files(*FILES)
        self.assertTrue(installer.is_configured(self.paths.home))
        self.assertTrue(self.starts())
        self.assertEqual(self.install_environment(), [])
        self.assertEqual(self.install_model(), [])
        self.assertFalse(self.asked)

    def test_a_stopped_pip_run_is_not_installed_and_is_continued(self):
        self.model_files(*FILES)
        for packages in ((), ("mlx",), ("mlx", "llguidance")):
            with self.subTest(packages):
                shutil.rmtree(self.packages, ignore_errors=True)
                self.environment(*packages)
                self.assertFalse(installer.is_configured(self.paths.home))
                self.assertFalse(self.starts())
                self.assertEqual(self.install_environment(), ["venv", "pip"])
                self.assertTrue(self.packages.is_dir(), "nothing is deleted first")

    def test_a_package_without_its_record_was_not_finished(self):
        self.environment(*mlx_payload.PACKAGES)
        (self.packages / "mlx_lm-1.0.dist-info" / "RECORD").unlink()
        self.assertEqual(mlx_payload.missing_packages(self.venv), ["mlx_lm"])

    def test_a_stopped_model_download_is_not_installed_and_is_continued(self):
        self.environment(*mlx_payload.PACKAGES)
        with self.assertRaises(ConnectionError):
            self.install_model(stop_at="tokenizer.json")
        self.assertFalse(installer.is_configured(self.paths.home))
        self.assertFalse(self.starts())
        rest = self.install_model()
        self.assertIn("tokenizer.json", rest)
        self.assertNotIn("model.safetensors", rest)
        self.assertTrue(installer.is_configured(self.paths.home))
        self.assertTrue(self.starts())
        self.assertFalse((self.model / mlx_payload.UNFINISHED).exists())

    def test_a_half_model_of_an_older_version_is_recognised_without_a_marker(self):
        self.model_files(*FILES)
        self.assertFalse(mlx_payload.model_unfinished(self.model))
        for name in ("config.json", "model.safetensors", "tokenizer.json"):
            with self.subTest(name):
                (self.model / name).unlink()
                self.assertTrue(mlx_payload.model_unfinished(self.model))
                self.model_files(name)
        (self.model / "README.md").unlink()
        self.assertFalse(mlx_payload.model_unfinished(self.model))
        (self.model / "x.safetensors.part").touch()
        self.assertTrue(mlx_payload.model_unfinished(self.model))

    def test_the_users_own_model_needs_only_what_its_index_names(self):
        self.model = self.paths.mlx_models / "my-own"
        self.model_files("config.json")
        self.assertFalse(mlx_payload.model_unfinished(self.model))
        self.model_files("model.safetensors.index.json")
        self.assertTrue(mlx_payload.model_unfinished(self.model))

    def test_a_package_pip_calls_satisfied_is_installed_again(self):
        # Probe V1 of the review: pip leaves a package without RECORD as it is.
        self.environment(*mlx_payload.PACKAGES)
        (self.packages / "mlx_lm-1.0.dist-info" / "RECORD").unlink()
        commands: list[list[str]] = []
        repaired: list[str] = []

        def pip(command: list[str], **_options) -> None:
            commands.append(command)
            if "--ignore-installed" in command:
                repaired.append(Path(command[-1]).read_text(encoding="utf-8"))
                self.environment(*mlx_payload.PACKAGES)

        with (
            patch.object(installer, "is_store_distribution", return_value=False),
            patch.object(installer, "is_apple_silicon", return_value=True),
            patch.object(installer.subprocess, "run", side_effect=pip),
            contextlib.redirect_stdout(io.StringIO()) as said,
        ):
            installer.install_mlx_runtime(paths=self.paths)
        self.assertIn("Installed MLX runtime", said.getvalue())
        self.assertEqual(len(repaired), 1)
        forced = commands[-1]
        self.assertIn("--require-hashes", forced)
        self.assertIn("--no-deps", forced)
        names = [line.split("==")[0] for line in repaired[0].splitlines() if "==" in line]
        self.assertEqual(names, ["mlx-lm"])
        self.assertIn("--hash=sha256:", repaired[0])
        self.assertEqual(mlx_payload.missing_packages(self.venv), [])

    def test_a_package_that_stays_incomplete_fails_the_installation(self):
        self.environment("mlx", "llguidance")
        with (
            patch.object(installer, "is_store_distribution", return_value=False),
            patch.object(installer, "is_apple_silicon", return_value=True),
            patch.object(installer.subprocess, "run"),
            contextlib.redirect_stdout(io.StringIO()) as said,
            self.assertRaises(SystemExit) as failure,
        ):
            installer.install_mlx_runtime(paths=self.paths)
        self.assertIn("mlx_lm", str(failure.exception))
        self.assertNotIn("Installed MLX runtime", said.getvalue())

    def test_a_part_beside_its_whole_file_is_a_leftover(self):
        # Probe M1 of the review.
        self.environment(*mlx_payload.PACKAGES)
        self.model_files(*FILES)
        (self.model / "model.safetensors.part").write_text("cut")
        self.assertFalse(mlx_payload.model_unfinished(self.model))
        self.assertTrue(self.starts())
        (self.model / "model.safetensors").unlink()
        self.assertTrue(mlx_payload.model_unfinished(self.model))

    def test_a_model_installing_cannot_finish_says_what_to_do(self):
        # Probe M2 of the review: the index of a split upload beside one whole file.
        self.model = self.paths.mlx_models / REPOSITORY.split("/")[-1]
        self.model_files(*FILES)
        index = {"weight_map": {"a": "model-00001-of-00002.safetensors"}}
        (self.model / "model.safetensors.index.json").write_text(json.dumps(index))
        self.assertTrue(mlx_payload.model_unfinished(self.model))
        with self.assertRaises(SystemExit) as failure:
            self.install_model()
        message = str(failure.exception)
        self.assertIn("model-00001-of-00002.safetensors", message)
        self.assertIn("install again", message)

    def test_something_that_is_no_folder_is_no_model(self):
        self.paths.mlx_models.mkdir(parents=True)
        self.model.write_text("not a folder")
        self.assertEqual(mlx_payload.unfinished_files(self.model), [self.model.name])
        self.assertEqual(mlx_payload.finished_models(self.paths.mlx_models), [])

    def test_doubt_counts_as_complete(self):
        self.environment()
        with patch.object(mlx_payload.os, "listdir", side_effect=PermissionError(13, "held")):
            self.assertEqual(mlx_payload.missing_packages(self.venv), [])
        self.packages.rmdir()
        self.packages.parent.rmdir()
        self.assertEqual(mlx_payload.missing_packages(self.venv), [])


# Set by the macOS CI step that proves the repair with the pip of the MLX lock.
PIP_OF_THE_LOCK = "QUILTOR_TEST_PIP_OF_THE_MLX_LOCK"


def _wheel(folder: Path, name: str, version: str = "1.0") -> Path:
    """A wheel of one empty module, built here: pip installs it without a network."""
    distribution = name.replace("_", "-")
    info = f"{name}-{version}.dist-info"
    path = folder / f"{name}-{version}-py3-none-any.whl"
    with zipfile.ZipFile(path, "w") as wheel:
        wheel.writestr(f"{name}/__init__.py", "")
        wheel.writestr(
            f"{info}/METADATA", f"Metadata-Version: 2.1\nName: {distribution}\nVersion: {version}\n"
        )
        wheel.writestr(
            f"{info}/WHEEL",
            "Wheel-Version: 1.0\nGenerator: quiltor-tests\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
        )
        wheel.writestr(
            f"{info}/RECORD",
            f"{name}/__init__.py,,\n{info}/METADATA,,\n{info}/WHEEL,,\n{info}/RECORD,,\n",
        )
    return path


@unittest.skipIf(os.name == "nt", "MLX runs on macOS; a Windows venv has no lib/pythonX.Y")
class RealPipRepairTests(unittest.TestCase):
    """The repair against a real pip, with wheels built here and no package index."""

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name).resolve()
        self.wheels = wheels = root / "wheels"
        wheels.mkdir()
        lock = ""
        for name in mlx_payload.PACKAGES:
            wheel = _wheel(wheels, name)
            digest = hashlib.sha256(wheel.read_bytes()).hexdigest()
            lock += f"{name.replace('_', '-')}==1.0 \\\n    --hash=sha256:{digest}\n"
        self.lock = root / "requirements.lock"
        self.lock.write_text(lock, encoding="utf-8")
        self.paths = installer.InstallerPaths.from_home(root / "home")
        self.venv = self.paths.mlx_venv
        self.venv.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run([sys.executable, "-m", "venv", str(self.venv)], check=True)
        self.python = installer._venv_python(self.venv)
        self.use_pip_of_the_lock()
        offline = patch.dict(
            os.environ,
            {
                "PIP_NO_INDEX": "1",
                "PIP_FIND_LINKS": str(wheels),
                "PIP_DISABLE_PIP_VERSION_CHECK": "1",
            },
        )
        offline.start()
        self.addCleanup(offline.stop)
        subprocess.run(
            [str(self.python), "-m", "pip", "install", "--quiet", "--no-deps"]
            + [str(path) for path in sorted(wheels.iterdir())],
            check=True,
        )
        self.packages = next((self.venv / "lib").glob("python*/site-packages"))

    def use_pip_of_the_lock(self) -> None:
        """In CI (PIP_OF_THE_LOCK=1) the venv gets the pip the MLX lock pins, from PyPI."""
        version = subprocess.run(
            [str(self.python), "-m", "pip", "--version"], capture_output=True, text=True, check=True
        ).stdout.split()[1]
        if os.environ.get(PIP_OF_THE_LOCK) != "1":
            print(f"\nreal pip {version} (the venv's own)", file=sys.stderr)
            return
        lock = resources.sidecar_asset(installer.MLX_REQUIREMENTS_ASSET).read_text(encoding="utf-8")
        entries = installer._lock_entries(lock, ["pip"])
        pinned = entries.split("==", 1)[1].split()[0]
        requirements = self.venv.parent / "pip.txt"
        requirements.write_text(entries, encoding="utf-8")
        subprocess.run(
            [
                str(self.python),
                *("-m", "pip", "install", "--quiet", "--require-hashes"),
                *("--only-binary=:all:", "--no-deps", "-r", str(requirements)),
            ],
            check=True,
        )
        version = subprocess.run(
            [str(self.python), "-m", "pip", "--version"], capture_output=True, text=True, check=True
        ).stdout.split()[1]
        print(f"\nreal pip {version} (the MLX lock pins {pinned})", file=sys.stderr)
        self.assertEqual(version, pinned, "the venv does not run the pip of the MLX lock")

    def repair(self) -> None:
        with (
            patch.object(installer.resources, "sidecar_asset", return_value=self.lock),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            installer._repair_mlx_packages(self.python, self.venv)

    def install(self, lock: Path) -> str:
        with (
            patch.object(installer, "is_store_distribution", return_value=False),
            patch.object(installer, "is_apple_silicon", return_value=True),
            patch.object(installer.resources, "sidecar_asset", return_value=lock),
            contextlib.redirect_stdout(io.StringIO()) as said,
        ):
            installer.install_mlx_runtime(paths=self.paths)
        return said.getvalue()

    def infos(self, name: str) -> list[str]:
        return sorted(item.name for item in self.packages.glob(f"{name}-*.dist-info"))

    def test_a_package_left_without_record_is_whole_again(self):
        # Probe V1 of the review: what a stopped pip run leaves behind.
        (self.packages / "mlx_lm-1.0.dist-info" / "RECORD").unlink()
        (self.packages / "mlx_lm" / "__init__.py").write_text("cut")
        self.assertEqual(mlx_payload.missing_packages(self.venv), ["mlx_lm"])
        self.repair()
        self.assertEqual(mlx_payload.missing_packages(self.venv), [])
        self.assertEqual(self.infos("mlx_lm"), ["mlx_lm-1.0.dist-info"])
        self.assertEqual((self.packages / "mlx_lm" / "__init__.py").read_text(), "")

    def test_an_older_package_without_record_does_not_block_a_newer_one(self):
        # F-527-6: pip cannot uninstall mlx-lm 1.0 to put the 2.0 of the lock in its place.
        newer = _wheel(self.wheels, "mlx_lm", "2.0")
        lock = self.lock.read_text(encoding="utf-8").replace("mlx-lm==1.0", "mlx-lm==2.0", 1)
        old_hash = lock.split("mlx-lm==2.0 \\\n    --hash=sha256:", 1)[1].split()[0]
        lock = lock.replace(old_hash, hashlib.sha256(newer.read_bytes()).hexdigest())
        newer_lock = self.lock.with_name("newer.lock")
        newer_lock.write_text(lock, encoding="utf-8")
        (self.packages / "mlx_lm-1.0.dist-info" / "RECORD").unlink()
        intact = (self.packages / "mlx-1.0.dist-info" / "RECORD").read_bytes()

        said = self.install(newer_lock)

        self.assertIn("Installed MLX runtime", said)
        self.assertEqual(self.infos("mlx_lm"), ["mlx_lm-2.0.dist-info"])
        self.assertEqual(mlx_payload.missing_packages(self.venv), [])
        kept = self.venv / "unrecorded-dist-info" / "mlx_lm-1.0.dist-info"
        self.assertTrue((kept / "METADATA").is_file(), "set aside, not deleted")
        self.assertIn(str(kept), said)
        self.assertEqual((self.packages / "mlx-1.0.dist-info" / "RECORD").read_bytes(), intact)

    def test_an_intact_package_installed_again_lies_there_once(self):
        with patch.object(mlx_payload, "missing_packages", side_effect=[["mlx"], []]):
            self.repair()
        self.assertEqual(self.infos("mlx"), ["mlx-1.0.dist-info"])
        self.assertFalse((self.packages / "mlx-1.0.dist-info" / "RECORD").stat().st_size == 0)
        self.assertEqual(mlx_payload.missing_packages(self.venv), [])


if __name__ == "__main__":
    unittest.main()
