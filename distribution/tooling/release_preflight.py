#!/usr/bin/env python3
"""Run every portable release gate and artifact build before a version changes.

This deliberately does not call ``set_version.py``: the dependency points in one
direction only, so invoking the bump directly or through npm can never recurse.
Docker, ``build``, ``hatchling`` and ``editables`` are required deliberately: wheel, sdist and
both OCI images are portable release artifacts, not post-version best efforts.
"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import os
import platform
import re
import shutil
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid
from importlib import metadata
from pathlib import Path
from tempfile import TemporaryDirectory, mkdtemp
from typing import Any

import release_manifest
from container_contract import reference as container_base_image

REPO_ROOT = Path(__file__).resolve().parents[2]
TOOLCHAIN_LOCK = REPO_ROOT / "distribution" / "toolchains.json"
_TOOLCHAINS = json.loads(TOOLCHAIN_LOCK.read_text(encoding="utf-8"))
_RELEASE_TOOLCHAINS = _TOOLCHAINS["releaseToolchains"]
PYTHON_PACKAGE_PLAYWRIGHT = _TOOLCHAINS["artifactRuntimes"]["pythonPackage"]["playwright"]
PINNED_PYTHON_BUILD_TOOLS = {
    name: _TOOLCHAINS["pythonBuildTools"][name]
    for name in ("build", "editables", "hatchling", "ruff")
}


class PreflightError(RuntimeError):
    """A release gate could not run or did not pass."""


# The steps the release workflow may leave out because its called full test matrix runs them on
# the same commit: label -> (test.yml job, lines that job must run). workflow_contract.py holds
# test.yml to every line, so a step is only skipped where the matrix provably runs it. Anything
# not listed here runs in every scope.
COVERAGE: dict[str, tuple[str, tuple[str, ...]]] = {
    "Backend suite": (
        "backend",
        ("run: python -m unittest discover -s tests/python -t tests/python -v",),
    ),
    "CLI host suite with declared dependencies": (
        "backend",
        ('run: python -m unittest discover -s tests/python -t tests/python -p "test_cli_*.py" -v',),
    ),
    "Repository formatting": ("frontend", ("run: npm run check",)),
    "Portable core formatting": ("portable-core", ("run: cargo --locked fmt --check",)),
    "Portable core lints": (
        "portable-core",
        ("run: cargo --locked clippy --workspace --all-targets -- -D warnings",),
    ),
    "Portable core tests": (
        "portable-core",
        ("run: cargo --locked test --workspace --all-targets",),
    ),
    "Frontend unit suite": ("frontend", ("run: npx vitest run",)),
    "Frontend gates and production build": ("frontend", ("run: npm run check",)),
    "Committed dist matches the production build": (
        "frontend",
        ("if ! git diff --quiet -- dist; then",),
    ),
    "Playwright browser suite": (
        "browser-e2e-shards",
        ('node tools/dev/test-shards.mjs select --os linux --slots 6 --slot "$SLOT"',),
    ),
}
COVERED_BY_FULL_MATRIX = frozenset(COVERAGE)
SCOPES = ("full", "ci")
CI_SCOPE_FLAG = "--ci-release-scope"
CI_SCOPE_WORKFLOW = "/.github/workflows/release.yml@"


def _require_release_workflow() -> None:
    """The CI scope only holds where release.yml also calls the full test matrix."""

    if os.environ.get("GITHUB_ACTIONS") != "true" or CI_SCOPE_WORKFLOW not in os.environ.get(
        "GITHUB_WORKFLOW_REF", ""
    ):
        raise PreflightError(
            f"{CI_SCOPE_FLAG} is reserved for release.yml; it relies on the called full test matrix"
        )


def _skip(label: str) -> None:
    print(f"\n==> Skipped (covered by the called full test matrix): {label}", flush=True)


WRITING_DATA_LABEL = "Pinned writing data asset is published and matches"


class _KeepHeadRedirect(urllib.request.HTTPRedirectHandler):
    """Follows a redirect with the method it was given when that is HEAD.

    urllib turns every redirected request into a GET, and GitHub answers a release asset with a
    302 to its storage: the HEAD would start the download it is meant to avoid.
    """

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        follow = super().redirect_request(req, fp, code, msg, headers, newurl)
        if follow is None or req.get_method() != "HEAD":
            return follow
        return urllib.request.Request(
            follow.full_url,
            headers=dict(follow.header_items()),
            origin_req_host=req.origin_req_host,
            unverifiable=True,
            method="HEAD",
        )


def _open_head(url: str, timeout: float):
    request = urllib.request.Request(url, method="HEAD")
    return urllib.request.build_opener(_KeepHeadRedirect).open(request, timeout=timeout)


def _check_pinned_writing_data(data: Any = release_manifest._UNSET, timeout: float = 60.0) -> None:
    """The asset the registry pins must be downloadable and carry the pinned bytes and digest.

    Not covered by the test matrix, so it runs in every scope. Without a pin there is nothing
    to fetch, and the check says so instead of touching the network.
    """

    try:
        assets = release_manifest.data_asset_records(data)
    except release_manifest.ManifestError as error:
        raise PreflightError(f"{WRITING_DATA_LABEL}: {error}") from error
    print(f"\n==> {WRITING_DATA_LABEL}", flush=True)
    if not assets:
        print("no writing data pinned (registry DATA is None); nothing to fetch", flush=True)
        return
    for asset in assets:
        url, expected_bytes = str(asset["url"]), asset["bytes"]
        try:
            with _open_head(url, timeout) as response:
                status = response.status
                length = response.headers.get("Content-Length")
            if status != 200:
                raise PreflightError(f"{WRITING_DATA_LABEL}: HEAD {url} answered {status}")
            if length is None or not length.isdigit() or int(length) != expected_bytes:
                raise PreflightError(
                    f"{WRITING_DATA_LABEL}: {url} has Content-Length {length}, "
                    f"the registry pins {expected_bytes}"
                )
            digest = hashlib.sha256()
            received = 0
            with urllib.request.urlopen(url, timeout=timeout) as response:
                for chunk in iter(lambda: response.read(1024 * 1024), b""):
                    received += len(chunk)
                    digest.update(chunk)
        except (urllib.error.URLError, OSError) as error:
            raise PreflightError(f"{WRITING_DATA_LABEL}: cannot fetch {url}: {error}") from error
        if received != expected_bytes or digest.hexdigest() != asset["sha256"]:
            raise PreflightError(
                f"{WRITING_DATA_LABEL}: {url} does not match the pinned bytes and sha256"
            )
        print(f"{asset['name']}: {received} bytes, sha256 matches", flush=True)


def _npm_executable() -> str:
    executable = shutil.which("npm.cmd" if os.name == "nt" else "npm") or shutil.which("npm")
    if executable is None:
        raise PreflightError("npm is required for the frontend release gates but was not found.")
    return executable


def _cargo_executable() -> str:
    executable = shutil.which("cargo.exe" if os.name == "nt" else "cargo") or shutil.which("cargo")
    if executable is None:
        raise PreflightError(
            "Rust/Cargo is required for the portable-core release gates. "
            "Install a Rust toolchain before raising Quiltor's version."
        )
    return executable


def _docker_executable() -> str:
    executable = shutil.which("docker.exe" if os.name == "nt" else "docker") or shutil.which(
        "docker"
    )
    if executable is None:
        raise PreflightError(
            "Docker is required to build both portable release containers before raising "
            "Quiltor's version. Install Docker and start its engine."
        )
    return executable


def _require_pinned_python_build_tools() -> None:
    """Reject local release builds that use a drifting packaging toolchain."""

    for package, expected in PINNED_PYTHON_BUILD_TOOLS.items():
        try:
            installed = metadata.version(package)
        except metadata.PackageNotFoundError as error:
            raise PreflightError(
                f"{package}=={expected} is required for release builds but is not installed."
            ) from error
        if installed != expected:
            raise PreflightError(
                f"{package}=={expected} is required for release builds; found {installed}."
            )


def _version_output(command: list[str], label: str) -> str:
    try:
        result = subprocess.run(command, check=False, capture_output=True, text=True)
    except OSError as error:
        raise PreflightError(f"Cannot inspect the {label} release toolchain: {error}") from error
    if result.returncode:
        raise PreflightError(f"Cannot inspect the {label} release toolchain.")
    return (result.stdout or result.stderr).strip()


def _require_pinned_runtime_toolchains(cargo: str) -> None:
    """A local version bump must use the same exact runtimes as release CI."""

    expected_python = _RELEASE_TOOLCHAINS["python"]
    if platform.python_version() != expected_python:
        raise PreflightError(
            f"Python {expected_python} is required for release preflight; "
            f"found {platform.python_version()}."
        )
    node = shutil.which("node.exe" if os.name == "nt" else "node") or shutil.which("node")
    if node is None:
        raise PreflightError("Node.js is required for release preflight but was not found.")
    actual_node = _version_output([node, "--version"], "Node.js").removeprefix("v")
    if actual_node != _RELEASE_TOOLCHAINS["node"]:
        raise PreflightError(
            f"Node.js {_RELEASE_TOOLCHAINS['node']} is required for release preflight; "
            f"found {actual_node}."
        )
    actual_npm = _version_output([_npm_executable(), "--version"], "npm")
    if actual_npm != _RELEASE_TOOLCHAINS["npm"]:
        raise PreflightError(
            f"npm {_RELEASE_TOOLCHAINS['npm']} is required for release preflight; "
            f"found {actual_npm}."
        )
    cargo_output = _version_output([cargo, "--version"], "Rust/Cargo")
    match = re.match(r"cargo\s+([0-9]+\.[0-9]+\.[0-9]+)\b", cargo_output)
    if match is None or match.group(1) != _RELEASE_TOOLCHAINS["rust"]:
        found = match.group(1) if match else cargo_output
        raise PreflightError(
            f"Rust/Cargo {_RELEASE_TOOLCHAINS['rust']} is required for release preflight; "
            f"found {found}."
        )


def _run(
    label: str,
    command: list[str],
    repo_root: Path,
    env: dict[str, str] | None = None,
) -> None:
    print(f"\n==> {label}", flush=True)
    print("    " + " ".join(command), flush=True)
    try:
        result = subprocess.run(command, cwd=repo_root, env=env, check=False)
    except OSError as error:
        raise PreflightError(f"{label} could not start: {error}") from error
    if result.returncode:
        raise PreflightError(f"{label} failed with exit code {result.returncode}.")


def _free_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.bind(("127.0.0.1", 0))
        return int(listener.getsockname()[1])


def _wait_for_server(process: subprocess.Popen[bytes], url: str, timeout: float = 20.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise PreflightError(
                f"The local server for Playwright exited early with code {process.returncode}."
            )
        try:
            with urllib.request.urlopen(url, timeout=0.5) as response:
                if response.status < 500:
                    return
        except (OSError, urllib.error.URLError):
            time.sleep(0.1)
    raise PreflightError(f"The local server for Playwright did not become ready at {url}.")


def _stop_server(process: subprocess.Popen[bytes]) -> None:
    if process.poll() is not None:
        return
    if os.name == "nt":
        try:
            result = subprocess.run(
                ["taskkill.exe", "/PID", str(process.pid), "/T", "/F"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=False,
            )
        except OSError as error:
            raise PreflightError(
                f"The Playwright server process tree could not be stopped: {error}"
            ) from error
        if result.returncode and process.poll() is None:
            raise PreflightError(
                "The Playwright server process tree could not be stopped by taskkill."
            )
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired as error:
            raise PreflightError(
                "The Playwright server process tree did not stop within 10 seconds."
            ) from error
        return
    process.terminate()
    try:
        process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait(timeout=5)


def _remove_temporary_data(directory: Path, timeout: float = 10.0) -> None:
    """Remove test data after Windows has released terminated child handles."""

    deadline = time.monotonic() + timeout
    while True:
        try:
            shutil.rmtree(directory)
            return
        except FileNotFoundError:
            return
        except PermissionError as error:
            if time.monotonic() >= deadline:
                raise PreflightError(
                    f"Temporary release data remained locked after {timeout:g} seconds: {directory}"
                ) from error
            time.sleep(0.1)


def _remove_preflight_images(docker: str, tags: list[str], repo_root: Path) -> None:
    """Best-effort cleanup of only the uniquely named images this run created."""

    with contextlib.suppress(OSError):
        subprocess.run(
            [docker, "image", "rm", "--force", *tags],
            cwd=repo_root,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )


def _run_browser_suite(repo_root: Path, *, python: str, npm: str) -> None:
    """Run browser gates without inheriting local inference or double-cleaning data."""

    port = _free_loopback_port()
    base_url = f"http://127.0.0.1:{port}"
    server_command = [python, "apps/web/server.py", str(port), "--no-open"]
    print("\n==> Start local server for browser suite", flush=True)
    print("    " + " ".join(server_command), flush=True)
    data_directory = Path(mkdtemp(prefix="quiltor-release-preflight-"))
    server: subprocess.Popen[bytes] | None = None
    primary_error: PreflightError | None = None
    cleanup_errors: list[PreflightError] = []
    try:
        server_environment = os.environ.copy()
        server_environment["QUILTOR_DATA_DIR"] = str(data_directory)
        # Settings and sign-ins too; a model folder of this machine is not the run's to touch.
        server_environment["QUILTOR_HOME"] = str(data_directory)
        server_environment.pop("QUILTOR_MODELS_DIR", None)
        # Product/design browser gates do not exercise a real model. An explicit
        # endpoint uses the existing external-runtime contract and prevents a
        # checkout's installed multi-gigabyte model from starting in the preflight.
        server_environment["QUILTOR_AI_URL"] = "http://127.0.0.1:1"
        try:
            server = subprocess.Popen(
                server_command,
                cwd=repo_root,
                env=server_environment,
            )
        except OSError as error:
            raise PreflightError(
                f"The local server for Playwright could not start: {error}"
            ) from error
        _wait_for_server(server, f"{base_url}/api/version")
        environment = os.environ.copy()
        environment["PLAYWRIGHT_BASE_URL"] = base_url
        _run("Playwright browser suite", [npm, "run", "test:e2e"], repo_root, environment)
    except PreflightError as error:
        primary_error = error
    finally:
        if server is not None:
            try:
                _stop_server(server)
            except PreflightError as error:
                cleanup_errors.append(error)
        try:
            _remove_temporary_data(data_directory)
        except PreflightError as error:
            cleanup_errors.append(error)

    if primary_error is not None:
        if cleanup_errors:
            details = "; ".join(str(error) for error in cleanup_errors)
            raise PreflightError(
                f"{primary_error} Cleanup also failed: {details}"
            ) from primary_error
        raise primary_error
    if cleanup_errors:
        if len(cleanup_errors) == 1:
            raise cleanup_errors[0]
        details = "; ".join(str(error) for error in cleanup_errors)
        raise PreflightError(f"Browser preflight cleanup failed: {details}") from cleanup_errors[0]


def _built_wheel(directory: str | Path) -> Path:
    wheels = list(Path(directory).glob("*.whl"))
    if len(wheels) != 1:
        raise PreflightError("Python package build did not produce exactly one wheel.")
    return wheels[0]


def _run_portable_artifact_builds(
    repo_root: Path,
    *,
    python: str,
    docker: str,
    environment: dict[str, str],
) -> None:
    """Build and inspect every release artifact that is host-independent."""

    with TemporaryDirectory(prefix="quiltor-package-preflight-") as package_directory:
        _run(
            "Build Python wheel and source distribution",
            [
                python,
                "-m",
                "build",
                "--no-isolation",
                "--outdir",
                package_directory,
            ],
            repo_root,
            environment,
        )
        _run(
            "Verify packaged Python runtime contracts",
            [
                python,
                "distribution/tooling/artifact_profile.py",
                package_directory,
                "--profile",
                "python-package",
            ],
            repo_root,
            environment,
        )
        wheel = _built_wheel(package_directory)
        smoke_environment = Path(package_directory) / "wheel-smoke"
        _run(
            "Create isolated Python wheel smoke environment",
            [python, "-m", "venv", str(smoke_environment)],
            repo_root,
            environment,
        )
        smoke_python = (
            smoke_environment / "Scripts" / "python.exe"
            if os.name == "nt"
            else smoke_environment / "bin" / "python"
        )
        _run(
            "Install isolated Python wheel without checkout imports",
            [
                str(smoke_python),
                "-m",
                "pip",
                "install",
                "--disable-pip-version-check",
                "--no-deps",
                str(wheel),
            ],
            repo_root,
            environment,
        )
        isolated_environment = environment.copy()
        isolated_environment.pop("PYTHONPATH", None)
        _run(
            "Smoke installed Python wheel resources and unavailable PDF fallback",
            [
                str(smoke_python),
                "-c",
                (
                    "from quiltor import resources; "
                    "from quiltor.infrastructure.pdf import "
                    "python_package_renderer, unavailable; "
                    "assert resources.version_file().is_file(); "
                    "assert resources.web_assets().is_dir(); "
                    "assert resources.sidecar_asset('pdf/render-book-pdf.mjs').is_file(); "
                    "assert resources.license_file().is_file(); "
                    "assert resources.third_party_notices().is_file(); "
                    "assert resources.mcp_tools_contract().is_file(); "
                    "assert python_package_renderer() is unavailable.render"
                ),
            ],
            repo_root,
            isolated_environment,
        )
        _run(
            "Install isolated wheel browser PDF extra",
            [
                str(smoke_python),
                "-m",
                "pip",
                "install",
                "--disable-pip-version-check",
                "--only-binary=:all:",
                f"quiltor[browser-pdf] @ {wheel.resolve().as_uri()}",
            ],
            repo_root,
            isolated_environment,
        )
        _run(
            "Smoke installed wheel browser PDF selector",
            [
                str(smoke_python),
                "-c",
                (
                    "from importlib import metadata; "
                    "from quiltor.infrastructure.pdf import "
                    "python_package_renderer, system_browser; "
                    f"assert metadata.version('playwright') == "
                    f"{PYTHON_PACKAGE_PLAYWRIGHT!r}; "
                    "assert python_package_renderer() is system_browser.render"
                ),
            ],
            repo_root,
            isolated_environment,
        )

    identifier = uuid.uuid4().hex
    version = (repo_root / "VERSION").read_text(encoding="utf-8").strip()
    web_runtime_base = container_base_image("webRuntime")
    node_base = container_base_image("nodeBuild")
    app_image = f"quiltor-release-preflight-app:{identifier}"
    backup_image = f"quiltor-release-preflight-backup:{identifier}"
    try:
        _run(
            "Build self-hosted app container",
            [
                docker,
                "build",
                "--build-arg",
                f"QUILTOR_VERSION={version}",
                "--build-arg",
                f"WEB_RUNTIME_BASE_IMAGE={web_runtime_base}",
                "--build-arg",
                f"NODE_BASE_IMAGE={node_base}",
                "--tag",
                app_image,
                ".",
            ],
            repo_root,
            environment,
        )
        _run(
            "Verify self-hosted image runtime contract",
            [
                docker,
                "run",
                "--rm",
                "--entrypoint",
                "python3",
                app_image,
                "-c",
                (
                    "import json, os, pathlib; "
                    "p=json.load(open('/app/src/quiltor/infrastructure/platform/"
                    "quiltor-build-profile.json')); "
                    "assert p['id']=='web-self-hosted'; "
                    "assert pathlib.Path('/app/LICENSE').is_file(); "
                    "assert pathlib.Path('/app/THIRD-PARTY-NOTICES.md').is_file(); "
                    "assert pathlib.Path('/app/VERSION').read_text().strip(); "
                    "assert os.getuid()!=0"
                ),
            ],
            repo_root,
            environment,
        )
        _run(
            "Verify self-hosted Chromium-only PDF runtime",
            [
                docker,
                "run",
                "--rm",
                "--entrypoint",
                "node",
                app_image,
                "-e",
                (
                    "const fs=require('fs'); const {chromium}=require('playwright'); "
                    "const entries=fs.readdirSync('/ms-playwright'); "
                    "if(entries.some(name=>/^(ffmpeg|firefox|webkit|chromium)-/.test(name))) "
                    "throw new Error('unused browser payload'); "
                    "(async()=>{const browser=await chromium.launch({headless:true}); try { "
                    "const page=await browser.newPage(); "
                    "await page.setContent('<main>Quiltor PDF smoke</main>'); "
                    "const pdf=await page.pdf(); "
                    "if(pdf.subarray(0,5).toString()!=='%PDF-') "
                    "throw new Error('invalid PDF output'); "
                    "} finally { await browser.close(); }})()"
                    ".catch(error=>{console.error(error); process.exit(1)})"
                ),
            ],
            repo_root,
            environment,
        )
        _run(
            "Build backup-service container",
            [
                docker,
                "build",
                "--file",
                "services/backup-server/Dockerfile",
                "--tag",
                backup_image,
                ".",
            ],
            repo_root,
            environment,
        )
        _run(
            "Verify backup-service container payload and user",
            [
                docker,
                "run",
                "--rm",
                "--entrypoint",
                "python3",
                backup_image,
                "-c",
                (
                    "import json, os, pathlib; "
                    "p=pathlib.Path('/app/server.py'); assert p.is_file(); "
                    "c=pathlib.Path('/app/quiltor/application/backup_manifest.py'); "
                    "assert c.is_file(); compile(p.read_text(encoding='utf-8'), str(p), 'exec'); "
                    "a=json.load(open('/app/quiltor-backup-service.json')); "
                    "assert a['id']=='quiltor-backup-service'; "
                    "assert a['role']=='backup-service'; "
                    "files={str(p.relative_to('/app')).replace('\\\\','/') for p in "
                    "pathlib.Path('/app').rglob('*') if p.is_file()}; "
                    "assert files==set(a['payload']); "
                    "__import__('quiltor.application.backup_manifest'); assert os.getuid()!=0"
                ),
            ],
            repo_root,
            environment,
        )
    finally:
        _remove_preflight_images(docker, [app_image, backup_image], repo_root)


def run_preflight(repo_root: Path = REPO_ROOT, *, scope: str = "full") -> None:
    """
    Run all cross-platform test suites and builds, raising on the first failure.

    The "ci" scope leaves out COVERED_BY_FULL_MATRIX and is only accepted inside release.yml.
    """

    if scope not in SCOPES:
        raise PreflightError(f"Unknown preflight scope: {scope}")
    if scope == "ci":
        _require_release_workflow()
    skipped = COVERED_BY_FULL_MATRIX if scope == "ci" else frozenset()
    npm = _npm_executable()
    cargo = _cargo_executable()
    docker = _docker_executable()
    _require_pinned_runtime_toolchains(cargo)
    _require_pinned_python_build_tools()
    python = sys.executable
    check_environment = os.environ.copy()
    source_root = str(repo_root / "src")
    existing_python_path = check_environment.get("PYTHONPATH", "")
    check_environment["PYTHONPATH"] = source_root + (
        os.pathsep + existing_python_path if existing_python_path else ""
    )
    checks = [
        (
            "Immutable workflow dependencies and publication boundary",
            [python, "distribution/tooling/workflow_contract.py", "check"],
        ),
        (
            "Digest-bound container bases and payloads",
            [python, "distribution/tooling/container_contract.py", "check"],
        ),
        (
            "Hash-pinned release dependency locks",
            [python, "distribution/tooling/dependency_lock_contract.py", "check"],
        ),
        (
            "Versioned cross-runtime contracts",
            [npm, "run", "check:contracts"],
        ),
        (
            "Distribution profiles, entitlements and release versions",
            [python, "distribution/tooling/profile_contract.py", "check-release"],
        ),
        (
            "Backend suite",
            [
                python,
                "-m",
                "unittest",
                "discover",
                "-s",
                "tests/python",
                "-t",
                "tests/python",
                "-v",
            ],
        ),
        (
            "CLI dependency availability",
            [
                python,
                "-c",
                (
                    "from importlib.metadata import version; import typer; "
                    "assert tuple(map(int, version('typer').split('.')[:2])) >= (0, 12), "
                    "'typer>=0.12 is required'"
                ),
            ],
        ),
        (
            "CLI host suite with declared dependencies",
            [
                python,
                "-m",
                "unittest",
                "discover",
                "-s",
                "tests/python",
                "-t",
                "tests/python",
                "-p",
                "test_cli_*.py",
                "-v",
            ],
        ),
        ("Repository formatting", [npm, "run", "check:format"]),
        ("Portable core formatting", [cargo, "--locked", "fmt", "--check"]),
        (
            "Portable core lints",
            [
                cargo,
                "--locked",
                "clippy",
                "--workspace",
                "--all-targets",
                "--",
                "-D",
                "warnings",
            ],
        ),
        (
            "Portable core tests",
            [cargo, "--locked", "test", "--workspace", "--all-targets"],
        ),
        (
            "README screenshots belong to this version",
            [npm, "run", "check:readme-screenshots"],
        ),
        ("Frontend unit suite", [npm, "run", "test"]),
        ("Frontend gates and production build", [npm, "run", "build"]),
        (
            "Committed dist matches the production build",
            ["git", "diff", "--exit-code", "--", "dist"],
        ),
    ]
    for label, command in checks:
        if label in skipped:
            _skip(label)
            continue
        _run(label, command, repo_root, check_environment)

    _check_pinned_writing_data()

    _run_portable_artifact_builds(
        repo_root,
        python=python,
        docker=docker,
        environment=check_environment,
    )

    if "Playwright browser suite" in skipped:
        _skip("Playwright browser suite")
    else:
        _run_browser_suite(repo_root, python=python, npm=npm)

    print("\nAll release preflight gates passed.", flush=True)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        CI_SCOPE_FLAG,
        action="store_true",
        help="release.yml only: skip the steps its called full test matrix runs",
    )
    args = parser.parse_args(argv)
    try:
        run_preflight(scope="ci" if args.ci_release_scope else "full")
    except PreflightError as error:
        print(f"\nerror: release preflight stopped: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
