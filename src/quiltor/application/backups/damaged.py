"""The way back to a world whose file cannot be read (T-439-2).

Every other way to a world opens it first, and a damaged one does not open. This one never
opens it: what there is to restore from is found by the world's id, the owner comes from the
world's own copies, and the damaged file is renamed aside before the existing restore runs.
That restore then takes the path of a world whose file is missing, with its staging, receipts
and checks (T-436). Nothing of the damaged file is deleted on the way.
"""

from __future__ import annotations

from collections.abc import Callable
from contextlib import AbstractContextManager, nullcontext
from dataclasses import dataclass
from pathlib import Path
from typing import Literal, Protocol

from quiltor.application.backup_manifest import BackupContractError
from quiltor.application.backups.errors import BackupRequestInvalid, BackupSnapshotNotFound
from quiltor.application.backups.ports import BackupRepository, RemoteBackupGateway, SnapshotHistory
from quiltor.application.backups.remote_stock import RemoteStock
from quiltor.application.backups.repeats import RestoreRepeats, restore_what
from quiltor.application.backups.types import (
    BackupAuthorization,
    DamagedWorldSources,
    RestoreAnswer,
    ServerSource,
    VersionSource,
    WorldBackupContext,
)
from quiltor.application.documents.ports import DocumentRepository
from quiltor.application.documents.types import DocumentLocation
from quiltor.application.errors import ApplicationConflict
from quiltor.application.server_time import wire_time
from quiltor.application.telemetry import UseCaseObserver
from quiltor.application.worlds.types import WorldPaths

Source = Literal["version", "local", "server"]
_WHAT: dict[str, str] = {"version": "version", "local": "local", "server": "server"}


class WorldNotDamaged(ApplicationConflict):
    """The world opens: it is restored the usual way, never by setting its file aside."""

    code = "world.not_damaged"
    retryable = False


class DamagedWorldStore(Protocol):
    def require_damaged_owner(self, world_id: str, owner_sub: str) -> str: ...
    def damage_state(self, world_id: str) -> str | None: ...
    def forget_removal(self, world_id: str) -> None: ...
    def require_owner(self, world_id: str, owner_sub: str | None) -> None: ...
    def damaged_details(self, world_id: str) -> dict[str, str]: ...
    def write_revision_floor(self, world_id: str) -> None: ...
    def put_aside(self, world_id: str) -> Path: ...
    def check_local_backup(self, name: str, backups: Path) -> None: ...
    def check_version(self, world_id: str, ref: str) -> None: ...
    def paths_for(self, world_id: str) -> WorldPaths: ...


class RestoreWays(Protocol):
    """The existing restores of BackupUseCases, unchanged."""

    def context(
        self, world_id: str, endpoint_url: str, location: DocumentLocation, *, title: str = ""
    ) -> WorldBackupContext: ...
    def restore_local(
        self, name: str, location: DocumentLocation, request_key: str | None = None
    ) -> RestoreAnswer: ...
    def restore_version(
        self,
        context: WorldBackupContext,
        location: DocumentLocation,
        world_id: str,
        owner_sub: str,
        revision_id: str,
        request_key: str | None = None,
    ) -> RestoreAnswer: ...
    def restore_remote(
        self,
        world_id: str,
        owner_sub: str,
        snapshot_id: str,
        endpoint: str,
        authorization: BackupAuthorization | None,
        request_key: str | None = None,
        *,
        stock: RemoteStock | None = None,
    ) -> RestoreAnswer: ...
    def prepare_remote(
        self, context: WorldBackupContext, snapshot_id: str, authorization: BackupAuthorization
    ) -> RemoteStock: ...


@dataclass(frozen=True)
class ServerRestore:
    """What the locked first step of a restore from the server found (T-525): the context
    to fetch with, made under the lock so the network step needs no paths of its own."""

    world_id: str
    ref: str
    context: WorldBackupContext


class DamagedWorldRecovery:
    def __init__(
        self,
        worlds: DamagedWorldStore,
        ways: RestoreWays,
        documents: DocumentRepository,
        local: BackupRepository,
        history: SnapshotHistory,
        remote: RemoteBackupGateway,
        observer: UseCaseObserver,
    ) -> None:
        self._worlds = worlds
        self._ways = ways
        self._local = local
        self._history = history
        self._remote = remote
        self._observer = observer
        self._repeats = RestoreRepeats(local, documents)

    def endpoint(self, world_id: str, default: str) -> str:
        return self._worlds.damaged_details(world_id).get("backupUrl") or default

    def sources(
        self,
        world_id: str,
        owner_sub: str,
        endpoint: str,
        authorization: Callable[[], BackupAuthorization] | None,
        *,
        locked: Callable[[], AbstractContextManager[object]] = nullcontext,
    ) -> DamagedWorldSources:
        """What the world can be restored from. `authorization` is None where the backup
        server is out of reach for the deployment (D-61): then there is no server section.

        `locked` gives the caller's lock. It is held while this machine is read, and let go
        before the server is asked (T-525)."""

        with locked():
            result, context, unreadable = self.local_sources(
                world_id, owner_sub, endpoint if authorization is not None else ""
            )
        if authorization is not None and context is not None:
            result["remote"] = self.remote_section(context, endpoint, authorization)
        remote = result.get("remote")
        others = bool(result["local"]) or bool(remote and remote["snapshots"])
        if unreadable is not None and not others and (remote is None or remote["available"]):
            # Nothing else to offer: an empty list would say there is no state at all,
            # while there is one that cannot be read. It fails as it did before. A server
            # that could not be asked still offers a way: the list says to sign in.
            raise unreadable
        return result

    def local_sources(
        self, world_id: str, owner_sub: str, endpoint: str
    ) -> tuple[DamagedWorldSources, WorldBackupContext | None, BackupContractError | None]:
        """The part of `sources` read from this machine, under the caller's lock (T-525), and
        the context for the server's list when there is an endpoint; that list is read with
        `remote_section` after the lock is let go. Last, the error of a history that could
        not be read, which `sources` raises when no other source is left."""

        self._worlds.require_damaged_owner(world_id, owner_sub)
        location = self._worlds.paths_for(world_id).documents
        details = self._worlds.damaged_details(world_id)
        context = self._ways.context(world_id, "", location, title=details.get("title", ""))
        unreadable: BackupContractError | None = None
        try:
            entries = self._history.entries(context)
        except BackupContractError as error:
            unreadable = error
            # A history whose index cannot be read is one unusable source, like an unreachable
            # server below: it must not take the backups the world can still come back from.
            # The route logs it once, as backup.damaged_history_skipped.
            entries = None
        kinds = self._history.kinds(context, entries) if entries else []
        versions: list[VersionSource] = [
            {
                "id": entry["id"],
                "created": wire_time(entry.get("created", "")),
                "message": entry.get("message", ""),
                "kind": kind,
            }
            for entry, kind in reversed(list(zip(entries or [], kinds, strict=True)))
        ]
        result: DamagedWorldSources = {
            "ok": True,
            "title": details.get("title", ""),
            "versions": versions,
            "historyAvailable": entries is not None,
            "local": self._local.list_local(location.backups),
        }
        remote_context = self._ways.context(world_id, endpoint, location) if endpoint else None
        return result, remote_context, unreadable

    def remote_section(
        self,
        context: WorldBackupContext,
        endpoint: str,
        authorization: Callable[[], BackupAuthorization],
    ) -> ServerSource:
        """The server's versions; network only, so no lock may be held around it (T-525)."""
        try:
            snapshots = self._remote.snapshots(context, authorization())
        except Exception:  # noqa: BLE001 - signed out or unreachable: the dialog says so
            return {"endpoint": endpoint, "available": False, "snapshots": []}
        return {
            "endpoint": endpoint,
            "available": True,
            "snapshots": [
                {
                    "id": entry["id"],
                    "created": wire_time(entry.get("created", "")),
                    "title": entry.get("title", ""),
                }
                for entry in reversed(snapshots)
            ],
        }

    def begin_server(
        self,
        world_id: str,
        owner_sub: str,
        ref: str,
        request_key: str | None,
        endpoint: str,
    ) -> RestoreAnswer | ServerRestore:
        """Step 1 of a restore from the server, under the caller's locks (T-525): the answer of
        this very request if it is done, else the checks of `_restore` and the context to fetch
        with. Nothing is changed."""

        location = self._worlds.paths_for(world_id).documents
        answer = self._done_or_checked(world_id, owner_sub, "server", ref, request_key, location)
        if answer is not None:
            return answer
        return ServerRestore(world_id, ref, self._ways.context(world_id, endpoint, location))

    def gather(
        self, plan: ServerRestore, authorization: Callable[[], BackupAuthorization]
    ) -> RemoteStock:
        """Step 2: the version and its files, fetched and checked, holding no lock (T-525)."""
        return self._ways.prepare_remote(plan.context, plan.ref, authorization())

    def restore(
        self,
        world_id: str,
        owner_sub: str,
        source: str,
        ref: str,
        request_key: str | None = None,
        *,
        endpoint: str = "",
        authorization: Callable[[], BackupAuthorization] | None = None,
        locked: Callable[[], AbstractContextManager[object]] = nullcontext,
    ) -> RestoreAnswer:
        """`locked` gives the caller's locks (the world's lifecycle lock, then app.lock). They
        are held for each step that reads or changes the world, and never while the server is
        asked (T-525). A restore from the server takes three steps:

        1. locked: the receipt, the owner and the damage are checked; nothing changes;
        2. unlocked: the version and the files the history lacks are fetched and checked;
        3. locked: everything is checked again, then the world is set aside and restored from
           what step 2 fetched, without the network.
        """
        if source not in _WHAT:
            raise BackupRequestInvalid(params={"field": "source"})
        stock = None
        if source == "server" and authorization is not None:
            with locked():
                begun = self.begin_server(world_id, owner_sub, ref, request_key, endpoint)
            if not isinstance(begun, ServerRestore):
                return begun
            stock = self.gather(begun, authorization)
        with locked():
            answer = self._restore(
                world_id, owner_sub, source, ref, request_key, endpoint, authorization, stock
            )
            # A permanent removal that had begun and stopped is off the table (T-522).
            self._worlds.forget_removal(world_id)
        return answer

    def _restore(
        self,
        world_id: str,
        owner_sub: str,
        source: str,
        ref: str,
        request_key: str | None,
        endpoint: str,
        authorization: Callable[[], BackupAuthorization] | None,
        stock: RemoteStock | None = None,
    ) -> RestoreAnswer:
        with self._observer.observe("backup", "restore_damaged"):
            location = self._worlds.paths_for(world_id).documents
            answer = self._done_or_checked(world_id, owner_sub, source, ref, request_key, location)
            if answer is not None:
                return answer
            if stock is None:
                self._check_source(world_id, source, ref, location, endpoint, authorization)
            # Checked again right before, under the caller's lock (N2): another process may
            # have restored the world since.
            state = self._worlds.require_damaged_owner(world_id, owner_sub)
            self._worlds.write_revision_floor(world_id)
            if state == "damaged":
                try:
                    self._worlds.put_aside(world_id)
                except FileNotFoundError:
                    # Sound after all: it is back at its place and nothing was replaced (T-522).
                    raise WorldNotDamaged() from None
            if source == "local":
                return self._ways.restore_local(ref, location, request_key)
            if source == "version":
                title = self._worlds.damaged_details(world_id).get("title", "")
                context = self._ways.context(world_id, "", location, title=title)
                return self._ways.restore_version(
                    context, location, world_id, owner_sub, ref, request_key
                )
            if stock is not None:
                # The stock holds the version and every file it lacked here, all checked.
                return self._ways.restore_remote(
                    world_id, owner_sub, ref, endpoint, None, request_key, stock=stock
                )
            if authorization is None:  # the route refuses the server without it
                raise BackupRequestInvalid(params={"field": "source"})
            return self._ways.restore_remote(
                world_id, owner_sub, ref, endpoint, authorization(), request_key
            )

    def _done_or_checked(
        self,
        world_id: str,
        owner_sub: str,
        source: str,
        ref: str,
        request_key: str | None,
        location: DocumentLocation,
    ) -> RestoreAnswer | None:
        """The receipt's answer if this very request is done; else None once the world is
        this account's and still damaged (raises otherwise)."""
        # The same request again: its restore is done, the receipt is in the world.
        receipt = self._repeats.receipt(
            location.database, request_key, restore_what(_WHAT[source], ref)
        )
        if receipt is not None:
            return receipt.answer.copy()
        try:
            self._worlds.require_damaged_owner(world_id, owner_sub)
        except FileNotFoundError:
            # A world of this account that opens is restored the usual way; any other
            # (another account's, damaged or not) stays "no such world".
            if self._worlds.damage_state(world_id) is None and location.database.is_file():
                self._worlds.require_owner(world_id, owner_sub)
                raise WorldNotDamaged() from None
            raise
        return None

    def _check_source(
        self,
        world_id: str,
        source: str,
        ref: str,
        location: DocumentLocation,
        endpoint: str,
        authorization: Callable[[], BackupAuthorization] | None,
    ) -> None:
        """Before the file is set aside, where it is cheap: a source that cannot work fails
        here and the world stays as it is (F-439-15)."""

        if source == "local":
            self._worlds.check_local_backup(ref, location.backups)
            return
        if source == "version":
            context = self._ways.context(world_id, "", location)
            if not any(entry["id"] == ref for entry in self._history.entries(context)):
                raise BackupSnapshotNotFound(params={"operation": "restore_version"})
            # Every file of it there and whole: the history is only read from (plan 8.1).
            self._worlds.check_version(world_id, ref)
            return
        if authorization is None or not endpoint:
            raise BackupRequestInvalid(params={"field": "source"})
        context = self._ways.context(world_id, endpoint, location)
        available = self._remote.snapshots(context, authorization())
        if not any(
            entry["id"] == ref or (ref and entry["id"].startswith(ref)) for entry in available
        ) and (ref or not available):
            raise BackupSnapshotNotFound(params={"operation": "restore"})


__all__ = ["DamagedWorldRecovery", "DamagedWorldStore", "ServerRestore", "WorldNotDamaged"]
