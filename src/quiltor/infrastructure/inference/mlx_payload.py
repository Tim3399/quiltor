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


def unrecorded(venv: Path) -> list[Path]:
    """Every dist-info of the environment that lacks RECORD: what a stopped pip run leaves.

    pip can neither uninstall nor upgrade such a package ("no RECORD file was found").
    """
    found: list[Path] = []
    try:
        for name in os.listdir(venv / "lib"):
            if not name.startswith("python"):
                continue
            folder = venv / "lib" / name / "site-packages"
            found += [
                folder / item
                for item in os.listdir(folder)
                if item.endswith(".dist-info") and absent(folder / item / "RECORD")
            ]
    except OSError:
        return []
    return sorted(found)


def model_unfinished(model: Path) -> bool:
    """True when a download into this folder was interrupted."""
    return bool(unfinished_files(model))


def unfinished_files(model: Path) -> list[str]:
    """What keeps this model from being finished; empty when it is, or cannot be told.

    Something that is not a folder at all is not a model, so it is never finished.
    """
    try:
        if not model.is_dir():
            return [model.name]
        names = os.listdir(model)
    except OSError:
        return []
    if not absent(model / UNFINISHED):
        return [UNFINISHED]
    if absent(model / "config.json"):
        return ["config.json"]
    # A .part whose file is complete beside it is a leftover, not a running download.
    parts = [name for name in names if name.endswith(".part") and absent(model / name[:-5])]
    needed = _weights(model)
    for repository, pin in PINNED_MODELS.items():
        if repository.rsplit("/", 1)[-1] == model.name:
            needed |= set(pin.files) - _NOT_LOADED
    return sorted(parts + [name for name in needed if absent(model / name)])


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


__all__ = [
    "PACKAGES",
    "UNFINISHED",
    "finished_models",
    "missing_packages",
    "model_unfinished",
    "unfinished_files",
    "unrecorded",
]
