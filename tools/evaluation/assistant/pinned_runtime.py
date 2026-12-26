#!/usr/bin/env python3
"""The shipped llama.cpp pin for evaluation runs, fetched by the product's own installer.

    py -3.12 tools/evaluation/assistant/pinned_runtime.py

Prints the path of `llama-server`. The release and the accepted SHA-256 of every archive come
from `install_manifest.py`; there is no second list here. Each pin has its own folder,
`runtime/pin/<release>/`, so a server of another release that lies in `runtime/` is never
taken for the shipped one.
"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "src"))

from quiltor.infrastructure.inference import install_manifest, installer  # noqa: E402
from quiltor.infrastructure.inference.runtimes import llamacpp  # noqa: E402


def pinned_runtime(root: Path = ROOT) -> Path:
    """`llama-server` of the shipped pin below ``root``, downloaded on first use."""
    home = root / "runtime" / "pin" / install_manifest.LLAMA_CPP_RELEASE
    installer.install_runtime(paths=installer.InstallerPaths.from_home(home))
    binary = llamacpp.installed_binary(home)
    if binary is None:
        raise RuntimeError(f"The pinned llama.cpp runtime is not installed under {home}.")
    return binary


if __name__ == "__main__":
    print(pinned_runtime())
