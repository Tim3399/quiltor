"""Small atomic store for synchronization baselines and in-flight CAS retries."""

from __future__ import annotations

import hashlib
import json
import os
import tempfile
from collections.abc import Callable
from pathlib import Path
from typing import cast

from quiltor.application.synchronization.types import SavedSync

_FORMAT = 1
_MAX_BYTES = 64 * 1024


class UnreadableSyncState(Exception):
    """A synchronization state, named by its file, that cannot be read."""


def _named_versions(state: dict[str, object]) -> set[str]:
    named = [state.get("baseSnapshotId")]
    for key, fields in (
        ("pending", ("snapshotId",)),
        ("pendingPull", ("snapshotId", "safetySnapshotId")),
    ):
        record = state.get(key)
        if isinstance(record, dict):
            named += [record.get(field) for field in fields]
    return {value for value in named if isinstance(value, str) and value}


class JsonSyncStateStore:
    def __init__(self, root: Path | Callable[[], Path]) -> None:
        self._root = root

    @property
    def root(self) -> Path:
        return self._root() if callable(self._root) else self._root

    @staticmethod
    def _key(world_id: str, endpoint: str, account_id: str) -> str:
        identity = json.dumps(
            [world_id, endpoint, account_id], ensure_ascii=False, separators=(",", ":")
        ).encode("utf-8")
        return hashlib.sha256(identity).hexdigest()

    def _path(self, world_id: str, endpoint: str, account_id: str) -> Path:
        return self.root / f"{self._key(world_id, endpoint, account_id)}.json"

    def load(self, world_id: str, endpoint: str, account_id: str) -> SavedSync | None:
        """None: never synchronized, or the content is broken.

        Only a missing file means "never". Any other read error leaves as it is: taken for
        "never", it hid a conflict and the next save dropped the baseline (T-523).
        """
        try:
            payload = self._path(world_id, endpoint, account_id).read_bytes()
        except FileNotFoundError:
            return None
        if len(payload) > _MAX_BYTES:
            return None
        try:
            document = json.loads(payload)
        except ValueError:
            return None
        if not isinstance(document, dict) or document.get("format") != _FORMAT:
            return None
        if document.get("worldId") != world_id:
            return None
        if document.get("endpoint") != endpoint or document.get("accountId") != account_id:
            return None
        state = document.get("state")
        return cast(SavedSync, state) if isinstance(state, dict) else None

    def of_world(self, world_id: str) -> list[tuple[str, str, SavedSync]]:
        """Every state of one world, whatever endpoint and account it was synchronized with.

        A folder that cannot be listed raises: it is not the same as no state (T-631).
        """
        root = self.root
        try:
            names = os.listdir(root)
        except FileNotFoundError:
            return []
        found: list[tuple[str, str, SavedSync]] = []
        for name in sorted(names):
            if not name.endswith(".json"):
                continue
            try:
                document = json.loads((root / name).read_bytes())
            except ValueError:
                continue
            if not isinstance(document, dict) or document.get("worldId") != world_id:
                continue
            endpoint, account_id = document.get("endpoint"), document.get("accountId")
            if isinstance(endpoint, str) and isinstance(account_id, str):
                state = self.load(world_id, endpoint, account_id)
                if state is not None:
                    found.append((endpoint, account_id, state))
        return found

    def referenced_versions(self, world_id: str) -> set[str]:
        """The versions any synchronization state of the world still needs (T-233 R5), of
        whatever format. A state that cannot be read does not say whose it is, so it raises
        `UnreadableSyncState` for every world."""
        root = self.root
        try:
            names = os.listdir(root)
        except FileNotFoundError:
            return set()
        except OSError as error:
            raise UnreadableSyncState(root.name) from error
        found: set[str] = set()
        for name in sorted(names):
            if not name.endswith(".json"):
                continue
            try:
                document = json.loads((root / name).read_bytes())
                if not isinstance(document, dict) or not isinstance(document["state"], dict):
                    raise UnreadableSyncState(name)
                if document["worldId"] == world_id:
                    found.update(_named_versions(document["state"]))
            except (OSError, ValueError, KeyError, RecursionError) as error:
                raise UnreadableSyncState(name) from error
        return found

    def save(self, world_id: str, endpoint: str, account_id: str, state: SavedSync) -> None:
        self.root.mkdir(parents=True, exist_ok=True)
        target = self._path(world_id, endpoint, account_id)
        document = {
            "format": _FORMAT,
            "worldId": world_id,
            "endpoint": endpoint,
            "accountId": account_id,
            "state": state,
        }
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=self.root, prefix=".sync-", delete=False
        ) as handle:
            json.dump(document, handle, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
            handle.flush()
            os.fsync(handle.fileno())
            staged = Path(handle.name)
        try:
            staged.replace(target)
            # POSIX requires syncing the directory entry as well as the file for
            # rename durability. Python's standard library cannot open a Windows
            # directory for fsync; os.replace remains atomic there, but the host
            # filesystem decides when that directory metadata reaches storage.
            try:
                directory_fd = os.open(self.root, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
            except PermissionError:
                # Windows does not expose a directory handle usable by os.fsync.
                directory_fd = None
            if directory_fd is not None:
                try:
                    os.fsync(directory_fd)
                finally:
                    os.close(directory_fd)
        finally:
            staged.unlink(missing_ok=True)


__all__ = ["JsonSyncStateStore", "UnreadableSyncState"]
