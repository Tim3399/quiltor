from __future__ import annotations

import subprocess
import sys
from pathlib import Path

from quiltor.infrastructure.inference import runtime_payload
from quiltor.infrastructure.inference.install_manifest import LLAMA_CPP_RELEASE
from quiltor.infrastructure.inference.model_store import model_store
from quiltor.infrastructure.inference.runtimes import (
    bundled_runtime_dir,
    resolve_port,
    spawn_logged,
)
from quiltor.infrastructure.platform import system

# Environment variables llama-server reads as its own switches (common/arg.cpp: set_env).
LLAMA_ENV_PREFIXES = ("LLAMA_ARG_",)


def binary_name() -> str:
    return system.executable_name("llama-server")


def installed_binary(base: Path) -> Path | None:
    """The llama-server to run, or None when none is installed completely.

    Where llama-server lives: inside the app bundle if this build ships one
    (Mac App Store, see src/quiltor/infrastructure/platform/runtime_target.py), otherwise the <base>/runtime
    directory that src/quiltor/infrastructure/inference/installer.py downloads into.

    Bundled wins deliberately -- a build that carries its own runtime must never
    silently prefer a stale downloaded copy next to it.
    """
    bundled = bundled_runtime_dir()
    if bundled is not None and (bundled / binary_name()).exists():
        return bundled / binary_name()
    return runtime_payload.installed_binary(base / "runtime", binary_name())


def resolve_binary(base: Path) -> Path:
    """installed_binary(), or the path under <base>/runtime where nothing runnable is yet."""
    return installed_binary(base) or base / "runtime" / binary_name()


def other_release(binary: Path, release: str = LLAMA_CPP_RELEASE) -> bool:
    """True for a downloaded llama-server that was not installed from `release`.

    A bundled one ships with the app, and a link points to a build of the user's own.
    """
    bundled = bundled_runtime_dir()
    if (bundled is not None and binary.parent == bundled) or binary.is_symlink():
        return False
    return runtime_payload.installed_release(binary.parent) != release


def start(
    base: Path,
    data: Path,
    url: str,
    binary_override: str | None,
    model_override: str | None,
    key: str | None = None,
) -> tuple[subprocess.Popen[str], Path] | None:
    """Spawn the bundled llama-server if a matching binary and model are present.

    Returns None (without raising) when nothing is installed yet -- that's
    a normal, expected state before the runtime has been set up (by
    `quiltor install` or from the assistant in the app; see
    src/quiltor/infrastructure/inference/installer.py), not an error. Otherwise returns the spawned
    process and the path of the log its output is captured to.
    """
    binary = Path(binary_override) if binary_override else installed_binary(base)
    folder = model_store(base).gguf
    models = sorted(folder.glob("*.gguf")) if folder.exists() else []
    model = Path(model_override) if model_override else (models[0] if models else None)
    if binary is None or not binary.exists() or not model or not model.exists():
        return None
    port = resolve_port(url)
    argv = [
        str(binary),
        "-m",
        str(model),
        "--host",
        "127.0.0.1",
        "--port",
        str(port),
        "-c",
        "8192",
        "--jinja",
    ]
    # An installed runtime of another release is still here when fetching the pin failed. It
    # gets no switch it may not know; a binary the user names is started like the pin.
    if not binary_override and other_release(binary):
        print(
            f"! The llama.cpp runtime at {binary} is not release {LLAMA_CPP_RELEASE}; "
            "it starts without --cors-origins.",
            file=sys.stderr,
            flush=True,
        )
    else:
        # Only requests from the sidecar's own loopback origin are let through. From b12360 on
        # this also turns on llama-server's DNS-rebinding and Origin checks, which stay off
        # while the list is the default "*" (tools/server/server-http.cpp). The Python client
        # sends no Origin and Host 127.0.0.1:<port>, so it passes (T-273, D-204 F1).
        argv += ["--cors-origins", f"http://127.0.0.1:{port}"]
    # The key goes into the environment, which llama-server reads as --api-key (b12360,
    # common/arg.cpp: set_env("LLAMA_API_KEY")). Never into argv (T-58 P4).
    env = {"LLAMA_API_KEY": key} if key else None
    # llama-server takes every LLAMA_ARG_* variable as a command-line switch, LLAMA_ARG_CONNECT
    # among them, which opens an outbound tunnel. None of the user's may reach the sidecar
    # (T-273, D-204 F2).
    return spawn_logged(
        argv, data, "llama-server.log", env=env, drop_env_prefixes=LLAMA_ENV_PREFIXES
    )
