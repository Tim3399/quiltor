"""A half MLX environment or model is not installed, and installing again completes it (T-527).

Built folders only: nothing is downloaded, no MLX runs, and no real Mac was involved.
"""

import contextlib
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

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
            patch.object(installer.subprocess, "run") as run,
            contextlib.redirect_stdout(io.StringIO()),
        ):
            installer.install_mlx_runtime(paths=self.paths)
        return ["pip" if "pip" in call.args[0] else "venv" for call in run.call_args_list]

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

    def test_doubt_counts_as_complete(self):
        self.environment()
        with patch.object(mlx_payload.os, "listdir", side_effect=PermissionError(13, "held")):
            self.assertEqual(mlx_payload.missing_packages(self.venv), [])
        self.packages.rmdir()
        self.packages.parent.rmdir()
        self.assertEqual(mlx_payload.missing_packages(self.venv), [])


if __name__ == "__main__":
    unittest.main()
