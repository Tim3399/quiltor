"""Stand-ins for what the document use cases call beside the repository."""

from __future__ import annotations

from contextlib import nullcontext
from typing import Any


class NullObserver:
    """Lets every use case run unobserved."""

    def observe(self, *_args, **_kwargs):
        return nullcontext()


class RecordingBackups:
    """Makes no backup and keeps the story worlds it was asked to mirror."""

    def __init__(self) -> None:
        self.mirrored: list[dict[str, Any]] = []

    def backup_if_due(self, *_args, **_kwargs):
        return False

    def restore_local(self, *_args, **_kwargs):
        return None

    def mirror_manuscript(self, *_args, **_kwargs):
        return None

    def mirror_story_world(self, state, *_args, **_kwargs):
        self.mirrored.append(state)
