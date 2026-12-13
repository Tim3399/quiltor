"""Are the MLX environment and an MLX model complete (T-527)?

Like runtime_payload.py this reports only what is certainly missing: a folder that cannot be
read, or one laid out in a way this module does not know, counts as complete.
"""

from __future__ import annotations

import json
import os
from pathlib import Path

from quiltor.infrastructure.inference.install_manifest import PINNED_MODELS
from quiltor.infrastructure.inference.runtime_payload import absent

# Lies in a model folder from the first download until the last one is finished.
UNFINISHED = ".quiltor-unfinished"
# What the bridge imports. pip installs dependencies first and writes RECORD last, so a
# recorded package means that everything it needs is there as well.
PACKAGES = ("llguidance", "mlx", "mlx_lm")
_NOT_LOADED = {".gitattributes", "README.md"}


def missing_packages(venv: Path) -> list[str]:
    installed: set[str] = set()
    try:
        folders = [
            venv / "lib" / name / "site-packages"
            for name in os.listdir(venv / "lib")
            if name.startswith("python")
        ]
        for folder in folders:
            for name in os.listdir(folder):
                if name.endswith(".dist-info") and not absent(folder / name / "RECORD"):
                    installed.add(name.split("-", 1)[0].casefold())
    except OSError:
        return []
    return [name for name in PACKAGES if name not in installed] if folders else []


def model_unfinished(model: Path) -> bool:
    """True when a download into this folder was interrupted."""
    if not absent(model / UNFINISHED) or absent(model / "config.json"):
        return True
    try:
        if any(name.endswith(".part") for name in os.listdir(model)):
            return True
    except OSError:
        return False
    needed = _weights(model)
    for repository, pin in PINNED_MODELS.items():
        if repository.rsplit("/", 1)[-1] == model.name:
            needed |= set(pin.files) - _NOT_LOADED
    return any(absent(model / name) for name in needed)


def finished_models(folder: Path) -> list[Path]:
    if not folder.exists():
        return []
    return sorted(item for item in folder.glob("*") if not model_unfinished(item))


def _weights(model: Path) -> set[str]:
    try:
        index = json.loads((model / "model.safetensors.index.json").read_text(encoding="utf-8"))
        return {str(name) for name in index["weight_map"].values()}
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        return set()


__all__ = ["PACKAGES", "UNFINISHED", "finished_models", "missing_packages", "model_unfinished"]
