"""
Installs the local LLM runtime (llama.cpp or MLX) for Quiltor's assistant.

Used two ways:
  - Automatically: server.py calls ensure_installed() once at startup. If
    nothing is installed yet and the console is interactive, it asks once
    before downloading anything; if declined, or the console isn't
    interactive (piped, a service, CI), it stays silent and the assistant
    simply reports itself unavailable, same as today.
  - Directly, for explicit control (CI, troubleshooting, picking a non-
    default model, forcing a backend):
        python3 -m quiltor.infrastructure.inference.installer
        python3 -m quiltor.infrastructure.inference.installer --runtime mlx
        python3 -m quiltor.infrastructure.inference.installer --skip-model
        python3 -m quiltor.infrastructure.inference.installer --model-repo Qwen/Qwen3-4B-GGUF --model-file Qwen3-4B-Q4_K_M.gguf

By default installs llama.cpp + a GGUF model everywhere, or MLX + an MLX
model on Apple Silicon (materially faster there; src/quiltor/infrastructure/inference/select.py
falls back to llama.cpp automatically at runtime if MLX was skipped or
fails). Either way, everything lands under runtime/ and models/ and is
picked up automatically -- no environment variables needed afterwards.

QUILTOR_MODELS_DIR moves only the models: <root>/gguf/*.gguf and
<root>/mlx/<model>/ (see model_store.py). The folder must already exist.

The assistant installer itself uses the standard library for the llama.cpp
path. The optional MLX path creates its own virtual environment
(runtime/mlx-venv) and installs a small set of pinned packages into it; Quiltor
never imports mlx/mlx-lm/llguidance directly.
"""

from __future__ import annotations

import argparse
import contextlib
import functools
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from quiltor import resources
from quiltor.infrastructure.inference import mlx_payload, runtime_payload
from quiltor.infrastructure.inference.archive import extract_archive, locate_expected_files
from quiltor.infrastructure.inference.install_manifest import (
    LLAMA_CPP_RELEASE,
    MAX_HUGGINGFACE_TREE_PAGES,
    PINNED_MODELS,
    ArtifactManifest,
    github_release_api_url,
    github_runtime_artifact,
    huggingface_artifacts,
    huggingface_model_api_url,
    huggingface_repository_revision,
    huggingface_tree_api_url,
    huggingface_tree_next_cursor,
    pinned_model_artifacts,
    safe_relative_path,
)
from quiltor.infrastructure.inference.model_store import ModelsDirError, model_store
from quiltor.infrastructure.inference.runtimes import bundled_runtime_dir, llamacpp, mlx
from quiltor.infrastructure.inference.transfer import download, read_json, read_json_page
from quiltor.infrastructure.platform import capabilities, system
from quiltor.infrastructure.platform.constants import PROCESS_START_UNREADABLE
from quiltor.infrastructure.platform.restore_staging import (
    MIN_AGE_SECONDS,
    process_start,
    process_start_unpinned,
)
from quiltor.infrastructure.platform.runtime_target import is_store_distribution
from quiltor.infrastructure.platform.system import force_utf8_streams, is_apple_silicon

BASE = resources.source_root()
DEFAULT_MODEL_REPO = "Qwen/Qwen3-4B-GGUF"
DEFAULT_MODEL_FILE = "Qwen3-4B-Q4_K_M.gguf"
DEFAULT_MLX_MODEL_REPO = "mlx-community/Qwen3-4B-4bit"
# The MLX sidecar files are resolved where MLX is installed, never at import: they ship
# only with builds that may assemble that runtime (macOS with code download), and every other
# bundle must still import this module (T-235).
MLX_REQUIREMENTS_ASSET = "inference/mlx/requirements.lock"
MLX_BRIDGE_ASSET = "inference/mlx/bridge.py"
# Waits before another try at a file something else holds for a moment, such as a virus scanner.
FILE_RETRY_WAITS = (0.2, 0.5, 1.0, 2.0)
WORKSPACE_NAME = re.compile(r"\.llamacpp-([0-9]+)-([0-9a-f]{12})-[0-9a-f]{8}")


@dataclass(frozen=True, slots=True)
class InstallerPaths:
    """Writable installer destinations owned by one composed application."""

    home: Path
    runtime: Path
    models: Path
    mlx_venv: Path
    mlx_models: Path

    @classmethod
    def from_home(cls, home: Path) -> InstallerPaths:
        root = home.expanduser().resolve()
        runtime = root / "runtime"
        store = model_store(root)
        return cls(root, runtime, store.gguf, runtime / "mlx-venv", store.mlx)


def installer_paths(home: Path | None = None) -> InstallerPaths:
    selected = home or Path(os.environ.get("QUILTOR_HOME", str(BASE)))
    return InstallerPaths.from_home(selected)


def resolve_runtime(choice: str) -> str:
    if choice != "auto":
        return choice
    # A Store build never auto-selects MLX: install_mlx_runtime() below builds a
    # venv and pip-installs into it, which App Store guideline 2.5.2 forbids.
    if is_store_distribution():
        return "llamacpp"
    return "mlx" if is_apple_silicon() else "llamacpp"


def _venv_python(venv_dir: Path) -> Path:
    # venv's own layout, not an OS behaviour -- hence the os_name() check here
    # rather than a helper in src/quiltor/infrastructure/platform/adapters/.
    if system.os_name() == "windows":
        return venv_dir / "Scripts" / "python.exe"
    return venv_dir / "bin" / "python3"


def is_configured(home: Path | None = None) -> bool:
    """True if a runtime is already installed, or explicitly pointed at via env vars."""
    if os.environ.get("QUILTOR_AI_URL") or os.environ.get("QUILTOR_AI_BINARY"):
        return True
    # resolve_binary() prefers a runtime shipped inside the app bundle over the
    # downloaded one, so a Store build counts as configured as soon as the
    # weights are there -- there is no runtime download left to wait for.
    try:
        paths = installer_paths(home)
    except ModelsDirError:
        return False
    if llamacpp.installed_binary(paths.home) is not None and list(paths.models.glob("*.gguf")):
        return True
    if not _venv_python(paths.mlx_venv).exists() or mlx_payload.missing_packages(paths.mlx_venv):
        return False
    return bool(os.environ.get("QUILTOR_AI_MODEL") or mlx_payload.finished_models(paths.mlx_models))


def ensure_installed(home: Path | None = None) -> None:
    """Called by server.py at startup. Prompts once, interactively, if nothing is set up yet."""
    try:
        installer_paths(home)
    except ModelsDirError as exc:
        print(f"  ! {exc}")
        return
    if is_configured(home):
        return
    if sys.stdin is None or not sys.stdin.isatty():
        return  # non-interactive context (piped, a service, CI, a windowed desktop build) -- stay silent
    runtime = resolve_runtime("auto")
    size = "~2.4 GB" if runtime == "mlx" else "~2.5 GB"
    print()
    print("  No local AI assistant found.")
    try:
        answer = (
            input(f"  Set it up now ({runtime} runtime, {size} download)? [y/N] ")
            .strip()
            .casefold()
        )
    except (EOFError, KeyboardInterrupt):
        print()
        answer = ""
    if answer not in ("j", "ja", "y", "yes"):
        print(
            "  Skipped. Quiltor will run without the assistant. Set it up later with: python3 -m quiltor.infrastructure.inference.installer"
        )
        print()
        return
    try:
        install(runtime, home=home)
    except (SystemExit, Exception) as exc:  # noqa: BLE001 - a flaky download must not take the server down
        # Also catches network/subprocess failures (URLError, OSError,
        # CalledProcessError, ...) from download()/install_mlx_runtime() -- a
        # flaky connection during setup must not take the whole server down.
        print(f"  ! Setup failed: {exc}")
        print("  Quiltor will start; the assistant remains inactive until setup succeeds.")
    print()


def install(
    runtime: str,
    *,
    home: Path | None = None,
    model_repo: str = DEFAULT_MODEL_REPO,
    model_file: str = DEFAULT_MODEL_FILE,
    mlx_model_repo: str = DEFAULT_MLX_MODEL_REPO,
    skip_runtime: bool = False,
    skip_model: bool = False,
    skip_smoke_test: bool = False,
    on_progress: Callable[[str, int], None] | None = None,
) -> None:
    paths = installer_paths(home)
    # The web UI starts this on a background thread, where the console is the
    # only place the attempt is recorded at all -- so say what is being set up,
    # and where, before anything reaches for the network.
    print(f"Installing the local assistant ({runtime} runtime) into {paths.home} ...", flush=True)
    if runtime == "mlx":
        if not skip_runtime:
            install_mlx_runtime(on_progress, paths=paths)
        if not skip_model:
            install_mlx_model(mlx_model_repo, on_progress, paths=paths)
        if not skip_runtime and not skip_model and not skip_smoke_test:
            if on_progress:
                on_progress("Smoke test", 0)
            smoke_test_mlx(paths.mlx_models / mlx_model_repo.split("/")[-1], paths=paths)
    else:
        if not skip_runtime:
            install_runtime(on_progress, paths=paths)
        if not skip_model:
            install_model(model_repo, model_file, on_progress, paths=paths)


def platform_asset_pattern() -> re.Pattern[str]:
    # llama.cpp's own release asset naming, which is why this lives here rather
    # than in src/quiltor/infrastructure/platform/adapters/: it is a third-party convention that happens to
    # vary by OS, not an OS behaviour. As of current packaging, Windows ships
    # .zip assets; macOS and Linux ship .tar.gz. Getting the extension wrong
    # means the installer fails outright on that platform (caught in review
    # before this shipped).
    os_name, arch = system.os_name(), system.machine_arch()
    if os_name == "windows":
        return re.compile(rf"win-cpu-{arch}\.zip$")
    if os_name == "macos":
        return re.compile(rf"macos-{arch}\.tar\.gz$")
    if os_name == "linux":
        return re.compile(rf"ubuntu-{arch}\.tar\.gz$")
    raise SystemExit(
        f"Unsupported platform: {os_name}/{arch}. Set QUILTOR_AI_BINARY to a local llama-server build instead."
    )


def latest_release_asset(pattern: re.Pattern[str], binary_name: str) -> ArtifactManifest:
    """Resolve one asset from the deliberately pinned, digest-bearing release."""

    print(f"Resolving llama.cpp {LLAMA_CPP_RELEASE} on GitHub ...", flush=True)
    release = read_json(github_release_api_url())
    if not isinstance(release, dict):
        raise ValueError("llama.cpp release metadata must be an object.")
    return github_runtime_artifact(release, pattern, expected_files=(binary_name,))


def _model_artifacts(repository: str, revision: str = "main") -> dict[str, ArtifactManifest]:
    # A default repository is read at the commit fixed in install_manifest.py, and its
    # files are checked against the digests recorded there, not against the listing
    # alone. A repository the user names (--model-repo) follows its branch instead.
    pin = PINNED_MODELS.get(repository)
    if pin is not None:
        revision = pin.revision
    print(f"Resolving model repository {repository} on Hugging Face ...", flush=True)
    metadata = read_json(huggingface_model_api_url(repository, revision))
    commit = huggingface_repository_revision(metadata)
    if pin is not None and commit != pin.revision:
        raise ValueError(f"Model repository {repository} did not resolve to its pinned commit.")
    if revision != "main" and len(revision) == len(commit) and commit != revision:
        # A pinned commit must come back as itself; anything else is not the file the pin names.
        raise ValueError(f"Model repository {repository} answered {commit}, not {revision}.")
    # Hugging Face serves the file tree one bounded page at a time and points at
    # the next one through a Link header; a repository whose listing is cut short
    # would silently install an incomplete model, so walk it to the end.
    entries: list[Any] = []
    seen: set[str] = set()
    cursor: str | None = None
    for _ in range(MAX_HUGGINGFACE_TREE_PAGES):
        page, link = read_json_page(huggingface_tree_api_url(repository, commit, cursor=cursor))
        if not isinstance(page, list):
            raise ValueError("Model repository metadata must be a list.")
        entries.extend(page)
        cursor = huggingface_tree_next_cursor(link, repository, commit)
        if cursor is None:
            artifacts = huggingface_artifacts(repository, entries, revision=commit)
            if pin is not None:
                return pinned_model_artifacts(repository, artifacts)
            return artifacts
        if cursor in seen:
            raise ValueError("Model repository listing repeated a pagination cursor.")
        seen.add(cursor)
    raise ValueError("Model repository listing is longer than the installer reads.")


def _runtime_payload_files(directory: Path, binary_name: str) -> list[Path]:
    """Allow only the server executable and its runtime libraries."""

    os_name = system.os_name()
    patterns = {
        "windows": re.compile(
            r"(?:llama-server\.exe|(?:ggml|llama|mtmd|libomp)[A-Za-z0-9_.-]*\.dll)",
            re.IGNORECASE,
        ),
        "macos": re.compile(
            r"(?:llama-server|lib(?:ggml|llama|mtmd)[A-Za-z0-9_.-]*\.dylib)",
        ),
        "linux": re.compile(
            r"(?:llama-server|lib(?:ggml|llama|mtmd)[A-Za-z0-9_.-]*\.so(?:\.[0-9]+)*)",
        ),
    }
    selected = patterns.get(os_name)
    if selected is None:
        raise ValueError(f"Unsupported runtime payload platform: {os_name}")
    payload = [
        item
        for item in directory.iterdir()
        if item.is_file() and not item.is_symlink() and selected.fullmatch(item.name)
    ]
    if not any(item.name == binary_name for item in payload):
        raise ValueError("Runtime payload does not contain the expected server executable.")
    return sorted(payload, key=lambda item: item.name.casefold())


def _with_retries(action: Callable[[], object]) -> None:
    for wait in FILE_RETRY_WAITS:
        try:
            action()
            return
        except OSError:
            time.sleep(wait)
    action()


def _runtime_failure(what: str, exc: OSError | None = None) -> SystemExit:
    # The settings show this sentence as it is, so it names the file and the reason but no path.
    reason = f" ({exc.strerror or type(exc).__name__})" if exc is not None else ""
    return SystemExit(f"The assistant runtime was not installed: {what}{reason}. Please try again.")


def _process_token(pid: int) -> str | None:
    return _token_of(process_start(pid))


def _token_of(started: str | None) -> str | None:
    if started is None or started == PROCESS_START_UNREADABLE:
        return started
    return hashlib.sha256(started.encode()).hexdigest()[:12]


def _create_workspace(runtime: Path) -> Path:
    """A folder beside the target, its name saying which process works in it."""
    token = _process_token(os.getpid())
    if token is None or token == PROCESS_START_UNREADABLE:
        token = "0" * 12
    workspace = runtime / f".llamacpp-{os.getpid()}-{token}-{os.urandom(4).hex()}"
    workspace.mkdir()
    return workspace


def _sweep_workspaces(runtime: Path) -> None:
    """Remove what a killed installation left; one that still runs keeps its folder.

    While its pid runs, nothing younger than a day goes: a process of another version may name
    itself differently.
    """
    for item in list(runtime.iterdir()):
        owner = WORKSPACE_NAME.fullmatch(item.name)
        if owner is None or item.is_symlink():
            continue
        try:
            age = time.time() - item.stat().st_mtime
        except OSError:
            continue
        pid = int(owner[1])
        running = _process_token(pid)
        if running is not None and age < MIN_AGE_SECONDS:
            continue
        unknown = running == PROCESS_START_UNREADABLE or owner[2] == "0" * 12
        if running is None or (
            running != owner[2]
            and not unknown
            and _token_of(process_start_unpinned(pid)) not in (PROCESS_START_UNREADABLE, owner[2])
        ):
            shutil.rmtree(item, ignore_errors=True)


def _stage_runtime(payload: list[Path], stage: Path, binary_name: str) -> None:
    """Copy the whole payload into ``stage``; every file of it is required."""
    stage.mkdir()
    sizes: dict[str, int] = {}
    for item in payload:
        try:
            sizes[item.name] = item.stat().st_size
            _with_retries(functools.partial(shutil.copy2, item, stage / item.name))
        except OSError as exc:
            raise _runtime_failure(f"{item.name} could not be copied", exc) from None
    if system.os_name() != "windows":
        binary = stage / binary_name
        binary.chmod(binary.stat().st_mode | stat.S_IEXEC)
    system.strip_quarantine(stage)
    runtime_payload.write_note(stage, sizes)
    missing = runtime_payload.missing_files(stage, binary_name)
    missing = missing or runtime_payload.missing_libraries(stage, binary_name)
    if missing:
        raise _runtime_failure(f"{', '.join(missing)} is missing")


def _publish_runtime(stage: Path, target: Path, aside: Path, binary_name: str) -> Path | None:
    """Put the finished folder in place in one rename; on failure the old one is back.

    An old folder holding only Quiltor's own files goes to ``aside`` and is removed with the
    workspace. One the user changed is kept beside the new one; its place is returned.
    """
    moved = False
    kept: Path | None = None
    try:
        if target.exists():
            if not runtime_payload.missing_files(target, binary_name):
                return None  # another installation finished first
            if runtime_payload.foreign_changes(target):
                kept = _free_name(target.with_name(f"{target.name}.previous"))
                aside = kept
            _with_retries(lambda: target.rename(aside))
            moved = True
        _with_retries(lambda: stage.rename(target))
    except OSError as exc:
        if moved:
            with contextlib.suppress(OSError):
                _with_retries(lambda: aside.rename(target))
        raise _runtime_failure("its folder could not be put in place", exc) from None
    return kept


def _free_name(path: Path) -> Path:
    candidate, number = path, 1
    while candidate.exists() or candidate.is_symlink():
        number += 1
        candidate = path.with_name(f"{path.name}-{number}")
    return candidate


def install_runtime(
    on_progress: Callable[[str, int], None] | None = None,
    *,
    paths: InstallerPaths | None = None,
) -> None:
    selected = paths or installer_paths()
    binary_name = llamacpp.binary_name()
    bundled = bundled_runtime_dir()
    if bundled is not None and (bundled / binary_name).exists():
        # Shipped inside the app bundle (Mac App Store build): there is nothing to
        # download, and downloading an executable here is precisely what guideline
        # 2.5.2 forbids. Model weights are still fetched by install_model().
        print(f"runtime shipped with the app at {bundled / binary_name}, skipping download")
        if on_progress:
            on_progress("Runtime", 100)
        return

    selected.runtime.mkdir(parents=True, exist_ok=True)
    _sweep_workspaces(selected.runtime)
    present = runtime_payload.installed_binary(selected.runtime, binary_name)
    if present is not None:
        print(f"runtime already present at {present}, skipping")
        if on_progress:
            on_progress("Runtime", 100)
        return

    # Past this point we would fetch an executable off the network and run it.
    # The check above -- "is a runtime bundled?" -- happens to prevent that for a
    # correctly built Store package, but it answers a different question, and a
    # build that simply forgot to bundle the binary would sail past it straight
    # into a 2.5.2 violation. Ask the edition directly instead, so the guarantee
    # holds because of the rule rather than by coincidence.
    if not capabilities.allows_code_download():
        raise SystemExit(
            f"This build must not download a runtime (App Store guideline 2.5.2), and no "
            f"llama-server ships inside it. Expected one in {bundled_runtime_dir() or 'the app bundle'}; "
            f"see distribution/README.md on bundling and signing it."
        )

    pattern = platform_asset_pattern()
    artifact = latest_release_asset(pattern, binary_name)
    with tempfile.TemporaryDirectory() as tmp_name:
        tmp = Path(tmp_name)
        # Download and extraction must live in separate directories: several
        # llama.cpp release zips extract flat with no wrapping folder, so if
        # the archive sat in the same directory it would get "found" as a
        # sibling file and copied into runtime/ right along with the binary.
        download_dir, extract_dir = tmp / "download", tmp / "extracted"
        download_dir.mkdir()
        extract_dir.mkdir()
        archive = download_dir / artifact.filename
        download(artifact, archive, artifact.filename, on_progress)
        extract_archive(archive, extract_dir)
        # Match the exact binary name only — a loose "llama-server*" prefix
        # also matches sibling libs like llama-server-impl.dll and can pick
        # the wrong (non-executable) file depending on directory order.
        expected = locate_expected_files(extract_dir, artifact.expected_files)
        found = expected[binary_name]
        # Copy every library next to the binary, not just the binary itself —
        # llama-server is a thin launcher that depends on sibling shared
        # libraries (ggml*/llama* .dll/.so files) to run at all. The copy is
        # finished beside the target and renamed into place, so a half-copied
        # folder is never mistaken for an installed one, and an older install
        # (whose files a running server may hold) is not touched.
        payload = _runtime_payload_files(found.parent, binary_name)
        target = selected.runtime / runtime_payload.FOLDER
        try:
            workspace = _create_workspace(selected.runtime)
        except OSError as exc:
            raise _runtime_failure("its folder could not be created", exc) from None
        try:
            _stage_runtime(payload, workspace / "new", binary_name)
            kept = _publish_runtime(workspace / "new", target, workspace / "old", binary_name)
        except OSError as exc:
            raise _runtime_failure("its files could not be prepared", exc) from None
        finally:
            shutil.rmtree(workspace, ignore_errors=True)
    if kept is not None:
        print(f"Kept the previous runtime folder, which held changed files, at {kept}")
    print(f"Installed {target / binary_name}")


def install_model(
    repo: str,
    filename: str,
    on_progress: Callable[[str, int], None] | None = None,
    *,
    paths: InstallerPaths | None = None,
    revision: str | None = None,
) -> None:
    """Fetch one GGUF file; ``revision`` pins the repository commit (default: its main branch)."""
    selected = paths or installer_paths()
    relative = safe_relative_path(filename)
    if len(relative.parts) != 1:
        raise ValueError("GGUF model filename must not contain directories.")
    artifacts = _model_artifacts(repo) if revision is None else _model_artifacts(repo, revision)
    artifact = artifacts.get(filename)
    if artifact is None:
        raise ValueError(f"Model file {filename!r} is not published by {repo}.")
    # parents=True is safe: the model root itself was checked to exist, so only
    # the gguf/ level below it (or <home>/models by default) can be created here.
    selected.models.mkdir(parents=True, exist_ok=True)
    target = selected.models / relative.name
    if target.exists():
        print(f"model already present at {target}, skipping")
        if on_progress:
            on_progress("Model", 100)
        return
    download(artifact, target, filename, on_progress)
    print(f"Installed {target}")


def install_mlx_runtime(
    on_progress: Callable[[str, int], None] | None = None,
    *,
    paths: InstallerPaths | None = None,
) -> None:
    selected = paths or installer_paths()
    if is_store_distribution():
        # Creating a venv and pip-installing into it downloads and runs executable
        # code, which App Store guideline 2.5.2 forbids outright. Refuse loudly
        # rather than let a Store build ship something that fails review -- the
        # bundled llama.cpp runtime covers Apple Silicon here, just more slowly.
        raise SystemExit(
            "The Mac App Store build cannot install the MLX runtime (App Store guideline 2.5.2). Use --runtime llamacpp."
        )
    if not is_apple_silicon():
        raise SystemExit(
            "MLX is only supported on Apple Silicon Macs. Use --runtime llamacpp instead."
        )
    venv_python = _venv_python(selected.mlx_venv)
    # An interrupted pip run leaves the interpreter without its packages; both steps below
    # then run again over the folder and add what is missing.
    if venv_python.exists() and not mlx_payload.missing_packages(selected.mlx_venv):
        print(f"MLX runtime already present at {venv_python}, skipping")
        if on_progress:
            on_progress("Runtime", 100)
        return
    if on_progress:
        on_progress("Runtime", 0)
    print(f"Creating MLX virtual environment at {selected.mlx_venv} ...")
    subprocess.run([sys.executable, "-m", "venv", str(selected.mlx_venv)], check=True)
    _set_unrecorded_aside(selected.mlx_venv)
    print("Installing MLX runtime packages (mlx, mlx-lm, llguidance) ...")
    # One install from the lock, pip itself included: --require-hashes binds every
    # package to the hashes in the repository, so a replaced upload on PyPI fails
    # instead of running on the user's Mac. --only-binary=:all: turns "no Xcode
    # command line tools" into an immediate, legible pip error instead of a
    # 40-minute failed source build.
    subprocess.run(
        [
            str(venv_python),
            "-m",
            "pip",
            "install",
            "--require-hashes",
            "--only-binary=:all:",
            "-r",
            str(resources.sidecar_asset(MLX_REQUIREMENTS_ASSET)),
        ],
        check=True,
    )
    _repair_mlx_packages(venv_python, selected.mlx_venv)
    print(f"Installed MLX runtime at {selected.mlx_venv}")
    if on_progress:
        on_progress("Runtime", 100)


def _set_unrecorded_aside(venv: Path) -> None:
    """Move the dist-info of a package pip left without RECORD out of the environment.

    pip cannot uninstall such a package, so an install of a newer version from the lock would
    fail on every try. Without its dist-info pip installs over it; the folder is kept, not
    deleted, and nothing else in the environment is touched.
    """
    for info in mlx_payload.unrecorded(venv):
        aside = _free_name(venv / "unrecorded-dist-info" / info.name)
        aside.parent.mkdir(exist_ok=True)
        print(f"Setting aside {info.name}, which pip left without RECORD, at {aside}")
        info.rename(aside)


def _repair_mlx_packages(venv_python: Path, venv: Path) -> None:
    """Reinstall what pip calls present but left unrecorded; fail if it is still missing."""
    missing = mlx_payload.missing_packages(venv)
    if not missing:
        return
    # pip answers "already satisfied" for a package without RECORD, and refuses to uninstall
    # it for --force-reinstall ("no RECORD file was found"). --ignore-installed writes the
    # package over the old one without uninstalling, from the same hash-bound lock, and
    # leaves one dist-info with its RECORD.
    print(f"Reinstalling incomplete MLX packages: {', '.join(missing)} ...")
    lock = resources.sidecar_asset(MLX_REQUIREMENTS_ASSET).read_text(encoding="utf-8")
    with tempfile.TemporaryDirectory() as folder:
        requirements = Path(folder) / "repair.txt"
        requirements.write_text(_lock_entries(lock, missing), encoding="utf-8")
        subprocess.run(
            [
                str(venv_python),
                "-m",
                "pip",
                "install",
                "--require-hashes",
                "--only-binary=:all:",
                "--ignore-installed",
                "--no-deps",
                "-r",
                str(requirements),
            ],
            check=True,
        )
    still = mlx_payload.missing_packages(venv)
    if still:
        raise SystemExit(
            f"The MLX runtime was not installed: {', '.join(still)} is incomplete. Please try again."
        )


def _lock_entries(lock: str, packages: list[str]) -> str:
    """The entries of the lock, hashes included, that install the named packages."""

    def normal(name: str) -> str:
        return re.sub(r"[-_.]+", "_", name).casefold()

    wanted = {normal(name) for name in packages}
    entries: list[str] = []
    keep = False
    for line in lock.splitlines():
        if line and not line[0].isspace() and not line.startswith("#"):
            keep = normal(re.split(r"[=<>!~ ;\\[]", line, maxsplit=1)[0]) in wanted
        if keep and not line.startswith("#"):
            entries.append(line)
    return "\n".join(entries) + "\n"


def install_mlx_model(
    repo: str,
    on_progress: Callable[[str, int], None] | None = None,
    *,
    paths: InstallerPaths | None = None,
) -> None:
    selected = paths or installer_paths()
    # Resolving metadata validates the repository identifier and pins its
    # mutable branch name to a concrete commit before any file URL is built.
    repository_leaf = safe_relative_path(repo.split("/")[-1]).name
    target_dir = selected.mlx_models / repository_leaf
    if (
        target_dir.exists()
        and any(target_dir.iterdir())
        and not mlx_payload.model_unfinished(target_dir)
    ):
        print(f"MLX model already present at {target_dir}, skipping")
        if on_progress:
            on_progress("Model", 100)
        return
    print(f"Fetching file list for {repo} ...")
    artifacts = _model_artifacts(repo)
    files = sorted(artifacts)
    target_dir.mkdir(parents=True, exist_ok=True)
    unfinished = target_dir / mlx_payload.UNFINISHED
    unfinished.touch()
    for index, filename in enumerate(files):
        relative = safe_relative_path(filename)
        dest = target_dir.joinpath(*relative.parts)
        if dest.exists():
            print(f"  {filename} already present, skipping")
            continue
        # Coarse per-file progress (no aggregate byte count across all files known
        # upfront) -- good enough to show the UI something is happening.
        base_pct = index * 100 // len(files)
        download(
            artifacts[filename],
            dest,
            filename,
            (lambda label, pct, base=base_pct: on_progress(label, base + pct // len(files)))
            if on_progress
            else None,
        )
    unfinished.unlink(missing_ok=True)
    # The repository may not publish what the folder still waits for (an index of an older,
    # split upload beside a whole file); then installing again would not help either.
    left = mlx_payload.unfinished_files(target_dir)
    if left:
        raise SystemExit(
            f"The MLX model {repository_leaf} is still incomplete: {', '.join(left)} is missing "
            f"and is not published by {repo}. Move the folder {repository_leaf} out of the MLX "
            "models folder and install again."
        )
    print(f"Installed MLX model at {target_dir}")


def smoke_test_mlx(
    model_dir: Path,
    timeout: float = 120,
    *,
    paths: InstallerPaths | None = None,
) -> None:
    # Starting the process is not the same as it working -- this project has
    # already shipped a runtime that "started" but couldn't actually do
    # anything twice in one session (a wrong binary, an unenforced schema).
    # Run one real, schema-constrained request before declaring success.
    port = 18732
    venv_python = _venv_python((paths or installer_paths()).mlx_venv)
    print("Smoke-testing the MLX bridge (this loads the model once, may take a minute) ...")
    process = subprocess.Popen(
        [
            str(venv_python),
            str(resources.sidecar_asset(MLX_BRIDGE_ASSET)),
            "--model",
            str(model_dir),
            "--host",
            "127.0.0.1",
            "--port",
            str(port),
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        env={**os.environ, **mlx.SIDECAR_ENV},
    )
    try:
        deadline = time.monotonic() + timeout
        ready = False
        while time.monotonic() < deadline:
            if process.poll() is not None:
                output = process.stdout.read() if process.stdout else ""
                raise SystemExit(
                    f"MLX bridge exited during startup (code {process.returncode}):\n{output}"
                )
            try:
                with urllib.request.urlopen(
                    f"http://127.0.0.1:{port}/health", timeout=1
                ) as response:
                    if response.status == 200:
                        ready = True
                        break
            except Exception:  # noqa: BLE001, S110 - a failed readiness probe is retried
                pass
            time.sleep(1)
        if not ready:
            raise SystemExit(
                f"MLX bridge did not become healthy within {timeout:.0f}s. Check data/mlx-server.log once server.py is running, or re-run with --skip-smoke-test to skip this check."
            )
        schema = {
            "type": "object",
            "required": ["ok"],
            "additionalProperties": False,
            "properties": {"ok": {"type": "boolean"}},
        }
        payload = {
            "model": "local",
            "stream": False,
            "max_tokens": 50,
            "messages": [
                {
                    "role": "user",
                    "content": 'Reply with the JSON object {"ok": true} and nothing else. /no_think',
                }
            ],
            "response_format": {
                "type": "json_schema",
                "json_schema": {"name": "smoke_test", "strict": True, "schema": schema},
            },
        }
        request = urllib.request.Request(
            f"http://127.0.0.1:{port}/v1/chat/completions",
            data=json.dumps(payload).encode(),
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(request, timeout=60) as response:
            result = json.load(response)
        content = json.loads(result["choices"][0]["message"]["content"])
        if content != {"ok": True}:
            raise SystemExit(
                f"MLX bridge responded but not with the schema-constrained value expected: {content!r}"
            )
        print("MLX bridge smoke test passed: model loaded and schema-constrained output verified.")
    finally:
        process.terminate()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()


def _cli() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument(
        "--runtime",
        choices=["auto", "llamacpp", "mlx"],
        default="auto",
        help="which backend to install (default: mlx on Apple Silicon, llama.cpp everywhere else)",
    )
    parser.add_argument("--skip-runtime", action="store_true", help="do not download the runtime")
    parser.add_argument("--skip-model", action="store_true", help="do not download the model")
    parser.add_argument(
        "--skip-smoke-test",
        action="store_true",
        help="skip the post-install MLX verification request (llama.cpp path has no smoke test)",
    )
    parser.add_argument(
        "--model-repo",
        default=DEFAULT_MODEL_REPO,
        help="Hugging Face repo id holding the GGUF file (llama.cpp path)",
    )
    parser.add_argument(
        "--model-file",
        default=DEFAULT_MODEL_FILE,
        help="GGUF filename inside the model repo (llama.cpp path)",
    )
    parser.add_argument(
        "--mlx-model-repo",
        default=DEFAULT_MLX_MODEL_REPO,
        help="Hugging Face repo id holding the MLX model (mlx path)",
    )
    args = parser.parse_args()

    runtime = resolve_runtime(args.runtime)
    print(f"Runtime: {runtime}" + (" (auto-detected)" if args.runtime == "auto" else ""))
    install(
        runtime,
        model_repo=args.model_repo,
        model_file=args.model_file,
        mlx_model_repo=args.mlx_model_repo,
        skip_runtime=args.skip_runtime,
        skip_model=args.skip_model,
        skip_smoke_test=args.skip_smoke_test,
    )
    print("\nDone. Start Quiltor with: python3 apps/web/server.py")


if __name__ == "__main__":
    force_utf8_streams()
    try:
        _cli()
    except KeyboardInterrupt:
        sys.exit(130)
