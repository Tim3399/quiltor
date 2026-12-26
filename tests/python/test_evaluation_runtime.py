"""The evaluation tools run the shipped llama.cpp pin (T-401); no network, no model."""

from __future__ import annotations

import importlib.util
import io
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.infrastructure.inference import install_manifest, installer
from quiltor.infrastructure.inference.runtimes import llamacpp

ASSISTANT = Path(__file__).resolve().parents[2] / "tools" / "evaluation" / "assistant"
sys.path.insert(0, str(ASSISTANT))


def load(name: str):
    spec = importlib.util.spec_from_file_location(name, ASSISTANT / f"{name}.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


pinned = load("pinned_runtime")
run_local_stack = load("run_local_stack")
run_t307 = load("run_t307")


class Stop(RuntimeError):
    pass


class PinnedRuntimeTests(unittest.TestCase):
    def setUp(self) -> None:
        work = tempfile.TemporaryDirectory(prefix="evaluation-runtime-test-")
        self.addCleanup(work.cleanup)
        self.root = Path(work.name).resolve()

    def test_each_pin_has_its_own_folder_and_another_server_is_not_taken(self) -> None:
        stale = self.root / "runtime" / "llamacpp" / llamacpp.binary_name()
        stale.parent.mkdir(parents=True)
        stale.write_text("another release")

        def install(*, paths):
            target = paths.runtime / "llamacpp" / llamacpp.binary_name()
            target.parent.mkdir(parents=True)
            target.write_text("pinned")

        with patch.object(installer, "install_runtime", side_effect=install):
            binary = pinned.pinned_runtime(self.root)
        release = install_manifest.LLAMA_CPP_RELEASE
        home = self.root / "runtime" / "pin" / release
        self.assertEqual(binary, home / "runtime" / "llamacpp" / llamacpp.binary_name())

    def test_an_archive_without_the_manifests_digest_is_refused(self) -> None:
        release = install_manifest.LLAMA_CPP_RELEASE
        assets = [
            {"name": name, "digest": "sha256:" + "0" * 64, "size": 1}
            for name in install_manifest.LLAMA_CPP_ASSET_SHA256
        ]
        answer = {"tag_name": release, "assets": assets}
        with (
            patch.object(installer, "read_json", return_value=answer),
            patch.object(installer, "download", side_effect=Stop("downloaded")),
            redirect_stdout(io.StringIO()),
            self.assertRaisesRegex(ValueError, "does not match the pinned asset digest"),
        ):
            pinned.pinned_runtime(self.root)

    def test_the_local_stack_starts_the_pinned_server_unless_told_otherwise(self) -> None:
        model = self.root / "model.gguf"
        model.write_text("stand-in")
        server = self.root / "pinned-server"
        server.write_text("stand-in")
        started: list[list[str]] = []

        def popen(command, **_):
            started.append(command)
            raise Stop("not started")

        with (
            patch.object(pinned, "pinned_runtime", return_value=server),
            patch.object(sys, "argv", ["run_local_stack.py", "--model", str(model)]),
            patch.object(run_local_stack.subprocess, "check_output", return_value="w\n"),
            patch.object(run_local_stack.subprocess, "Popen", side_effect=popen),
            redirect_stdout(io.StringIO()),
            redirect_stderr(io.StringIO()),
        ):
            try:
                run_local_stack.main()
            except Stop:
                pass
        self.assertEqual(started[0][0], str(server))

    def test_a_failed_fetch_is_a_tool_error(self) -> None:
        model = self.root / "model.gguf"
        model.write_text("stand-in")
        errors = io.StringIO()
        with (
            patch.object(pinned, "pinned_runtime", side_effect=ValueError("no network")),
            patch.object(sys, "argv", ["run_local_stack.py", "--model", str(model)]),
            redirect_stderr(errors),
        ):
            code = run_local_stack.main()
        self.assertEqual(code, run_local_stack.EXIT_TOOL_ERROR)
        self.assertIn("no network", errors.getvalue())

    def test_the_context_budget_runs_use_the_pinned_server_too(self) -> None:
        server = self.root / "pinned-server"
        seen: dict[str, str] = {}

        def popen(_command, *, env, **_):
            seen.update(env)
            raise Stop("not started")

        argv = ["run_t307.py", "--model", str(self.root / "model.gguf")]
        with (
            patch.object(pinned, "pinned_runtime", return_value=server),
            patch.object(sys, "argv", argv),
            patch.object(run_t307.tempfile, "mkdtemp", return_value=str(self.root)),
            patch.object(run_t307.subprocess, "Popen", side_effect=popen),
            self.assertRaises(Stop),
        ):
            run_t307.main()
        self.assertEqual(seen["QUILTOR_AI_BINARY"], str(server))


if __name__ == "__main__":
    unittest.main()
