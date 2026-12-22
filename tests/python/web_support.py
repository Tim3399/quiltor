"""What the web server tests share: an application over throwaway directories."""

from __future__ import annotations

from pathlib import Path
from unittest.mock import MagicMock, patch

from quiltor.bootstrap import build_web_application
from quiltor.bootstrap.application import AssistantServices
from quiltor.infrastructure.platform.ports import AppDirectories


def make_directories(root: Path, data: str = "") -> AppDirectories:
    """All directories under `root`; the data directory is `root` itself unless `data` names one."""
    return AppDirectories(
        data=root / data,
        config=root / "config",
        cache=root / "cache",
        models=root / "models",
        logs=root / "logs",
        temp=root / "temp",
    )


def build_test_application(selected_identity, directories: AppDirectories):
    """The web application with the assistant services replaced by mocks."""
    assistant_services = AssistantServices(MagicMock(), MagicMock())
    with patch(
        "quiltor.bootstrap.web.build_assistant_services",
        return_value=assistant_services,
    ):
        return build_web_application(
            identity=selected_identity,
            ensure_assistant_installed=False,
            app_directories=directories,
        )
