"""Infrastructure capabilities consumed by the assistant product module."""

from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping, Sequence
from datetime import datetime
from typing import Any, Protocol, runtime_checkable

from quiltor.modules.assistant.usage_cost import UsageTokens


class TooManyOpenJobs(RuntimeError):
    """The account already has as many queued or running jobs as it may."""

    def __init__(self, limit: int) -> None:
        super().__init__(f"At most {limit} open assistant jobs are allowed.")
        self.limit = limit


class ClientJobRunning(RuntimeError):
    """The account already has an open job on a client engine (T-61).

    One browser computes one job at a time; a second tab waits for the first instead of
    starting a model or a provider call of its own.
    """

    def __init__(self, job_id: str) -> None:
        super().__init__("Another assistant job on a client engine is still open.")
        self.job_id = job_id


class RelayTicketNotFound(LookupError):
    """No relay ticket matches: unknown, someone else's, or not this session's (T-61)."""


class RelayTicketExpired(LookupError):
    """The relay ticket was answered, cancelled, or ran out of time (T-61)."""


class RelayTooManyFailures(LookupError):
    """The session has failed too often recently; refused without looking (T-61)."""


class IdempotencyConflict(RuntimeError):
    """One idempotency key was reused for a different logical request."""


class IncompleteInferenceResponse(RuntimeError):
    #: What the provider billed for the cut answer, where the engine knows it (T-712).
    usage: UsageTokens | None = None

    def __init__(self, raw_content: str, finish_reason: str):
        super().__init__("The local model did not finish the response before its output limit.")
        self.raw_content = raw_content
        self.finish_reason = finish_reason


class InferenceTimeoutError(RuntimeError):
    def __init__(self, timeout_seconds: float):
        self.timeout_seconds = timeout_seconds
        super().__init__(
            f"The local model did not complete the request within {timeout_seconds:g} seconds."
        )


class InferenceDeadlineError(InferenceTimeoutError):
    """A job, or one part of an extraction, ran out of its time (T-330, D-238): not one answer
    that was late, but the time the whole work may take."""


class InferenceUnavailableError(RuntimeError):
    pass


class InferenceBusyError(InferenceUnavailableError):
    """The engine answered that it is unavailable right now (T-245), so it is there and may take
    the next call. An engine that cannot be reached is an InferenceUnavailableError alone."""


class InferenceValidationError(RuntimeError):
    """The runtime returned a response outside the required inference contract."""

    #: What the provider billed for it, where the engine knows it (T-712).
    usage: UsageTokens | None = None
    #: False when asking again would only buy the same answer (T-712).
    repairable: bool = True


class InferenceConnectionLostError(Exception):
    """The connection to a provider broke after the request may have reached it (T-712).

    It may have been served and billed, so it is not asked again by itself. Not a
    RuntimeError, like `InferenceRefusedError`: nothing goes on past it with another call.
    """


class ProviderBusyError(InferenceBusyError):
    """A provider answered that it takes no call now, and from when it may again (T-712)."""

    def __init__(self, message: str, retry_at: datetime) -> None:
        super().__init__(message)
        self.retry_at = retry_at


class InferenceRefusedError(Exception):
    """The model declined the request. Served and billed, so it carries its usage (T-712).

    Not a RuntimeError, like `UsageRefused`: the planner and the tool loop go on without a
    failed call, and a refusal must end the job instead.
    """

    def __init__(self, *, usage: UsageTokens | None = None) -> None:
        super().__init__("The model declined to answer this request.")
        self.usage = usage


class InferenceContextTooLargeError(RuntimeError):
    """The request cannot fit inside the runtime's context window."""


class ChapterTooLongError(InferenceContextTooLargeError):
    """A chosen chapter would take more parts than one extraction may make (T-330).

    Splitting the chapter helps; the world is not the cause."""


class ExtractionIncompleteError(InferenceContextTooLargeError):
    """An extraction stopped with manuscript left over (T-330): nothing reached the model, no
    progress, or the part limit. Nothing of it is returned as if it were complete."""


class ExtractionPartFailedError(RuntimeError):
    """A read step of a part failed (T-330): the part is lost like one the engine did not answer
    (T-416), and a later run goes on from it (T-346)."""


@runtime_checkable
class InferenceEngine(Protocol):
    @property
    def identity(self) -> str: ...

    def reload(self) -> None: ...

    def status(self) -> dict[str, Any]: ...

    def invoke(self, payload: dict[str, Any]) -> dict[str, Any]: ...

    def count_tokens(self, text: str) -> int: ...

    def close(self) -> None: ...


@runtime_checkable
class AssistantInstallation(Protocol):
    """Install/status boundary for the optional local inference runtime."""

    def is_configured(self) -> bool: ...

    def read_state(self) -> dict[str, Any]: ...

    def start_async(self) -> bool: ...

    def update_runtime(self, url: str) -> bool:
        """Start replacing an outdated runtime; True while a start has to wait for it."""

        ...

    def install_selected(self, runtime: str = "auto") -> str:
        """Install a selected local runtime synchronously and return its name."""

        ...


@runtime_checkable
class AssistantJobStore(Protocol):
    def submit(
        self,
        *,
        owner_sub: str,
        world_id: str,
        idempotency_key: str,
        intent: dict[str, Any],
        execution: dict[str, Any],
        progress_id: str | None = None,
        max_open: int | None = None,
        engine_kind: str = "server",
        admit: Callable[[], Exception | None] | None = None,
    ) -> tuple[dict[str, Any], bool]: ...

    def get(self, job_id: str, owner_sub: str, world_id: str) -> dict[str, Any] | None: ...

    def request_for(self, job_id: str) -> dict[str, Any]: ...

    def kept_parts(self, job_id: str, owner_sub: str, world_id: str) -> dict[str, Any] | None: ...

    def keep_parts(
        self, job_id: str, kept: dict[str, Any], *, claimed_at: str | None = None
    ) -> None: ...

    def claim_next_server(self) -> dict[str, Any] | None: ...

    def claim_next_client(self) -> dict[str, Any] | None: ...

    def cancel_requested(self, job_id: str) -> bool: ...

    def cancel(self, job_id: str, owner_sub: str, world_id: str) -> dict[str, Any] | None: ...

    runner: str

    def finish_success(
        self,
        job_id: str,
        result: dict[str, Any],
        interaction_id: str,
        *,
        claimed_at: str | None = None,
        keep_parts: bool = False,
    ) -> dict[str, Any] | None: ...

    def finish_failure(
        self,
        job_id: str,
        error: str,
        error_type: str,
        http_status: int,
        interaction_id: str = "",
        *,
        claimed_at: str | None = None,
        reset_at: str = "",
    ) -> dict[str, Any] | None: ...

    def release_unstarted_client_jobs(self, job_ids: Iterable[str]) -> None: ...

    def release_runner(self, runner: str) -> int: ...

    def recover_interrupted(self) -> None: ...

    def forget_world(self, owner_sub: str, world_id: str) -> list[str]: ...

    def prune(self) -> None: ...


@runtime_checkable
class AssistantInteractionLogger(Protocol):
    def record(
        self,
        question: str,
        response: dict[str, Any] | None = None,
        *,
        error: str = "",
        owner_sub: str,
        world_id: str,
        # The kind of engine that computed the answer (T-61): never a model name or key.
        engine: str = "server",
        # Whose API an own key called (T-264): one of CLOUD_PROVIDERS, else empty.
        provider: str = "",
    ) -> str: ...


@runtime_checkable
class AssistantWorldAccess(Protocol):
    def exists(self, owner_sub: str, world_id: str) -> bool: ...

    def revision(self, owner_sub: str, world_id: str) -> int: ...

    def revisions(self, owner_sub: str, world_id: str) -> dict[str, int]: ...


@runtime_checkable
class AssistantReadToolExecutor(Protocol):
    """Read-only application service injected into the model-controlled tool loop."""

    def catalog(self) -> Sequence[Mapping[str, Any]]: ...

    def execute_many(
        self,
        calls: list[dict[str, Any]],
        *,
        manuscript: dict[str, Any],
        figures: dict[str, Any],
        world_revision: int,
    ) -> Sequence[Mapping[str, Any]]: ...


@runtime_checkable
class AssistantProgressStore(Protocol):
    def start(self, owner_sub: str, world_id: str, progress_id: str, total: int) -> None: ...

    def update(
        self,
        owner_sub: str,
        world_id: str,
        progress_id: str,
        done: int,
        label_key: str,
        label_params: dict[str, Any],
        total: int | None = None,
    ) -> None: ...

    def finish(self, owner_sub: str, world_id: str, progress_id: str) -> None: ...

    def forget(self, owner_sub: str, world_id: str, progress_id: str | None = None) -> None: ...

    def prune(self) -> None: ...

    def read(self, owner_sub: str, world_id: str, progress_id: str) -> dict[str, Any] | None: ...


@runtime_checkable
class TokenCountCache(Protocol):
    def count(self, identity: str, text: str, counter: Callable[[str], int]) -> int: ...

    def stats(self) -> dict[str, int]: ...


JobStoreFactory = Callable[[], AssistantJobStore]

__all__ = [
    "AssistantInstallation",
    "AssistantInteractionLogger",
    "AssistantJobStore",
    "AssistantProgressStore",
    "AssistantReadToolExecutor",
    "AssistantWorldAccess",
    "ClientJobRunning",
    "IdempotencyConflict",
    "IncompleteInferenceResponse",
    "InferenceBusyError",
    "InferenceEngine",
    "InferenceTimeoutError",
    "InferenceUnavailableError",
    "JobStoreFactory",
    "RelayTicketExpired",
    "RelayTicketNotFound",
    "RelayTooManyFailures",
    "TokenCountCache",
    "TooManyOpenJobs",
]
