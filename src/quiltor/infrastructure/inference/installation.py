"""Local-runtime installation adapter for the assistant product port."""

from __future__ import annotations

import threading
from collections.abc import Callable
from pathlib import Path
from typing import Any

from quiltor.application.capabilities import Feature, FeatureAvailability
from quiltor.infrastructure.inference import installer
from quiltor.infrastructure.inference.coordinator import InstallationCoordinator
from quiltor.infrastructure.inference.shared.contract import check_health


class LocalAssistantInstallation:
    """Expose an instance-owned installer without leaking it into delivery."""

    def __init__(
        self,
        capabilities: FeatureAvailability,
        coordinator: InstallationCoordinator | None = None,
        home: Path | None = None,
    ) -> None:
        self.capabilities = capabilities
        self.home = (home or installer.installer_paths().home).expanduser().resolve()
        self.coordinator = coordinator or InstallationCoordinator()
        self._update_lock = threading.Lock()
        self._update_tried = False

    def is_configured(self) -> bool:
        return self.capabilities.is_available(Feature.LOCAL_INFERENCE) and installer.is_configured(
            self.home
        )

    def read_state(self) -> dict[str, Any]:
        return self.coordinator.read()

    def start_async(self) -> bool:
        if not self._installation_allowed():
            return False
        selected = installer.resolve_runtime("auto")
        return self.coordinator.start(
            lambda on_progress: installer.install(selected, home=self.home, on_progress=on_progress)
        )

    def update_runtime(self, url: str) -> bool:
        """Fetch the pinned runtime before one of another release is started.

        True means wait: the fetch runs, so start nothing yet. One try per process; when it
        fails, the installed runtime starts and the next start of Quiltor tries again. A
        sidecar that already answers at `url` is left alone.
        """
        with self._update_lock:
            if not self._installation_allowed() or not installer.runtime_outdated(self.home):
                return False
            if self.coordinator.read()["running"]:
                return True
            if self._update_tried or check_health(url):
                return False
            self._update_tried = True
            return self.coordinator.start(self._fetch_runtime)

    def _fetch_runtime(self, on_progress: Callable[[str, int], None]) -> None:
        try:
            installer.install_runtime(on_progress, paths=installer.installer_paths(self.home))
        except (SystemExit, Exception):
            print(
                "Keeping the installed llama.cpp runtime; the next start of Quiltor tries again.",
                flush=True,
            )
            raise

    def install_selected(self, runtime: str = "auto") -> str:
        if not self._installation_allowed():
            raise PermissionError("Local assistant installation is unavailable.")
        selected = installer.resolve_runtime(runtime)
        installer.install(selected, home=self.home)
        return selected

    def _installation_allowed(self) -> bool:
        return self.capabilities.is_available(
            Feature.LOCAL_INFERENCE
        ) and self.capabilities.is_available(Feature.CODE_DOWNLOAD)


__all__ = ["LocalAssistantInstallation"]
