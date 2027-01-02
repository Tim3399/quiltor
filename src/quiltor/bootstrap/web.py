"""Explicit composition root for one isolated web-host instance."""

from __future__ import annotations

import ipaddress
import json
import os
import re
import shutil
import threading
from collections.abc import Callable, Iterator, Mapping
from contextlib import AbstractContextManager, contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Protocol
from urllib.parse import urlparse

from quiltor import resources, start_stop
from quiltor.application.backups import BackupAuthorization, WorldBackupContext
from quiltor.application.capabilities import Feature, FeatureAvailability
from quiltor.application.documents import DocumentLocation
from quiltor.application.render_slots import RenderSlots
from quiltor.application.worlds.active_writes import ActiveWorldWrites
from quiltor.application.worlds.lifecycle_locks import WorldLifecycleLocks
from quiltor.application.worlds.types import OpenedWorld
from quiltor.bootstrap.application import (
    ApplicationServices,
    AssistantServices,
    ObservabilityServices,
    build_application_services,
    build_assistant_installation,
    build_assistant_services,
    build_backup_authorizer,
    build_feature_availability,
    build_identity,
    build_observability,
    build_writing_assistance_service,
    configured_whole_number,
)
from quiltor.bootstrap.map_image_sweeps import MapImageSweeps
from quiltor.bootstrap.periodic_versions import PeriodicVersions
from quiltor.delivery.http.rate_limit import JobRateLimiter
from quiltor.delivery.http.world_quota import (
    DEFAULT_MAX_BYTES,
    DEFAULT_MIN_FREE,
    MAX_BYTES_ENV,
    MIN_FREE_ENV,
    positive_env_int,
    storage_low,
)
from quiltor.infrastructure.backup.authorization import EndpointBoundBackupAuthorizer
from quiltor.infrastructure.inference.endpoint import DEFAULT_MODEL_NAME
from quiltor.infrastructure.inference.usage_limits_file import UsageLimitsSource
from quiltor.infrastructure.observability.metered_lock import MeteredLock
from quiltor.infrastructure.pdf import unavailable
from quiltor.infrastructure.persistence.assistant_consent import SQLiteConsentStore
from quiltor.infrastructure.persistence.assistant_usage import (
    AssistantUsageLedger,
    UsageWindows,
    ledger_path,
)
from quiltor.infrastructure.persistence.sqlite.config import SQLitePaths
from quiltor.infrastructure.persistence.sqlite.health import check_copy, is_damage
from quiltor.infrastructure.persistence.staging_sweep import sweep_orphaned_staging
from quiltor.infrastructure.persistence.world_locks import HistoryThenApplication
from quiltor.infrastructure.platform.ports import AppDirectories
from quiltor.infrastructure.platform.process_presence import (
    ALONE,
    OTHERS,
    ProcessPresence,
    start_lock,
)
from quiltor.infrastructure.platform.restore_staging import start_restore_sweep
from quiltor.infrastructure.platform.runtime_target import ProcessRole, current_target
from quiltor.modules.assistant.consent import ServerAiConsent
from quiltor.modules.assistant.ports import AssistantInstallation, InferenceEngine
from quiltor.modules.assistant.sampling import MAX_SEED, EvalSampling, is_seed
from quiltor.modules.assistant.usage_meter import UsageMeter
from quiltor.modules.assistant.usage_policy import LimitsPolicy
from quiltor.modules.identity.auth import SessionData
from quiltor.modules.identity.service import Identity, LocalIdentity
from quiltor.modules.writing_assistance import WritingAssistanceService

LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
#: How long an ending server waits for its sweep; that looks for the stop between two files.
SWEEP_STOP_SECONDS = 5.0


@dataclass(frozen=True, slots=True)
class WebWorldContext:
    id: str
    document_location: DocumentLocation
    backup: WorldBackupContext
    # An unchanged preview of the example world (T-214-5a). The first change a route writes
    # makes it real; sync and backups refuse it until then.
    preview: bool = False
    # The catalogue entry the request was resolved from.
    summary: Mapping[str, Any] | None = None

    @property
    def db_path(self) -> Path:
        return self.document_location.database

    @property
    def backups_dir(self) -> Path:
        return self.document_location.backups


#: A world's history lock and then the application lock, by world id.
HistoryLock = Callable[[str], AbstractContextManager[None]]


@dataclass(frozen=True, slots=True)
class WorldRouteServices:
    worlds: Any
    lock: AbstractContextManager[bool]
    syncable: bool = True
    example_worlds: Any = None
    # A preview a save is on its way to is not discarded (T-430).
    active_writes: ActiveWorldWrites = field(default_factory=ActiveWorldWrites)
    # No default: a table of its own would exclude nobody (T-502).
    world_lifecycle: WorldLifecycleLocks = field(kw_only=True)
    # A person opened a world, with its owner: called under `lock` (D-781).
    world_opened: Callable[[OpenedWorld, str], None] = lambda _world, _owner: None
    # Removes the assistant's jobs of a world that is gone for good, by owner and world (T-705).
    forget_world_jobs: Callable[[str, str], None] = field(kw_only=True)


@dataclass(frozen=True, slots=True)
class DocumentRouteServices:
    documents: Any
    lock: AbstractContextManager[bool]
    render_pdf: Callable[[str], bytes]
    issue_render_token: Callable[[str, str], str]
    # A preview's first saved change makes it a real world with a title of its own.
    finish_promotion: Callable[[str], Mapping[str, Any]] = lambda _world_id: {}
    # The PDF route logs its failure category (F-269-13).
    observability: ObservabilityServices | None = None
    # The render may have cost the window its cookie (T-458).
    keep_signed_in: Callable[[Any], None] = lambda _handler: None
    # No token without a renderer, and none kept after a failed render (N2, D-667).
    render_available: bool = True
    release_render_token: Callable[[str], object] = lambda _token: None
    # A hosted server renders only a few books at once (T-550).
    hosted: bool = False
    render_slots: RenderSlots = field(default_factory=RenderSlots)
    # A new sitting keeps an automatic version of the state before it (T-233).
    before_save: Callable[[WebWorldContext, str], None] = lambda _world, _owner: None


@dataclass(frozen=True, slots=True)
class ManuscriptExportRouteServices:
    manuscript_export: Any
    lock: AbstractContextManager[bool]


@dataclass(frozen=True, slots=True)
class AssistantRouteServices:
    documents: Any
    story_world: Any
    audit: Any
    assistant: Any
    assistant_jobs: Any
    assistant_installation: AssistantInstallation
    lock: AbstractContextManager[bool]
    identity: Identity
    # None where one person owns the server: the limit only protects a shared one.
    max_open_jobs: int | None
    # Whether jobs may name a client engine (T-61, QUILTOR_ASSISTANT_CLIENT_AI).
    client_ai: bool = True
    # Hands the model calls of client-engine jobs to the browser (T-61).
    relay_tickets: Any = None
    # A nearly full disk of a hosted server takes no new job (T-553).
    disk_low: Callable[[], bool] = lambda: False
    # QUILTOR_EVAL=1 only (T-289): the evaluation runner's sampling; None in the product.
    eval_sampling: EvalSampling | None = None
    # None where the server engine needs no agreement: one owner, or a model of her own.
    consent: ServerAiConsent | None = None
    # None where one person owns the server.
    job_limiter: JobRateLimiter | None = None


class BackupAuthorizationSource(Protocol):
    def __call__(
        self, base_url: str, session: SessionData | None, /, *, retry_now: bool = False
    ) -> BackupAuthorization: ...


@dataclass(frozen=True, slots=True)
class BackupRouteServices:
    backups: Any
    worlds: Any
    identity: Identity
    observability: ObservabilityServices
    lock: AbstractContextManager[bool]
    backup_authorization: BackupAuthorizationSource
    syncable: bool = True
    # A hosted server does not tell where its folders are (S268-10).
    hosted: bool = field(default=False, kw_only=True)
    # After a successful restore: damage met later is new and is logged again (D-536).
    forget_world_damage: Callable[[str], None] = lambda _world_id: None
    # The way back to a world whose file cannot be read (T-439-2).
    damaged_worlds: Any = None
    # No default: a table of its own would exclude nobody (T-502).
    world_lifecycle: WorldLifecycleLocks = field(kw_only=True)
    # The world's history lock, then `lock`: around every write of a history (T-233).
    history_lock: HistoryLock = field(kw_only=True)


@dataclass(frozen=True, slots=True)
class SynchronizationRouteServices:
    synchronization: Any
    lock: AbstractContextManager[bool]
    backup_authorization: BackupAuthorizationSource
    worlds: Any = None
    default_endpoint: Callable[[], str] = lambda: ""
    history_lock: HistoryLock = field(kw_only=True)


@dataclass(frozen=True, slots=True)
class PlaceMapRouteServices:
    place_maps: Any
    observability: ObservabilityServices
    lock: AbstractContextManager[bool]
    finish_promotion: Callable[[str], Mapping[str, Any]] = lambda _world_id: {}


@dataclass(frozen=True, slots=True)
class ProjectTransferRouteServices:
    project_transfer: Any
    lock: AbstractContextManager[bool]
    worlds: Any = None  # the world limit of a hosted account (S268-9)
    syncable: bool = True


@dataclass(frozen=True, slots=True)
class ManuscriptImportRouteServices:
    manuscript_import: Any
    lock: AbstractContextManager[bool]
    worlds: Any = None  # the world limit of a hosted account (S268-9)
    syncable: bool = True


@dataclass(frozen=True, slots=True)
class HistoryRouteServices:
    history: Any
    lock: AbstractContextManager[bool]
    # The one write the history routes have (T-87 B): putting a version back. Only
    # that bound use case, not the whole backups slice, so the routes stay narrow.
    restore_version: Any = None
    finish_promotion: Callable[[str], Mapping[str, Any]] = lambda _world_id: {}
    version_restored: Any = None
    # After a successful restore: damage met later is new and is logged again (D-536).
    forget_world_damage: Callable[[str], None] = lambda _world_id: None
    # Why automatic versions have stopped for a world (T-233), None where they have not.
    automatic_stopped: Callable[[str], str | None] = lambda _world_id: None
    history_lock: HistoryLock = field(kw_only=True)


@dataclass(frozen=True, slots=True)
class IdentityRouteServices:
    identity: Identity
    observability: ObservabilityServices
    version: str


@dataclass(frozen=True, slots=True)
class WritingAssistanceRouteServices:
    writing_assistance: WritingAssistanceService
    installable: bool = True
    grammar_installable: bool = True


@dataclass(frozen=True, slots=True)
class CapabilitiesRouteServices:
    """The facts GET /api/capabilities reports, already decided (T-102)."""

    multi_user: bool
    syncable: bool
    assistant_install: bool
    writing_data_install: bool
    grammar_install: bool
    # Per session: may this account use the server-side assistant (T-58).
    is_premium: Callable[[SessionData], bool] = lambda session: True
    # May a job run on the user's own engine (QUILTOR_ASSISTANT_CLIENT_AI, T-61).
    client_ai: bool = False
    # QUILTOR_TEST_HOOKS=1 only: the client may offer its test profile (T-61 part 6/8).
    test_hooks: bool = False
    # Set by the desktop host only: whether its window keeps local storage beyond itself (T-458).
    window_store_kept: bool | None = None


DEFAULT_ASSISTANT_MAX_OPEN_JOBS = 3
MAX_ASSISTANT_MAX_OPEN_JOBS = 100


def assistant_client_ai(configured: str) -> bool:
    """QUILTOR_ASSISTANT_CLIENT_AI: `1` or unset lets users run jobs on their own engine,
    `0` does not. On by default since the relay routes exist (T-61 Teil 3)."""
    configured = configured.strip()
    if configured == "0":
        return False
    if configured in {"", "1"}:
        return True
    raise RuntimeError("QUILTOR_ASSISTANT_CLIENT_AI must be 0 or 1.")


def assistant_max_open_jobs(configured: str) -> int:
    """QUILTOR_ASSISTANT_MAX_OPEN_JOBS, or the default when unset or empty."""
    number = configured_whole_number(
        "QUILTOR_ASSISTANT_MAX_OPEN_JOBS", configured, 1, MAX_ASSISTANT_MAX_OPEN_JOBS
    )
    return DEFAULT_ASSISTANT_MAX_OPEN_JOBS if number is None else number


def trusted_proxies(configured: str) -> frozenset[str]:
    """QUILTOR_TRUSTED_PROXIES: comma-separated IP addresses (no networks, no names) of the
    reverse proxies in front of this server. Unset or empty = none. Entries are normalised."""
    if not configured.strip():
        return frozenset()
    found: set[str] = set()
    for entry in configured.split(","):
        try:
            found.add(str(ipaddress.ip_address(entry.strip())))
        except ValueError:
            raise RuntimeError(
                "QUILTOR_TRUSTED_PROXIES must be a comma-separated list of IP addresses."
            ) from None
    return frozenset(found)


CSP_POLICY_FILE = Path(__file__).with_name("csp-policy.json")
CSP_MODES = ("report-only", "enforce", "off")
_CSP_ORIGIN = re.compile(r"https://[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*(?::[0-9]{1,5})?")


def csp_mode(configured: str) -> str:
    """QUILTOR_CSP: `enforce`, `report-only` or `off`; `enforce` where nobody set it.

    D-198 (S269-1): so every instance enforces without a variable. The desktop app does since
    T-277, when its bridge stopped needing `eval`; `tests/desktop/window_smoke.py` runs it that
    way in all three web views. An operator may step back to `report-only` while a blocked
    resource is reported, or widen connect-src with QUILTOR_CSP_CONNECT_EXTRA when a model host
    changes (D-197).
    """
    configured = configured.strip()
    if configured and configured not in CSP_MODES:
        raise RuntimeError("QUILTOR_CSP must be report-only, enforce or off.")
    return configured or "enforce"


def csp_connect_extra(configured: str) -> tuple[str, ...]:
    """QUILTOR_CSP_CONNECT_EXTRA: space-separated https:// origins, no path, no wildcard."""
    origins = tuple(configured.split())
    for origin in origins:
        if not _CSP_ORIGIN.fullmatch(origin):
            raise RuntimeError(
                "QUILTOR_CSP_CONNECT_EXTRA must list https:// origins separated by spaces, "
                f"without path or wildcard: {origin!r}"
            )
    return origins


def content_security_policy(
    mode: str,
    *,
    connect_extra: tuple[str, ...] = (),
    client_ai: bool = True,
) -> tuple[str, str] | None:
    """The header name and value every HTML answer and the model's worker carry, or None when
    switched off.

    No report-uri: violations are seen in the browser console and by the product suite.
    """
    if mode == "off":
        return None
    policy = json.loads(CSP_POLICY_FILE.read_text(encoding="utf-8"))
    directives = {name: list(values) for name, values in policy["directives"].items()}
    if client_ai:  # all only for an engine of the author's own (T-287, T-277, T-264)
        directives["script-src"] += policy["clientAiScriptSrc"]
        directives["connect-src"] += policy["webllmHosts"] + policy["providerHosts"]
    directives["connect-src"] += list(connect_extra)
    value = "; ".join(f"{name} {' '.join(values)}" for name, values in directives.items())
    name = "Content-Security-Policy" if mode == "enforce" else "Content-Security-Policy-Report-Only"
    return name, value


HOSTED = "hosted"
DESKTOP = "desktop"
LOCAL = "local"


def eval_sampling(flag: str, raw: str, operation_profile: str) -> EvalSampling | None:
    """QUILTOR_EVAL and QUILTOR_EVAL_SAMPLING, read once at startup (T-289, D-213).

    Unset, empty or `0`: no override, and QUILTOR_EVAL_SAMPLING is ignored. `1`: the JSON
    object `{temperature, seed, max_tokens}` fixes those values; any of them may be left
    out, and without the variable the product values stay while a job may still name its
    own `evalSeed`. A hosted server refuses to start with the switch on (D-215), because
    there one account's evaluation would steer the sampling of everybody's jobs.
    """

    if flag in ("", "0"):
        return None
    if flag != "1":
        raise RuntimeError("QUILTOR_EVAL must be 0 or 1.")
    if operation_profile == HOSTED:
        raise RuntimeError(
            "QUILTOR_EVAL=1 is for evaluation runs only and is refused on a hosted "
            "(multi-user) server."
        )
    if not raw.strip():
        return EvalSampling()
    error = (
        "QUILTOR_EVAL_SAMPLING must be a JSON object with temperature (0 to 2), seed "
        f"(0 to {MAX_SEED}) and max_tokens (at least 1), each optional."
    )
    try:
        value = json.loads(raw)
    except ValueError:
        raise RuntimeError(error) from None
    if not isinstance(value, dict) or set(value) - {"temperature", "seed", "max_tokens"}:
        raise RuntimeError(error)
    temperature = value.get("temperature")
    seed = value.get("seed")
    max_tokens = value.get("max_tokens")
    if temperature is not None and (
        isinstance(temperature, bool)
        or not isinstance(temperature, (int, float))
        or not 0 <= temperature <= 2
    ):
        raise RuntimeError(error)
    if seed is not None and not is_seed(seed):
        raise RuntimeError(error)
    if max_tokens is not None and (
        isinstance(max_tokens, bool) or not isinstance(max_tokens, int) or max_tokens < 1
    ):
        raise RuntimeError(error)
    return EvalSampling(
        temperature=None if temperature is None else float(temperature),
        seed=seed,
        max_tokens=max_tokens,
    )


def operation_profile_for(*, multi_user: bool, process_role: ProcessRole | None) -> str:
    """How this instance is operated, which decides who may install software (D-59).

    `hosted` is exactly the multi-user (OIDC) deployment: several people share one
    server, so downloading runtimes, models or dictionaries belongs to its operator.
    There is deliberately no loopback criterion and no environment switch.
    """

    if multi_user:
        return HOSTED
    if process_role is ProcessRole.DESKTOP:
        return DESKTOP
    return LOCAL


def assistant_installable(app: WebApplication) -> bool:
    """Whether a request may install the assistant runtime and model (T-101).

    GET /api/capabilities is the one place that says so (T-102, T-188).

    Both axes count as well (T-102 D2, D-105 F7): without them the install
    route starts nothing (`LocalAssistantInstallation.start_async` answers
    False), so offering the button would be a promise the server cannot keep.
    The Docker profile `web-self-hosted` is such a server (A-5 2.1).
    """
    return (
        app.installable
        and app.capabilities.is_available(Feature.LOCAL_INFERENCE)
        and app.capabilities.is_available(Feature.CODE_DOWNLOAD)
    )


def writing_data_installable(app: WebApplication) -> bool:
    """Whether a request may install the dictionary data (T-101, T-102)."""
    return app.installable


def grammar_installable(app: WebApplication) -> bool:
    """Whether a request may install LanguageTool (T-101, T-102).

    Without the grammar feature the installed program would check nothing (T-216).
    """
    return app.installable and app.capabilities.is_available(Feature.WRITING_ASSISTANCE_GRAMMAR)


@dataclass(slots=True)
class WebApplication:
    """All state owned by one HTTP server instance, never by a module import."""

    application: ApplicationServices
    capabilities: FeatureAvailability
    identity: Identity
    assistant_services: AssistantServices
    assistant_installation: AssistantInstallation
    writing_assistance: WritingAssistanceService
    observability: ObservabilityServices
    backup_authorizer: EndpointBoundBackupAuthorizer
    render_pdf: Callable[[str], bytes]
    public_assets: Path
    version: str
    public_url: str
    bound_to_loopback: bool
    lock: MeteredLock
    operation_profile: str = LOCAL
    # How many queued or running assistant jobs one account may have (OIDC only).
    assistant_max_open_jobs: int = DEFAULT_ASSISTANT_MAX_OPEN_JOBS
    # Whether a job may name a client engine (QUILTOR_ASSISTANT_CLIENT_AI, T-61).
    assistant_client_ai: bool = True
    # The agreement a hosted account gives before an outside provider sees its texts (T-713).
    server_ai_consent: ServerAiConsent | None = None
    # How often an account may start jobs (T-713); None on a server with one owner.
    job_limiter: JobRateLimiter | None = None
    # Reverse proxies whose X-Forwarded-For is believed (QUILTOR_TRUSTED_PROXIES, S268-2).
    trusted_proxies: frozenset[str] = frozenset()
    # Header for every text/html answer and the model's worker (QUILTOR_CSP, T-61, T-287);
    # None sends none.
    content_security_policy: tuple[str, str] | None = None
    # QUILTOR_TEST_HOOKS=1, read from the environment only, never from a request (T-61).
    test_hooks: bool = False
    # QUILTOR_EVAL=1 only, read at startup (T-289); None means the product's sampling.
    eval_sampling: EvalSampling | None = None
    active_writes: ActiveWorldWrites = field(default_factory=ActiveWorldWrites)
    render_slots: RenderSlots = field(default_factory=RenderSlots)
    # One lock per world, held while it is looked up and while a route removes, replaces or
    # sets aside its files (T-501, T-502). Order: always taken BEFORE `lock`, never while
    # `lock` is held, and never two worlds' at once.
    world_lifecycle: WorldLifecycleLocks = field(default_factory=WorldLifecycleLocks)
    # Who else runs on this data folder; None until `starting` (T-437).
    presence: ProcessPresence | None = None
    # The sweep of `sweep_staging`, while it runs (T-435).
    sweeping: threading.Thread | None = None
    stop_sweeping: threading.Event = field(default_factory=threading.Event)
    # Removes the map images an opened world no longer uses (D-781).
    map_image_sweeps: MapImageSweeps | None = None
    periodic_versions: PeriodicVersions | None = None
    # World damage already logged, as (world, reason): a client that keeps asking a broken
    # world would otherwise fill the log (T-477).
    damage_logged: set[tuple[str | None, str]] = field(default_factory=set)
    damage_logged_lock: threading.Lock = field(default_factory=threading.Lock)
    # Whether the desktop window keeps what the page stores beyond itself; only the desktop host
    # knows, after its server listens (T-458). None everywhere else: a browser keeps it.
    window_store_kept: bool | None = None

    @property
    def installable(self) -> bool:
        """Whether a request may install software on this server."""
        return self.operation_profile != HOSTED

    @property
    def syncable(self) -> bool:
        """Whether worlds on this server may sync with another device (D-61).

        A hosted server is the shared storage itself. Routes ask this, never
        `multi_user`, so the rule lives in one place.
        """
        return self.operation_profile != HOSTED

    @property
    def assistant(self):
        return self.assistant_services.runtime

    @property
    def assistant_jobs(self):
        return self.assistant_services.jobs

    @property
    def data_directory(self) -> Path:
        return self.application.worlds.data_directory

    @property
    def backups_directory(self) -> Path:
        return self.data_directory / "backups"

    @contextmanager
    def starting(self) -> Iterator[None]:
        """One start at a time on this data folder, and who else runs here (T-437).

        The databases are made inside; whether jobs may be recovered is settled here too.
        """
        with start_lock(
            self.data_directory, on_timeout=lambda: _lock_timed_out(self.observability, "run")
        ) as held:
            self.presence = ProcessPresence(self.data_directory)
            self.presence.join(held)
            self.assistant_jobs.recover_on_start = self.presence.state != OTHERS
            presence = self.presence
            jobs = self.assistant_jobs
            jobs.runner = presence.name
            jobs.release_ended = lambda: presence.release_ended(jobs.release_runner)
            jobs.look_for_ended = lambda: presence.release_ended(jobs.release_runner, seconds=0)
            start_stop.checkpoint()
            start_restore_sweep(
                lambda level, name, fields: self.observability.logger.event(level, name, **fields)
            )
            yield

    def prepare(self) -> None:
        self.application.worlds.prepare()

    def is_world_damage(self, error: Exception) -> bool:
        """Whether an error a route met on its world means the world's file is broken."""
        return is_damage(error)

    def first_world_damage(self, world_id: str | None, reason: str) -> bool:
        """True the first time this process meets this damage of this world, then never again."""
        with self.damage_logged_lock:
            if (world_id, reason) in self.damage_logged:
                return False
            self.damage_logged.add((world_id, reason))
            return True

    def forget_world_damage(self, world_id: str) -> None:
        """A restore succeeded: damage met after it is new and is logged again (D-536)."""
        with self.damage_logged_lock:
            self.damage_logged.difference_update(
                [entry for entry in self.damage_logged if entry[0] == world_id]
            )

    def sweep_staging(self) -> None:
        """Remove staging files a killed process left, beside the server (T-435).

        Only a process that was surely alone on the data folder when it started sweeps. It never
        delays or fails a start.
        """
        if self.presence is None or self.presence.state != ALONE:
            return

        def sweep() -> None:
            try:
                swept = sweep_orphaned_staging(
                    self.data_directory, stopped=self.stop_sweeping.is_set
                )
                if swept.removed or swept.failed:
                    self.observability.logger.event(
                        "info",
                        "storage.staging_swept",
                        removed=swept.removed,
                        failed=swept.failed,
                    )
            except Exception as exc:  # noqa: BLE001 -- housekeeping never ends a server
                self.observability.logger.event(
                    "warning", "storage.staging_swept", error_type=type(exc).__name__
                )

        self.sweeping = threading.Thread(target=sweep, name="staging-sweep", daemon=True)
        self.sweeping.start()

    def world_opened(self, world: OpenedWorld, owner_sub: str) -> None:
        """A person opened this world; called under `lock`."""
        if self.map_image_sweeps is not None:
            self.map_image_sweeps.opened(world, owner_sub)

    def resolve_world(self, session: SessionData, world_id: str) -> WebWorldContext:
        try:
            opened = self.application.worlds.open(world_id, session.sub)
        except FileNotFoundError:
            # A stop may have left a sound world put aside; a save from an open tab must find it
            # again (T-522). `lock` after the lifecycle the caller holds, never the other way.
            with self.lock:
                back = self.application.worlds.bring_back(world_id)
            if not back:
                raise
            opened = self.application.worlds.open(world_id, session.sub)
        location = opened.paths.documents
        context = self.application.backups.context(
            world_id,
            opened.summary.backup_url,
            location,
            title=opened.summary.title,
        )
        return WebWorldContext(
            world_id,
            location,
            context,
            preview=opened.summary.preview,
            summary=opened.summary.public(),
        )

    def issue_render_token(self, subject: str, world_id: str = "") -> str:
        return self.identity.issue_render_token(subject, world_id)

    def redeem_render_token(self, token: str) -> str | None:
        return self.identity.redeem_render_token(token)

    def backup_authorization(
        self, base_url: str, session: SessionData | None, *, retry_now: bool = False
    ) -> BackupAuthorization:
        # A hosted server offers no device sync (D-61), so no route reaches this there
        # (T-87 S). Refuse rather than fall back to the local login: that credential
        # belongs to whoever runs the process, not to the person asking (T-157).
        if self.identity.multi_user:
            raise PermissionError("Device sync is not offered on a hosted server.")
        return self.backup_authorizer.authorize_local(base_url, retry_now=retry_now)

    def close(self) -> None:
        self.assistant_jobs.close()
        self.assistant.close()
        self.writing_assistance.close()
        # The sweeps end before others may take this data folder for free.
        if self.map_image_sweeps is not None:
            self.map_image_sweeps.close(SWEEP_STOP_SECONDS)
        self.stop_sweeping.set()
        if self.sweeping is not None:
            self.sweeping.join(timeout=SWEEP_STOP_SECONDS)
        if self.periodic_versions is not None:
            self.periodic_versions.close(SWEEP_STOP_SECONDS)
        if self.presence is not None:
            self.presence.leave()

    def before_save(self, world: WebWorldContext, owner_sub: str) -> None:
        """Called under `lock` before a document of the world is written."""
        if self.periodic_versions is not None and not world.preview:
            title = str((world.summary or {}).get("title", ""))
            self.periodic_versions.before_save(world.id, title, world.document_location, owner_sub)

    def history_lock(self, world_id: str) -> AbstractContextManager[None]:
        """The world's history lock and then `lock`, for a request that writes a history."""
        return HistoryThenApplication(
            lambda: self.application.world_locks.writing_history(world_id), self.lock
        )

    def route_services(self, path: str):
        """Expose only the capabilities owned by the selected route context."""

        if path.startswith("/api/worlds"):
            return WorldRouteServices(
                self.application.worlds,
                self.lock,
                self.syncable,
                self.application.example_worlds,
                self.active_writes,
                world_lifecycle=self.world_lifecycle,
                world_opened=self.world_opened,
                forget_world_jobs=lambda owner_sub, world_id: self.assistant_jobs.forget_world(
                    owner_sub, world_id
                ),
            )
        if path in {
            "/api/state",
            "/api/manuscript",
            "/api/storyboards",
            "/api/revisions",
            "/api/book.pdf",
        }:
            return DocumentRouteServices(
                self.application.documents,
                self.lock,
                self.render_pdf,
                self.issue_render_token,
                self.application.worlds.finish_promotion,
                self.observability,
                self.identity.keep_signed_in,
                render_available=self.render_pdf is not unavailable.render,
                # Redeeming takes the token out of the store: what a release needs.
                release_render_token=self.redeem_render_token,
                hosted=not self.syncable,
                render_slots=self.render_slots,
                before_save=self.before_save,
            )
        if path.startswith("/api/assistant"):
            return AssistantRouteServices(
                self.application.documents,
                self.application.story_world,
                self.application.assistant,
                self.assistant,
                self.assistant_jobs,
                self.assistant_installation,
                self.lock,
                self.identity,
                self.assistant_max_open_jobs if self.identity.multi_user else None,
                self.assistant_client_ai,
                self.assistant_services.relay_tickets,
                lambda: storage_low(self.syncable, self.application.worlds),
                self.eval_sampling,
                self.server_ai_consent,
                self.job_limiter,
            )
        if path.startswith("/api/sync"):
            return SynchronizationRouteServices(
                self.application.synchronization,
                self.lock,
                self.backup_authorization,
                self.application.worlds,
                self.application.backups.default_endpoint,
                history_lock=self.history_lock,
            )
        if path.startswith("/api/backup") or path == "/backup/callback":
            return BackupRouteServices(
                self.application.backups,
                self.application.worlds,
                self.identity,
                self.observability,
                self.lock,
                self.backup_authorization,
                self.syncable,
                self.forget_world_damage,
                self.application.damaged_worlds,
                hosted=self.operation_profile == HOSTED,
                world_lifecycle=self.world_lifecycle,
                history_lock=self.history_lock,
            )
        if path.startswith("/api/place-map"):
            return PlaceMapRouteServices(
                self.application.place_maps,
                self.observability,
                self.lock,
                self.application.worlds.finish_promotion,
            )
        if path.startswith("/api/project-transfer"):
            return ProjectTransferRouteServices(
                self.application.project_transfer,
                self.lock,
                self.application.worlds,
                self.syncable,
            )
        if path.startswith("/api/manuscript-import"):
            return ManuscriptImportRouteServices(
                self.application.manuscript_import,
                self.lock,
                self.application.worlds,
                self.syncable,
            )
        if path.startswith("/api/manuscript-export"):
            return ManuscriptExportRouteServices(self.application.manuscript_export, self.lock)
        if path.startswith("/api/history"):
            return HistoryRouteServices(
                self.application.history,
                self.lock,
                self.application.backups.restore_version,
                self.application.worlds.finish_promotion,
                self.application.backups.version_restored,
                self.forget_world_damage,
                automatic_stopped=(
                    self.periodic_versions.stopped
                    if self.periodic_versions is not None
                    else lambda _world_id: None
                ),
                history_lock=self.history_lock,
            )
        if path.startswith("/api/writing-assistance"):
            return WritingAssistanceRouteServices(
                self.writing_assistance,
                writing_data_installable(self),
                grammar_installable(self),
            )
        if path == "/api/capabilities":
            return CapabilitiesRouteServices(
                self.identity.multi_user,
                self.syncable,
                assistant_installable(self),
                writing_data_installable(self),
                grammar_installable(self),
                self.identity.is_premium,
                client_ai=self.assistant_client_ai,
                test_hooks=self.test_hooks,
                window_store_kept=self.window_store_kept,
            )
        return IdentityRouteServices(self.identity, self.observability, self.version)


#: Set by docker-compose.yml: this deployment has no one-user mode to fall back to.
OIDC_REQUIRED_ENV = "QUILTOR_OIDC_REQUIRED"
_REQUIRED = {"1", "true", "yes", "on"}
_NOT_REQUIRED = {"", "0", "false", "no", "off"}
_SIGN_IN_VARIABLES = (
    "QUILTOR_OIDC_ISSUER",
    "QUILTOR_OIDC_CLIENT_ID",
    "QUILTOR_OIDC_CLIENT_SECRET",
    "QUILTOR_PUBLIC_URL",
)


#: What the automatic versions of one account may take on a hosted server; 0 turns them off.
MAX_PERIODIC_BYTES_ENV = "QUILTOR_MAX_PERIODIC_BYTES_PER_ACCOUNT"


def periodic_allowance(hosted: bool) -> int | None:
    """None on a local server; else a quarter of the account's byte limit unless set."""
    if not hosted:
        return None
    configured = os.environ.get(MAX_PERIODIC_BYTES_ENV, "").strip()
    if configured.isdecimal():
        return int(configured)
    return positive_env_int(MAX_BYTES_ENV, DEFAULT_MAX_BYTES) // 4


def _disk_below_floor(folder: Path, size: int) -> bool:
    try:
        free = shutil.disk_usage(folder).free
    except OSError:
        return False
    return free - size < positive_env_int(MIN_FREE_ENV, DEFAULT_MIN_FREE)


def _require_sign_in_configuration() -> None:
    """Refuse the start where sign-in is required and not configured (T-686).

    Compose cannot refuse it: it would refuse the backup endpoint alone as well. Without the
    refusal an empty issuer would silently mean the local identity. So would a value nobody
    understands: it refuses the start as well.
    """
    required = os.environ.get(OIDC_REQUIRED_ENV, "").strip().lower()
    if required in _NOT_REQUIRED:
        return
    if required not in _REQUIRED:
        raise RuntimeError(f"{OIDC_REQUIRED_ENV} must be 1 or 0.")
    missing = [name for name in _SIGN_IN_VARIABLES if not os.environ.get(name, "").strip()]
    if missing:
        raise RuntimeError(f"Set {', '.join(missing)} before starting (.env, see .env.example).")


def _validated_public_url(identity: Identity) -> str:
    public_url = os.environ.get("QUILTOR_PUBLIC_URL", "").rstrip("/")
    if not identity.multi_user:
        return public_url
    if not public_url:
        raise RuntimeError("QUILTOR_PUBLIC_URL is required when OIDC is enabled.")
    parts = urlparse(public_url)
    insecure_loopback = (
        parts.scheme == "http"
        and (parts.hostname or "").lower() in LOOPBACK_HOSTS
        and os.environ.get("QUILTOR_OIDC_ALLOW_INSECURE_LOOPBACK", "") == "1"
    )
    if (
        (parts.scheme != "https" and not insecure_loopback)
        or not parts.hostname
        or parts.username is not None
        or parts.password is not None
        or parts.query
        or parts.fragment
    ):
        raise RuntimeError("QUILTOR_PUBLIC_URL must be a trusted HTTPS base URL.")
    if parts.scheme == "https" and os.environ.get("QUILTOR_COOKIE_SECURE", "auto") == "0":
        raise RuntimeError("Secure session cookies cannot be disabled for an HTTPS public URL.")
    return public_url


def build_usage_meter(
    data: Path, inference: Any, observability: ObservabilityServices
) -> UsageMeter:
    """The meter of a hosted deployment: the ledger in the data folder, the limits file of
    QUILTOR_ASSISTANT_LIMITS_FILE, and the limits of that file as its admission point.

    The model is the id the server engine sends to the provider (`QUILTOR_AI_MODEL_NAME`,
    default `local`), which is the key of its price in the limits file.
    """
    endpoint = getattr(inference, "endpoint", None)
    model = getattr(endpoint, "model_name", None)
    # The Claude engine reads the limits file itself (T-712): one source, one log line.
    limits = getattr(inference, "limits_source", None)
    if not isinstance(limits, UsageLimitsSource):
        limits = UsageLimitsSource.from_environment(os.environ, observability.logger)
    path = ledger_path(data)
    ledger = AssistantUsageLedger(
        path,
        on_unavailable=lambda reason: observability.logger.event(
            "error", "assistant.usage_ledger_unavailable", file=str(path), reason=reason
        ),
    )
    return UsageMeter(
        ledger=ledger,
        limits=limits,
        policy=LimitsPolicy(limits, UsageWindows),
        model=model if isinstance(model, str) and model else DEFAULT_MODEL_NAME,
    )


def server_ai_is_outside(environ: Mapping[str, str]) -> bool:
    """Whether the server engine is an outside provider, which an account must agree to before
    its texts go there (T-713). A model of the operator's own needs no agreement."""
    return environ.get("QUILTOR_AI_PROVIDER", "").strip().lower() == "anthropic"


def _lock_timed_out(observability: ObservabilityServices, operation: str) -> None:
    observability.logger.event("warning", "startup.lock_timeout", operation=operation)


def build_web_application(
    *,
    identity: Identity | None = None,
    render_pdf: Callable[[str], bytes] | None = None,
    inference: InferenceEngine | None = None,
    app_directories: AppDirectories | None = None,
) -> WebApplication:
    """Build one independent web runtime; calling this is the stateful action."""
    start_stop.checkpoint()
    _require_sign_in_configuration()

    base = resources.source_root()
    capabilities = build_feature_availability()
    observability = build_observability()
    persistence_paths = (
        SQLitePaths.from_data_directory(app_directories.data)
        if app_directories is not None
        else SQLitePaths.from_environment()
    )
    application = build_application_services(
        capabilities, observability, persistence_paths=persistence_paths
    )
    selected_identity = identity or build_identity()
    # S269-4: the desktop window and `quiltor run` open the app with the process token in the
    # URL, so the loopback port alone no longer names the owner -- another OS account on the
    # same machine reaches that port too. The source-checkout server keeps loopback trust.
    if isinstance(selected_identity, LocalIdentity) and current_target().process_role in (
        ProcessRole.DESKTOP,
        ProcessRole.CLI,
    ):
        selected_identity.require_token()
    public_url = _validated_public_url(selected_identity)
    lock = MeteredLock(observability.metrics)
    # Taken before `lock`, never under it (T-501): the HTTP lookups and the assistant worker.
    # Across processes too, on the same data folder (T-536).
    world_lifecycle = WorldLifecycleLocks(across=application.world_locks.hold)
    runtime_home = (
        app_directories.data.parent
        if app_directories is not None
        else Path(os.environ.get("QUILTOR_HOME", str(base)))
    )
    installation = build_assistant_installation(capabilities, runtime_home)
    data = application.worlds.data_directory
    consent = (
        ServerAiConsent(SQLiteConsentStore(data / "assistant-consent.sqlite3"))
        if selected_identity.multi_user and server_ai_is_outside(os.environ)
        else None
    )
    # The progress store and the move of the writing assistance's files meet another start
    # here already, before anything runs (T-437).
    with start_lock(data, on_timeout=lambda: _lock_timed_out(observability, "build")):
        assistant = build_assistant_services(
            base=runtime_home,
            data=data,
            assistant=application.assistant,
            lock=lock,
            lifecycle=world_lifecycle,
            observability=observability,
            capabilities=capabilities,
            inference=inference,
            before_start=installation.update_runtime,
            # Hosted accounts only; a single local owner has no role to lose (S268-100).
            server_job_gate=(
                (
                    lambda sub: selected_identity.auth.premium_confirmed(
                        sub, selected_identity.premium_role
                    )
                )
                if selected_identity.multi_user
                else None
            ),
            server_consent=None if consent is None else consent.allows,
        )
        if selected_identity.multi_user:
            # Hosted accounts only: a single local owner is never metered (T-584 p2, F-584-1).
            assistant.jobs.usage_meter = build_usage_meter(
                data, assistant.runtime.inference, observability
            )
        writing_assistance = build_writing_assistance_service(data, capabilities)
    backup_authorizer = build_backup_authorizer(application.backups)
    version_file = resources.version_file()
    version = version_file.read_text(encoding="utf-8").strip() if version_file.exists() else "dev"
    test_hooks = os.environ.get("QUILTOR_TEST_HOOKS", "") == "1"
    operation_profile = operation_profile_for(
        multi_user=selected_identity.multi_user,
        process_role=current_target().process_role,
    )
    # Before anything else is handed out: a hosted server with the switch does not start.
    sampling = eval_sampling(
        os.environ.get("QUILTOR_EVAL", ""),
        os.environ.get("QUILTOR_EVAL_SAMPLING", ""),
        operation_profile,
    )
    return WebApplication(
        application=application,
        capabilities=capabilities,
        identity=selected_identity,
        assistant_services=assistant,
        assistant_installation=installation,
        writing_assistance=writing_assistance,
        observability=observability,
        backup_authorizer=backup_authorizer,
        render_pdf=render_pdf or unavailable.render,
        public_assets=resources.web_assets(),
        version=version,
        public_url=public_url,
        bound_to_loopback=(os.environ.get("QUILTOR_HOST", "127.0.0.1") in LOOPBACK_HOSTS),
        lock=lock,
        world_lifecycle=world_lifecycle,
        map_image_sweeps=MapImageSweeps(
            application.map_image_sweep,
            application.worlds.open_if_there,
            lock,
            world_lifecycle,
            observability.logger,
        ),
        operation_profile=operation_profile,
        server_ai_consent=consent,
        # Hosted accounts only: the local owner pays with her own machine.
        job_limiter=JobRateLimiter() if selected_identity.multi_user else None,
        periodic_versions=PeriodicVersions(
            application.history_store,
            application.sync_states,
            application.world_locks,
            lock,
            lambda: application.worlds,
            observability.logger,
            check_copy,
            account_allowance=periodic_allowance(selected_identity.multi_user),
            disk_low=lambda size: (
                selected_identity.multi_user
                and _disk_below_floor(application.worlds.data_directory, size)
            ),
        ),
        assistant_max_open_jobs=assistant_max_open_jobs(
            os.environ.get("QUILTOR_ASSISTANT_MAX_OPEN_JOBS", "")
        ),
        assistant_client_ai=assistant_client_ai(os.environ.get("QUILTOR_ASSISTANT_CLIENT_AI", "")),
        trusted_proxies=trusted_proxies(os.environ.get("QUILTOR_TRUSTED_PROXIES", "")),
        content_security_policy=content_security_policy(
            csp_mode(os.environ.get("QUILTOR_CSP", "")),
            connect_extra=csp_connect_extra(os.environ.get("QUILTOR_CSP_CONNECT_EXTRA", "")),
            client_ai=assistant_client_ai(os.environ.get("QUILTOR_ASSISTANT_CLIENT_AI", "")),
        ),
        test_hooks=test_hooks,
        eval_sampling=sampling,
    )


__all__ = [
    "LOOPBACK_HOSTS",
    "AssistantRouteServices",
    "BackupRouteServices",
    "DocumentRouteServices",
    "IdentityRouteServices",
    "ManuscriptImportRouteServices",
    "ProjectTransferRouteServices",
    "SynchronizationRouteServices",
    "WebApplication",
    "WebWorldContext",
    "WorldRouteServices",
    "WritingAssistanceRouteServices",
    "build_web_application",
    "eval_sampling",
    "operation_profile_for",
]
