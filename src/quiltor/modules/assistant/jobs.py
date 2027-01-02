"""Durable assistant-job orchestration over injected persistence and logging ports."""

from __future__ import annotations

import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager, suppress
from datetime import UTC
from typing import Any

from quiltor.application.observability import Metrics, StructuredLogger
from quiltor.modules.assistant.batch import reads_in_groups
from quiltor.modules.assistant.engines import CLOUD_PROVIDERS, SERVER, ClientEngineFailure
from quiltor.modules.assistant.kept_parts import KeptParts, fingerprint
from quiltor.modules.assistant.ports import (
    AssistantInteractionLogger,
    AssistantJobStore,
    AssistantProgressStore,
    AssistantWorldAccess,
    ChapterTooLongError,
    ExtractionIncompleteError,
    ExtractionPartFailedError,
    IdempotencyConflict,
    IncompleteInferenceResponse,
    InferenceConnectionLostError,
    InferenceContextTooLargeError,
    InferenceDeadlineError,
    InferenceRefusedError,
    InferenceTimeoutError,
    InferenceUnavailableError,
    InferenceValidationError,
    JobStoreFactory,
    ProviderBusyError,
    TooManyOpenJobs,
)
from quiltor.modules.assistant.sampling import EvalSampling
from quiltor.modules.assistant.usage_meter import UsageMeter, UsageRefused

TERMINAL_STATUSES = frozenset({"completed", "failed", "cancelled"})

#: How many jobs on client engines may run at once in one process (T-61). Each one is a
#: thread that mostly waits for a browser; one per account is enforced by the store.
DEFAULT_CLIENT_JOB_SLOTS = 8
MAX_CLIENT_JOB_SLOTS = 64

#: Builds the runtime that computes one client-engine job from the claimed job and its
#: stored request, or None when there is no client engine. The runtime must not share
#: state with the server runtime; its close() releases whatever waits for the browser.
ClientRuntimeFactory = Callable[[dict[str, Any], dict[str, Any]], Any]

#: Decides, by account, whether a queued server-engine job may still be computed (T-268,
#: S268-100). None means the deployment has no hosted accounts: nothing to ask.
ServerJobGate = Callable[[str], bool]


#: How long a server-engine job may take, counted from its start, unless it runs in parts
#: (D-T-399-3f): past it no further inference call starts and the job fails as `timeout`.
#: The longest legitimate single chat job on CPU took 230 s (D-T-399-1).
SERVER_JOB_SECONDS = 10 * 60.0


def runs_in_parts(payload: dict[str, Any]) -> bool:
    """Whether a job reads the manuscript part by part: only such a job may take the long limit
    passed in by the composition root (the relay's JOB_TOTAL_SECONDS, D-T-399-3f-B2). The
    completion asks the same question, so `runBatches` alone does not lengthen a job (T-568)."""
    return reads_in_groups(
        bool(payload.get("runBatches")),
        payload.get("chapterIds") or [],
        str(payload.get("mode") or "chat"),
    )


PRUNE_EVERY_SECONDS = 24 * 60 * 60

#: How often a running process looks for neighbours that have ended (T-464).
LOOK_FOR_ENDED_SECONDS = 30.0


class _DeadlineInference:
    """The server engine for one job: before each call it checks the job's deadline.

    A call already running is never cut off; only the next one is refused, with the same
    InferenceDeadlineError the relay engine raises (T-330). Everything else is the engine's."""

    def __init__(
        self, inference: Any, deadline: float, seconds: float, clock: Callable[[], float]
    ) -> None:
        self._inference = inference
        self._deadline = deadline
        self._seconds = seconds
        self._clock = clock

    def invoke(self, payload: dict[str, Any]) -> dict[str, Any]:
        if self._clock() >= self._deadline:
            raise InferenceDeadlineError(self._seconds)
        return self._inference.invoke(payload)

    def seconds_left(self) -> float:
        """The job's time that remains, for a wait between two calls (T-712)."""
        return self._deadline - self._clock()

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inference, name)


class PremiumRequiredError(Exception):
    """The account no longer holds a confirmed premium role, so the job is not computed."""


class ConsentRequiredError(Exception):
    """The account has not agreed, or no longer, that its texts go to the outside provider."""


class _ConsentedInference:
    """The server engine for one job of an account: every text it would send asks again, so
    a withdrawal also stops a job that is queued or half done (T-713)."""

    def __init__(self, inference: Any, allows: Callable[[], bool]) -> None:
        self._inference = inference
        self._allows = allows

    def _require(self) -> None:
        if not self._allows():
            raise ConsentRequiredError("The account has not agreed to the outside AI provider.")

    def invoke(self, payload: dict[str, Any]) -> dict[str, Any]:
        self._require()
        return self._inference.invoke(payload)

    def count_tokens(self, text: str) -> int:
        self._require()
        return self._inference.count_tokens(text)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inference, name)


#: How often a running server removes the jobs whose retention is over and expired progress.
PRUNE_EVERY_SECONDS = 24 * 60 * 60

#: Seconds a worker pauses after the queue itself failed (a locked database, say).
CLAIM_RETRY_SECONDS = 1.0


def _with_engine_step(result: dict[str, Any], engine: str, provider: str = "") -> dict[str, Any]:
    """Name the engine kind, and the provider of an own key, as the first step of the answer's
    trace (T-61 part 9, T-264)."""

    steps = [step for step in result.get("agentTrace") or [] if isinstance(step, dict)]
    named = {"step": "engine", "engine": engine, **({"provider": provider} if provider else {})}
    return {**result, "agentTrace": [named, *steps]}


def _provider_of(request: dict[str, Any]) -> str:
    """The provider of a job on an own key, as parse_engine took it; empty for every other."""

    engine = request.get("engine")
    provider = engine.get("provider") if isinstance(engine, dict) else None
    return provider if provider in CLOUD_PROVIDERS else ""


def _outdated(
    result: dict[str, Any], step: str, key: str, seen: dict[str, Any], message: str
) -> dict[str, Any]:
    """An answer nobody can apply any more: its trace stays, its proofs and proposals do not
    count. `seen` says what was expected and what was found, under `key` and as the last step."""

    trace = []
    for raw_step in result.get("agentTrace") or []:
        if not isinstance(raw_step, dict):
            continue
        kept = dict(raw_step)
        if isinstance(kept.get("proof"), dict):
            kept["proof"] = {**kept["proof"], "stale": True, "applicable": False}
        trace.append(kept)
    return {
        "message": message,
        "citations": [],
        "sources": [],
        "proposals": [],
        "agentTrace": [*trace, {"step": step, **seen, "applicable": False}],
        key: seen,
    }


def _stale_world_result(
    result: dict[str, Any], *, expected_revision: int, current_revision: int, language: str
) -> dict[str, Any]:
    """Make a snapshot-based answer explicitly non-applicable after the world changed."""

    return _outdated(
        result,
        "stale_world",
        "staleWorld",
        {"expectedRevision": expected_revision, "currentRevision": current_revision},
        "The world changed while the assistant was working. The result is no longer "
        "applicable; please run the request again."
        if language == "en"
        else "Die Welt wurde geändert, während die Schreibhilfe gearbeitet hat. Das "
        "Ergebnis ist nicht mehr anwendbar; bitte starte die Anfrage erneut.",
    )


def _stale_context_result(
    result: dict[str, Any],
    *,
    expected_revisions: dict[str, int],
    current_revisions: dict[str, int],
    language: str,
) -> dict[str, Any]:
    """Invalidate an answer when any document used by its snapshot changed."""

    changed = sorted(
        key
        for key, expected in expected_revisions.items()
        if current_revisions.get(key) != expected
    )
    return _outdated(
        result,
        "stale_context",
        "staleContext",
        {
            "changedDocuments": changed,
            "expectedRevisions": expected_revisions,
            "currentRevisions": current_revisions,
        },
        "The manuscript, Story World, or Storyboard changed while the assistant was "
        "working. The answer is outdated; please run the request again."
        if language == "en"
        else "Manuskript, Welt oder Storyboard wurden geändert, während die Schreibhilfe "
        "gearbeitet hat. Die Antwort ist veraltet; bitte starte die Anfrage erneut.",
    )


def classify_assistant_error(exc: Exception) -> str:
    if isinstance(exc, UsageRefused):
        return exc.code  # one of USAGE_CODES (T-584)
    if isinstance(exc, PremiumRequiredError):
        return "premium_required"
    if isinstance(exc, ConsentRequiredError):
        return "consent_required"
    if isinstance(exc, InferenceTimeoutError):
        return "timeout"
    if isinstance(exc, ProviderBusyError):
        return "engine_busy"
    if isinstance(exc, InferenceRefusedError):
        return "response_refused"
    if isinstance(exc, (InferenceUnavailableError, InferenceConnectionLostError)):
        return "runtime_unavailable"
    if isinstance(exc, ChapterTooLongError):
        return "chapter_too_long"
    if isinstance(exc, ExtractionIncompleteError):
        return "extraction_incomplete"
    if isinstance(exc, ExtractionPartFailedError):
        return "extraction_part_failed"
    if isinstance(exc, InferenceContextTooLargeError):
        return "context_too_large"
    if isinstance(exc, IncompleteInferenceResponse):
        return "response_truncated"
    if isinstance(exc, InferenceValidationError):
        return "validation_error"
    # Preserve classification for adapters still returning untyped legacy errors.
    # Current runtime failures use types so diagnostic wording cannot change the code.
    message = str(exc).casefold()
    if "context window" in message or "kontextfenster" in message:
        return "context_too_large"
    if "not installed" in message or "nicht installiert" in message:
        return "runtime_unavailable"
    if "output limit" in message or "nicht rechtzeitig" in message:
        return "response_truncated"
    if any(
        term in message
        for term in ("structured response", "token response", "strukturiert", "gültig")
    ):
        return "validation_error"
    return "assistant_error"


def failure_fields(exc: Exception) -> tuple[str, str]:
    """The job's `error` and `errorType` for a failure.

    A client engine's failure is stored as its code and the browser's detail, so the client
    can word it and never shows the raw text (D-T-61-30); anything else keeps its message and
    its class."""
    if isinstance(exc, ClientEngineFailure):
        return exc.detail or "", exc.code
    return str(exc), classify_assistant_error(exc)


def reset_at_of(exc: Exception) -> str:
    """When the usage limit that refused a job resets (T-584), or a busy provider may be
    asked again (T-712); empty for every other failure."""
    if isinstance(exc, UsageRefused):
        value = exc.params.get("resetAt")
        return value if isinstance(value, str) else ""
    if isinstance(exc, ProviderBusyError):
        return exc.retry_at.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    return ""


def assistant_error_status(exc: Exception) -> int:
    if isinstance(exc, UsageRefused):
        return exc.http_status
    if isinstance(exc, (PremiumRequiredError, ConsentRequiredError)):
        return 403
    if isinstance(exc, InferenceTimeoutError):
        return 504
    if isinstance(exc, InferenceUnavailableError):
        return 503
    return 503


class AssistantJobRunner:
    """Workers around an assistant runtime; every adapter is injected.

    One thread runs the server engine's jobs, one at a time. Jobs on a client engine (T-61)
    run beside it in a bounded pool, each with a runtime of its own from
    `client_runtime_factory`; without a factory such a job fails as unavailable.
    """

    def __init__(
        self,
        assistant: Any,
        *,
        store_factory: JobStoreFactory,
        interaction_logger: AssistantInteractionLogger,
        world_access: AssistantWorldAccess,
        structured_logger: StructuredLogger,
        metrics: Metrics,
        progress: AssistantProgressStore | None = None,
        client_runtime_factory: ClientRuntimeFactory | None = None,
        client_slots: int = DEFAULT_CLIENT_JOB_SLOTS,
        server_job_gate: ServerJobGate | None = None,
        server_consent: Callable[[str], bool] | None = None,
        extraction_job_seconds: float | None = None,
        usage_meter: UsageMeter | None = None,
        clock: Callable[[], float] = time.monotonic,
        release: str = "",
    ) -> None:
        if not 1 <= client_slots <= MAX_CLIENT_JOB_SLOTS:
            raise ValueError(f"client_slots must be from 1 to {MAX_CLIENT_JOB_SLOTS}.")
        self.assistant = assistant
        self._store_factory = store_factory
        self.interaction_logger = interaction_logger
        self.world_access = world_access
        self.structured_logger = structured_logger
        self.metrics = metrics
        self._progress = progress
        self.client_runtime_factory = client_runtime_factory
        self._server_job_gate = server_job_gate
        self._server_consent = server_consent
        # None: the extraction has no limit of its own here (only tests construct it so).
        self._extraction_job_seconds = extraction_job_seconds
        # Hosted deployments only: every server-engine call is held and settled (T-584). None
        # for a single local owner, whose calls are never metered.
        self.usage_meter = usage_meter
        self._clock = clock
        # The product version: another one may ask the model differently (T-346).
        self._release = release
        self._client_slots = threading.BoundedSemaphore(client_slots)
        self._store: AssistantJobStore | None = None
        self._store_lock = threading.Lock()
        self._wake = threading.Event()
        # Both stores prune when they open; a server that runs for weeks does it daily (T-705).
        self._next_prune = time.monotonic() + PRUNE_EVERY_SECONDS
        self._client_wake = threading.Event()
        self._stop = threading.Event()
        self._start_lock = threading.Lock()
        self._thread: threading.Thread | None = None
        self._client_thread: threading.Thread | None = None
        # Client jobs in flight: their threads, and their runtimes once built.
        self._active_lock = threading.Lock()
        self._active_threads: dict[str, threading.Thread] = {}
        self._active_runtimes: dict[str, Any] = {}
        # Client jobs this process took in and has not started (T-437).
        self._unstarted: set[str] = set()
        #: Whether `start` may touch jobs an earlier process left open: not while another
        #: process runs on the same data folder (T-437).
        self.recover_on_start = True
        #: This process's presence file, written with the jobs it claims; empty without one.
        self.runner = ""
        #: Releases the jobs of processes that have ended, beside a neighbour (T-453).
        self.release_ended: Callable[[], None] | None = None
        #: The same while this process runs, without waiting for a neighbour's start (T-464).
        self.look_for_ended: Callable[[], None] | None = None
        self._next_look = 0.0

    @property
    def store(self) -> AssistantJobStore:
        if self._store is None:
            with self._store_lock:
                if self._store is None:
                    self._store = self._store_factory()
        return self._store

    def prepare_store(self) -> None:
        """Make the queue's database now, while only one process is starting (T-437)."""
        _ = self.store

    def start(self) -> None:
        with self._start_lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self.store.runner = self.runner
            if self.recover_on_start:
                self.store.recover_interrupted()
                if self.usage_meter is not None:
                    # Alone on the data folder: every open call of an earlier run is over; its
                    # hold stays its cost (T-584). Beside a neighbour only release_ended does it.
                    self.usage_meter.ledger.abandon_open(self.runner)
            if self.usage_meter is not None:
                self._fold(self.usage_meter)
            if self.release_ended is not None:
                self.release_ended()
            self._next_look = self._clock() + LOOK_FOR_ENDED_SECONDS
            self._stop.clear()
            self._thread = threading.Thread(
                target=self._run, name="quiltor-assistant-jobs", daemon=True
            )
            self._thread.start()
            self._client_thread = threading.Thread(
                target=self._run_clients, name="quiltor-assistant-client-jobs", daemon=True
            )
            self._client_thread.start()

    def close(self, timeout: float = 2.0) -> None:
        """Stop the workers. A client job still waiting for its browser is released (its
        runtime closed, so the wait ends at once) and joined, so no thread outlives this."""
        self._stop.set()
        self._wake.set()
        self._client_wake.set()
        deadline = time.monotonic() + timeout
        self._close_active_runtimes()  # a waiting job is released at once, not after the claimers
        for thread in (self._thread, self._client_thread):
            if thread is not None and thread.is_alive():
                thread.join(timeout=max(0.0, deadline - time.monotonic()))
        # Only now is the set of job threads final: the claiming thread may have started one
        # after the first look, and it must be released and waited for like the others.
        self._close_active_runtimes()
        with self._active_lock:
            threads = list(self._active_threads.values())
        for thread in threads:
            if thread.is_alive():
                thread.join(timeout=max(0.0, deadline - time.monotonic()))
        self._release_unstarted()
        self._release_own()

    def _release_own(self) -> None:
        """Release what this process still runs after the wait (T-453): a neighbour that lives on
        would otherwise find it `running` with a file that is gone. A thread that still finishes
        writes nothing: its claim is no longer the job's."""
        if not self.runner or self._store is None:
            return
        with suppress(Exception):
            self.release_runner(self.runner)

    def release_runner(self, runner: str) -> None:
        """Give back what an ended process held: its queue jobs and its open ledger calls
        (T-453, T-584). Both are tried; a failure of either reaches the caller."""
        try:
            self.store.release_runner(runner)
        finally:
            if self.usage_meter is not None:
                self.usage_meter.ledger.abandon_runner(runner)

    def _release_unstarted(self) -> None:
        """Fail the client jobs taken in here and never started (T-437).

        Only after the threads: a job one of them computes ends with it, and one that outlives
        the wait stays `running` until a process starts alone.
        """
        with self._active_lock:
            job_ids, self._unstarted = self._unstarted, set()
        if not job_ids:
            return
        with suppress(Exception):
            self.store.release_unstarted_client_jobs(job_ids)

    def _close_active_runtime(self, job_id: str) -> None:
        with self._active_lock:
            runtime = self._active_runtimes.get(job_id)
        if runtime is not None:
            self._close_runtime(runtime)

    def _close_active_runtimes(self) -> None:
        with self._active_lock:
            runtimes = list(self._active_runtimes.values())
        for runtime in runtimes:
            self._close_runtime(runtime)

    def submit(self, **kwargs: Any) -> tuple[dict[str, Any], bool]:
        self.start()
        result = self.store.submit(**kwargs)
        if result[1]:
            self.metrics.increment("assistant_jobs_submitted")
            if result[0].get("engine", SERVER) != SERVER:
                with self._active_lock:
                    self._unstarted.add(str(result[0]["id"]))
        self._wake.set()
        self._client_wake.set()
        return result

    def get(self, job_id: str, owner_sub: str, world_id: str) -> dict[str, Any] | None:
        self.start()
        return self.store.get(job_id, owner_sub, world_id)

    def cancel(self, job_id: str, owner_sub: str, world_id: str) -> dict[str, Any] | None:
        self.start()
        result = self.store.cancel(job_id, owner_sub, world_id)
        # A client job waits for its browser; release that wait now, so the account's one
        # client slot is free at once and not only after the answer deadline (F-61-5).
        if result is not None and result.get("cancelRequested"):
            self._close_active_runtime(job_id)
        self._wake.set()
        return result

    def forget_world(self, owner_sub: str, world_id: str) -> None:
        """Remove the jobs of a world that is gone for good and the progress they reported, and
        end those still running (T-705).

        Never raises: the world is gone already. A file that fails is logged. What it keeps then
        goes with the daily prune or at the next start: a job 7 days after it has ended, its
        progress once it has expired. The page cannot ask again.
        """
        try:
            for job_id in self.store.forget_world(owner_sub, world_id):
                self._close_active_runtime(job_id)
        except Exception as exc:  # noqa: BLE001 - a failing queue must not fail the removal
            self._world_jobs_kept(world_id, exc)
        # After the jobs are cancelled: a job that reports later finds no entry and makes none.
        try:
            if self._progress is not None:
                self._progress.forget(owner_sub, world_id)
        except Exception as exc:  # noqa: BLE001 - nor may the progress file
            self._world_jobs_kept(world_id, exc)

    def _world_jobs_kept(self, world_id: str, exc: Exception) -> None:
        self.structured_logger.event(
            "error",
            "assistant.world_jobs_kept",
            world_id=world_id,
            error_type=type(exc).__name__,
        )

    def wait(
        self,
        job_id: str,
        owner_sub: str,
        world_id: str,
        timeout: float | None = None,
    ) -> dict[str, Any]:
        self.start()
        deadline = time.monotonic() + timeout if timeout is not None else None
        while True:
            job = self.store.get(job_id, owner_sub, world_id)
            if job is None:
                raise KeyError(job_id)
            if job["status"] in TERMINAL_STATUSES:
                return job
            if deadline is not None and time.monotonic() >= deadline:
                raise TimeoutError(
                    f"Assistant job {job_id} did not finish before the wait timeout."
                )
            time.sleep(0.25)

    def _claim(self, claim: Callable[[], dict[str, Any] | None], worker: str):
        """One claim; a failing queue (locked or unreadable) pauses the worker, never ends it."""
        try:
            return claim()
        except Exception as exc:  # noqa: BLE001 - the worker must outlive a failing queue
            self.structured_logger.event(
                "error", "assistant.claim_failed", operation=worker, error_type=type(exc).__name__
            )
            self._stop.wait(timeout=CLAIM_RETRY_SECONDS)
            return None

    def _run(self) -> None:
        while not self._stop.is_set():
            self._prune_when_due()
            job = self._claim(self.store.claim_next_server, "server")
            if job is None:
                self._wake.wait(timeout=0.5)
                self._wake.clear()
                continue
            self._execute_guarded(job, self.assistant, gated=True)
            self._wake.set()

    def _prune_when_due(self) -> None:
        if time.monotonic() < self._next_prune:
            return
        self._next_prune = time.monotonic() + PRUNE_EVERY_SECONDS
        # A held or full disk must not end the worker, nor may one file keep the other from its
        # turn; the next day tries again.
        try:
            self.store.prune()
        except Exception as exc:  # noqa: BLE001 - see above
            self._prune_failed("jobs", exc)
        try:
            if self._progress is not None:
                self._progress.prune()
        except Exception as exc:  # noqa: BLE001 - see above
            self._prune_failed("progress", exc)

    def _prune_failed(self, operation: str, exc: Exception) -> None:
        self.structured_logger.event(
            "error", "assistant.prune_failed", operation=operation, error_type=type(exc).__name__
        )

    def _look_for_ended_when_due(self) -> None:
        """A process beside this one may end at any time, not only before this one starts
        (T-464): what it left open is given back, so its jobs do not wait for the next start."""
        if self.look_for_ended is None or self._clock() < self._next_look:
            return
        self._next_look = self._clock() + LOOK_FOR_ENDED_SECONDS
        # A folder that cannot be read must not end the worker; the next look tries again.
        with suppress(Exception):
            self.look_for_ended()

    def _run_clients(self) -> None:
        while not self._stop.is_set():
            # Here and not beside the server's jobs: one of those may hold its thread for hours.
            self._look_for_ended_when_due()
            if not self._client_slots.acquire(timeout=0.5):
                continue
            job = self._claim(self.store.claim_next_client, "client")
            if job is None:
                self._client_slots.release()
                self._client_wake.wait(timeout=0.5)
                self._client_wake.clear()
                continue
            job_id = str(job["id"])
            thread = threading.Thread(
                target=self._run_client_job,
                args=(job,),
                name=f"quiltor-assistant-client-job-{job_id}",
                daemon=True,
            )
            with self._active_lock:
                self._unstarted.discard(job_id)
                self._active_threads[job_id] = thread
            try:
                thread.start()
            except Exception as exc:  # noqa: BLE001 - no thread left: the worker outlives it
                self._not_started(job, exc)

    def _not_started(self, job: dict[str, Any], exc: Exception) -> None:
        """A claimed client job whose thread the system refused: it fails at once, so its account
        and its slot are free again (F-414-7)."""
        self.structured_logger.event(
            "error", "assistant.client_job_not_started", error_type=type(exc).__name__
        )
        with self._active_lock:
            self._active_threads.pop(str(job["id"]), None)
        self._fail(job, ClientEngineFailure("client_unavailable"))
        self._client_slots.release()
        self._stop.wait(timeout=CLAIM_RETRY_SECONDS)

    def _run_client_job(self, job: dict[str, Any]) -> None:
        job_id = str(job["id"])
        runtime = None
        try:
            factory = self.client_runtime_factory
            if factory is not None:
                runtime = factory(job, self.store.request_for(job_id))
            if runtime is None:
                self._fail(job, ClientEngineFailure("client_unavailable"))
                return
            with self._active_lock:
                self._active_runtimes[job_id] = runtime
            # A cancel that came before the runtime was registered found nothing to close
            # (cancel() sets the flag first, then looks here): see for ourselves, so the
            # account's one slot is not held until the answer deadline (F-416-16).
            if self._stop.is_set() or self.store.cancel_requested(job_id):
                self._close_runtime(runtime)
            self._execute_guarded(job, runtime)
        except Exception as exc:  # noqa: BLE001 - a failed job is recorded, never kills the pool
            self._fail(job, exc)
        finally:
            with self._active_lock:
                self._active_runtimes.pop(job_id, None)
                self._active_threads.pop(job_id, None)
                self._unstarted.discard(job_id)  # claimed before submit could note it
            if runtime is not None:
                self._close_runtime(runtime)
            self._client_slots.release()
            self._client_wake.set()

    def _close_runtime(self, runtime: Any) -> None:
        with suppress(Exception):
            runtime.close()

    def _execute_guarded(self, job: dict[str, Any], assistant: Any, *, gated: bool = False) -> None:
        try:
            gate = self._server_job_gate
            if gated and gate is not None and not gate(str(job.get("_ownerSub") or "")):
                # The role was only checked at submit; it may be gone since (S268-100).
                raise PremiumRequiredError("The account no longer holds a confirmed premium role.")
            meter = self.usage_meter
            if gated and meter is not None:
                # The limits were only checked at submit; the day or the budget may be spent
                # since (T-584). The first claim of a new period folds the old detail rows.
                self._fold(meter)
                refused = meter.check_admission(str(job.get("_ownerSub") or ""))
                if refused is not None:
                    raise refused
            self._execute(job, assistant)
        except Exception as exc:  # noqa: BLE001 - a failed job is recorded, never kills the worker
            self._fail(job, exc)

    def _fail(self, job: dict[str, Any], exc: Exception) -> None:
        # Recording the failure is best effort.
        with suppress(Exception):
            self._store_failure(job, exc)
        self.metrics.increment("assistant_jobs_failed", error=type(exc).__name__)
        self.structured_logger.event(
            "error",
            "assistant.worker_failed",
            job_id=str(job["id"]),
            error_type=type(exc).__name__,
        )

    def _store_failure(
        self, job: dict[str, Any], exc: Exception, interaction_id: str = ""
    ) -> dict[str, Any] | None:
        error, error_type = failure_fields(exc)
        return self.store.finish_failure(
            str(job["id"]),
            error,
            error_type,
            assistant_error_status(exc),
            interaction_id,
            claimed_at=job.get("startedAt"),
            reset_at=reset_at_of(exc),
        )

    def _discarded(self, job_id: str) -> None:
        """The job was released while this process computed it; its result is not written."""
        self.structured_logger.event("warning", "assistant.result_discarded", job_id=job_id)

    def _fold(self, meter: UsageMeter) -> None:
        """Fold old ledger rows; a failure is logged and the next claim tries again (T-584)."""
        try:
            meter.fold_due()
        except Exception as exc:  # noqa: BLE001 - a failed fold must not fail a start or a job
            self.structured_logger.event(
                "warning", "assistant.usage_fold_failed", error_type=type(exc).__name__
            )

    @contextmanager
    def _job_deadline(
        self, assistant: Any, engine: str, in_parts: bool, *, owner_sub: str, job_id: str
    ) -> Iterator[None]:
        """Hold a server-engine job to its total time (D-T-399-3f) and, on a hosted
        deployment, meter each of its calls (T-584); client engines keep the relay's own
        deadline and are never metered. The server runtime computes one job at a time, so its
        engine is wrapped for this job and given back afterwards. The deadline sits outside
        the meter: a call the deadline refuses holds nothing."""
        inference = getattr(assistant, "inference", None)
        seconds = self._extraction_job_seconds if in_parts else SERVER_JOB_SECONDS
        if engine != SERVER or inference is None:
            yield
            return
        wrapped = inference
        meter = self.usage_meter
        if meter is not None:
            wrapped = meter.wrap(wrapped, owner_sub=owner_sub, job_id=job_id, runner=self.runner)
        if seconds is not None:
            wrapped = _DeadlineInference(wrapped, self._clock() + seconds, seconds, self._clock)
        allows = self._server_consent
        if allows is not None:
            # Outermost: a refused call is neither counted against the deadline nor held.
            wrapped = _ConsentedInference(wrapped, lambda: allows(owner_sub))
        if wrapped is inference:
            yield
            return
        assistant.inference = wrapped
        try:
            yield
        finally:
            assistant.inference = inference

    def _kept_parts(
        self, job: dict[str, Any], payload: dict[str, Any], assistant: Any
    ) -> KeptParts | None:
        """The finished parts this extraction goes on from (T-346): its own after a restart of
        the server, else those of the job it names. None for a job without parts to keep."""
        if payload.get("mode") != "world_extraction" or not runs_in_parts(payload):
            return None
        job_id = str(job["id"])
        model = getattr(getattr(assistant, "inference", None), "model_identity", "")
        of = fingerprint(
            payload, model=model if isinstance(model, str) else "", release=self._release
        )

        def save(state: dict[str, Any]) -> None:
            # A part that cannot be kept is asked again later; it does not end this run.
            with suppress(Exception):
                self.store.keep_parts(job_id, state, claimed_at=job.get("startedAt"))

        own = payload.get("kept")
        if isinstance(own, dict):
            return KeptParts(of, own, save)
        earlier = str(payload.get("resumeFrom") or "")
        if not earlier:
            return KeptParts(of, None, save)
        state = self.store.kept_parts(
            earlier, str(job.get("_ownerSub") or ""), str(job.get("_worldId") or "")
        )
        return KeptParts(of, state, save, earlier=earlier if state is not None else "")

    def _against_world(
        self, result: dict[str, Any], payload: dict[str, Any], owner_sub: str, world_id: str
    ) -> dict[str, Any]:
        """The answer as it stands for the world of now: one that changed since the question
        makes the answer's proposals stale."""
        language = str(payload.get("language") or "de")
        expected_checkpoint = payload.get("documentRevisions")
        if isinstance(expected_checkpoint, dict):
            expected_revisions = {
                str(key): int(value)
                for key, value in expected_checkpoint.items()
                if isinstance(value, int)
            }
            current_revisions = self.world_access.revisions(owner_sub, world_id)
            if all(
                current_revisions.get(key) == value for key, value in expected_revisions.items()
            ):
                return result
            return _stale_context_result(
                result,
                expected_revisions=expected_revisions,
                current_revisions=current_revisions,
                language=language,
            )
        # Compatibility for jobs queued before document checkpoints shipped.
        expected_revision = int(payload.get("worldRevision") or 0)
        current_revision = self.world_access.revision(owner_sub, world_id)
        if current_revision == expected_revision:
            return result
        return _stale_world_result(
            result,
            expected_revision=expected_revision,
            current_revision=current_revision,
            language=language,
        )

    def _count_failed_parts(self, result: dict[str, Any]) -> None:
        """A partial extraction is a completed job; what failed in it is counted here."""
        for step in result.get("agentTrace") or []:
            if isinstance(step, dict) and step.get("step") == "extraction_failures":
                for failure in step.get("failures") or []:
                    self.metrics.increment(
                        "assistant_extraction_parts_failed",
                        error=str(failure.get("error")),
                        reason=str(failure.get("reason")),
                    )

    def _require_world(self, owner_sub: str, world_id: str) -> None:
        if not self.world_access.exists(owner_sub, world_id):
            raise FileNotFoundError("The world for this assistant job no longer exists.")

    def _execute(self, job: dict[str, Any], assistant: Any) -> None:
        started = time.monotonic()
        job_id = str(job["id"])
        payload = self.store.request_for(job_id)
        question = str(payload.get("question") or "")
        owner_sub = str(job.get("_ownerSub") or "")
        world_id = str(job.get("_worldId") or payload.get("worldId") or "")
        # Which kind of engine computed the answer, for the audit (T-61 part 9). Only the
        # kind and the provider from their closed lists: no model name and no key ever reach
        # the trace.
        engine = str(job.get("engine") or SERVER)
        provider = _provider_of(payload)
        try:
            self._require_world(owner_sub, world_id)
            assistant.reload()
            kept = self._kept_parts(job, payload, assistant)
            with self._job_deadline(
                assistant, engine, runs_in_parts(payload), owner_sub=owner_sub, job_id=job_id
            ):
                result = assistant.complete(
                    question,
                    payload.get("manuscript") or {},
                    payload.get("figures") or {},
                    payload.get("history") or [],
                    payload.get("chapterIds") or [],
                    bool(payload.get("runBatches")),
                    payload.get("progressId") or None,
                    str(payload.get("language") or "de"),
                    mode=str(payload.get("mode") or "chat"),
                    storyboards=payload.get("storyboards") or {},
                    owner_sub=owner_sub,
                    world_id=world_id,
                    world_revision=int(payload.get("worldRevision") or 0),
                    # Checked between the parts of an extraction and between batch groups (T-330).
                    should_stop=lambda: self.store.cancel_requested(job_id),
                    **({"kept": kept} if kept is not None else {}),
                    # Present only on a server started with QUILTOR_EVAL (T-289).
                    sampling=EvalSampling.from_wire(payload.get("sampling")),
                )
            if self.store.cancel_requested(job_id):
                self.store.finish_success(job_id, {}, "", claimed_at=job.get("startedAt"))
                return
            result = _with_engine_step(result, engine, provider)
            self._require_world(owner_sub, world_id)
            result = self._against_world(result, payload, owner_sub, world_id)
            interaction_id = self.interaction_logger.record(
                question,
                result,
                owner_sub=owner_sub,
                world_id=world_id,
                engine=engine,
                provider=provider,
            )
            response = {"ok": True, "interactionId": interaction_id, **result}
            terminal = self.store.finish_success(
                job_id,
                response,
                interaction_id,
                claimed_at=job.get("startedAt"),
                # Only while a later run has something left to ask.
                keep_parts=kept is not None and kept.gap and bool(result.get("extraction")),
            )
            if terminal is None:
                self._discarded(job_id)
            if terminal and terminal["status"] == "completed":
                self.metrics.increment("assistant_jobs_completed")
                self._count_failed_parts(result)
                self.metrics.observe("assistant_job_duration_seconds", time.monotonic() - started)
                self.structured_logger.event(
                    "info",
                    "assistant.job_completed",
                    job_id=job_id,
                    interaction_id=interaction_id,
                    sources=len(result.get("sources", [])),
                    proposals=len(result.get("proposals", [])),
                )
        except Exception as exc:  # noqa: BLE001 - a failed job is recorded, never kills the worker
            interaction_id = ""
            if (
                not self.store.cancel_requested(job_id)
                and question
                and self.world_access.exists(owner_sub, world_id)
            ):
                try:
                    interaction_id = self.interaction_logger.record(
                        question,
                        error=str(exc),
                        owner_sub=owner_sub,
                        world_id=world_id,
                        engine=engine,
                        provider=provider,
                    )
                except Exception as log_exc:  # noqa: BLE001 - a failed interaction log must not mask the job error
                    self.structured_logger.event(
                        "error",
                        "assistant.interaction_log_failed",
                        job_id=job_id,
                        error_type=type(log_exc).__name__,
                    )
            terminal = self._store_failure(job, exc, interaction_id)
            if terminal is None:
                self._discarded(job_id)
            if terminal and terminal["status"] == "failed":
                self.metrics.increment("assistant_jobs_failed", error=type(exc).__name__)
                self.structured_logger.event(
                    "error",
                    "assistant.job_failed",
                    job_id=job_id,
                    error_type=type(exc).__name__,
                )


__all__ = [
    "DEFAULT_CLIENT_JOB_SLOTS",
    "MAX_CLIENT_JOB_SLOTS",
    "SERVER_JOB_SECONDS",
    "AssistantJobRunner",
    "ClientRuntimeFactory",
    "IdempotencyConflict",
    "TooManyOpenJobs",
    "assistant_error_status",
    "classify_assistant_error",
]
