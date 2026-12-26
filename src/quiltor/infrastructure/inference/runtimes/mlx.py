from __future__ import annotations

import subprocess
from collections.abc import Mapping
from pathlib import Path
from types import MappingProxyType

from quiltor import resources
from quiltor.infrastructure.inference import mlx_payload
from quiltor.infrastructure.inference.model_store import model_store
from quiltor.infrastructure.inference.runtimes import resolve_port, spawn_logged

# Set for every start of the bridge, over whatever the user's environment says. transformers
# 5.25.0 turns the Hub `kernels` on by default, and `kernels` downloads and runs code from the
# Hub. The bridge loads a model from a local folder only (bridge.py, load_model), so it never
# needs the Hub (T-646, D-756).
SIDECAR_ENV: Mapping[str, str] = MappingProxyType(
    {"USE_HUB_KERNELS": "0", "DISABLE_KERNEL_MAPPING": "1", "HF_HUB_OFFLINE": "1"}
)


def start(
    base: Path,
    data: Path,
    url: str,
    binary_override: str | None,
    model_override: str | None,
    key: str | None = None,
) -> tuple[subprocess.Popen[str], Path] | None:
    """Spawn the MLX bridge server if a venv and a model are present.

    Mirrors src/quiltor/infrastructure/inference/runtimes/llamacpp.py's start() shape exactly, so
    src/quiltor/infrastructure/inference/select.py can treat every runtime interchangeably. Here,
    QUILTOR_AI_BINARY means "the Python interpreter to run the bridge
    with" (the MLX venv's python3) rather than a standalone executable,
    and QUILTOR_AI_MODEL means an MLX model directory rather than a
    .gguf file.

    Returns None (without raising) when nothing is installed yet -- MLX
    hasn't been set up (by `quiltor install`, from the assistant in the app, or with
    `python3 -m quiltor.infrastructure.inference.installer --runtime mlx`), which is a
    normal, expected state, not an error. select.py falls back to the
    llama.cpp runtime in that case. Otherwise returns the spawned process
    and the path of the log its output is captured to.
    """
    venv = base / "runtime" / "mlx-venv"
    python = Path(binary_override) if binary_override else venv / "bin" / "python3"
    if not binary_override and mlx_payload.missing_packages(venv):
        return None
    bridge = resources.sidecar_asset("inference/mlx/bridge.py")
    models_dir = model_store(base).mlx
    models = mlx_payload.finished_models(models_dir)
    model = Path(model_override) if model_override else (models[0] if models else None)
    if not python.exists() or not bridge.exists() or not model or not model.exists():
        return None
    port = resolve_port(url)
    argv = [
        str(python),
        str(bridge),
        "--model",
        str(model),
        "--host",
        "127.0.0.1",
        "--port",
        str(port),
        "--max-prompt-tokens",
        "8192",
    ]
    # The bridge reads the key from its environment and checks it on every request but
    # /health. Never into argv (T-58 P4).
    env = {**SIDECAR_ENV, **({"QUILTOR_SIDECAR_KEY": key} if key else {})}
    return spawn_logged(argv, data, "mlx-server.log", env=env)
