"""One-time tickets that carry a model call to the browser computing a job (T-61).

The server builds every prompt and checks every answer (D-37). For a job on a client
engine it hands the finished request to the user's browser as a ticket, and takes back
only the model's text. A ticket is bound to the account, the session, the world, the job
and its place in the job's sequence of calls; it is answered once, within its deadline.

Everything lives in memory: a ticket is transport, not data (D-40). The binding of a job
to a session is made when the job is submitted (`bind_job`) and dies with the process,
which is why a restart fails open client jobs (`recover_interrupted`). The worker may
issue a job's first ticket before that binding exists (it claims the job the moment it is
queued); the binding is therefore looked up when the ticket is picked up or answered,
and a ticket nobody may pick up simply runs into its delivery deadline.

Refusals do not say why: an unknown ticket, someone else's ticket and a ticket of another
session look the same (`RelayTicketNotFound`). Failed attempts are counted per session;
after five in ten minutes the session is refused outright (`RelayTooManyFailures`).

One loop of a page works a job at a time, its runner (T-421). A page that comes back asks
to `resume` the job with a runner of its own: the open ticket is handed out again under a
new token, and the loop before it gets no ticket and answers none any more.
"""

from __future__ import annotations

import secrets
import threading
import time
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass, field, replace
from typing import Any

from quiltor.modules.assistant.ports import (
    RelayTicketExpired,
    RelayTicketNotFound,
    RelayTooManyFailures,
)

#: Seconds a browser has to pick up a ticket before the job counts as abandoned (its tab is
#: closed); until then the job occupies its account. Chosen from a single observed value: one
#: gap of 32.1 s within a job, cause unknown (T-419, 3.27). Otherwise at most 2.5 s after an
#: answer and 4.4 s after a lost connection were measured (T-414). 60 s outlasts a gap of 32 s,
#: not one of 180 s.
DELIVER_SECONDS = 60.0
#: Seconds a browser has to answer a ticket it picked up, by engine.
ANSWER_SECONDS = {"webllm": 300.0, "cloud": 120.0}
#: How long one sign of progress keeps a ticket alive past its answer time (T-585). The page looks
#: every 15 s, but a browser lets the timers of a hidden page run only once a minute: two of those
#: and half a minute for the way. A page that is gone sends none, so its ticket ends at its answer
#: time or this long after its last sign, whichever is later.
PROGRESS_SECONDS = 150.0
#: What progress can stretch a picked-up ticket to, by engine; without an entry it stretches none.
#: Three times the 180 s an extraction call took on an M1 Pro (T-585), so an endless reply still
#: ends. With DELIVER_SECONDS it stays within the ten minutes another process waits past
#: JOB_TOTAL_SECONDS before it counts the job as abandoned (ABANDONED_CLIENT_JOB_SECONDS).
ANSWER_LIMIT_SECONDS = {"webllm": 540.0}
#: Seconds one client job may take across all its calls, by engine. In the browser one extraction
#: part took 18 minutes for its six calls (T-585): twice that, rounded up.
JOB_SECONDS = {"webllm": 40 * 60.0, "cloud": 20 * 60.0}
#: Seconds one client job may take altogether when it runs in parts (T-330, D-238): each part
#: has its JOB_SECONDS of its own, the job no more than this.
JOB_TOTAL_SECONDS = 2 * 60 * 60.0
#: How often a job may go on in another loop of a page (T-421).
RESUME_LIMIT = 10
#: Open tickets at once in this process; one client job holds at most one.
TICKET_CAPACITY = 256
FAILURE_LIMIT = 5
FAILURE_WINDOW_SECONDS = 600.0
#: How long a finished job is remembered, so its own session may still poll it once
#: without that counting as a failure (the browser cannot know which ticket was the last).
FINISHED_SECONDS = FAILURE_WINDOW_SECONDS
#: How long a job that has not opened a ticket keeps its binding (T-225). One cancelled while it
#: waits for its turn never gets an engine, so nobody releases it. A client job runs at most
#: JOB_TOTAL_SECONDS, so no job waits a day for its turn.
UNSTARTED_SECONDS = 24 * 60 * 60.0
#: How often a waiter looks at the clock even when nobody notifies it.
_POLL_SECONDS = 0.05


class RelayDeliveryTimeout(TimeoutError):
    """Nobody picked the ticket up in time: the browser is gone."""


class RelayAnswerTimeout(TimeoutError):
    """The browser picked the ticket up but did not answer in time."""

    def __init__(self, seconds: float) -> None:
        super().__init__(f"The browser did not answer within {seconds:g} seconds.")
        self.seconds = seconds


class RelayCancelled(RuntimeError):
    """The job was cancelled, or the store is shutting down."""


class RelayFull(RuntimeError):
    """No ticket can be opened: too many are open in this process."""


@dataclass(frozen=True, slots=True)
class JobBinding:
    sub: str
    session_id: str
    world_id: str


@dataclass(slots=True)
class Ticket:
    token: str
    job_id: str
    seq: int
    payload: dict[str, Any]
    engine: dict[str, Any]
    deliver_by: float
    answer_seconds: float
    #: The deadline of the part or job it belongs to; it binds a ticket handed out again.
    until: float | None = None
    reissued: bool = False
    answer_by: float | None = None
    #: The time it really has from its pick-up: shorter than answer_seconds when `until` cut it,
    #: longer once progress stretched it.
    granted_seconds: float = 0.0
    #: The most progress may stretch granted_seconds to; None for an engine that reports none.
    limit_seconds: float | None = None
    picked_up: float = 0.0
    state: str = "issued"  # issued | delivered | answered | cancelled | expired
    answer: dict[str, Any] = field(default_factory=dict)


class RelayTicketStore:
    def __init__(
        self,
        *,
        clock: Callable[[], float] = time.monotonic,
        token_factory: Callable[[int], str] = secrets.token_urlsafe,
        capacity: int = TICKET_CAPACITY,
    ) -> None:
        self._clock = clock
        self._token_factory = token_factory
        self._capacity = capacity
        self._condition = threading.Condition()
        self._bindings: dict[str, JobBinding] = {}
        # job id -> until when a binding without a ticket is kept
        self._unstarted: dict[str, float] = {}
        self._expected_seq: dict[str, int] = {}
        self._cancelled_jobs: set[str] = set()
        # job id -> until when it is remembered that its engine closed; bound or not (T-225)
        self._released: dict[str, float] = {}
        # job id -> (binding it had, until when it is remembered as finished)
        self._finished: dict[str, tuple[JobBinding, float]] = {}
        # ticket token -> job id, for the tickets of a finished job (F-61-16)
        self._finished_tokens: dict[str, str] = {}
        self._tickets: dict[str, Ticket] = {}
        # job id -> the engine it was submitted for, the loop that works it, its resumes (T-421)
        self._engines: dict[str, dict[str, Any]] = {}
        self._runners: dict[str, str] = {}
        self._resumes: dict[str, int] = {}
        # job id -> the loops a resume replaced; at most one per resume
        self._retired_runners: dict[str, set[str]] = {}
        # token replaced by a resume -> job id
        self._retired_tokens: dict[str, str] = {}
        self._failures: dict[str, deque[float]] = {}
        self._closed = False

    # -- jobs ---------------------------------------------------------------------------

    def bind_job(
        self,
        job_id: str,
        engine: dict[str, Any] | None = None,
        /,
        *,
        sub: str,
        session_id: str,
        world_id: str,
    ) -> None:
        """Remember which session computes this job. Called where the job is submitted, so the
        job may be over already: then it is a finished one from the start."""
        if not (job_id and sub and session_id and world_id):
            raise ValueError("A relay binding needs a job, an account, a session and a world.")
        binding = JobBinding(sub, session_id, world_id)
        with self._condition:
            self._forget_old()
            if job_id in self._released:
                self._finished[job_id] = (binding, self._released[job_id])
                return
            self._bindings[job_id] = binding
            if not self._expected_seq.get(job_id):
                self._unstarted[job_id] = self._clock() + UNSTARTED_SECONDS
            self._expected_seq.setdefault(job_id, 0)
            if engine is not None:
                self._engines[job_id] = dict(engine)

    def release_job(self, job_id: str) -> None:
        """Forget a finished job and every ticket it left.

        Its binding is kept for a while as a finished marker: the job's own session still
        polling it gets nothing, without a failure counted; anyone else still fails.
        """
        with self._condition:
            self._forget_old()
            until = self._clock() + FINISHED_SECONDS
            self._released[job_id] = until
            binding = self._bindings.pop(job_id, None)
            if binding is not None:
                self._finished[job_id] = (binding, until)
                for token, ticket in self._tickets.items():
                    if ticket.job_id == job_id:
                        self._finished_tokens[token] = job_id
                for token, owner in self._retired_tokens.items():
                    if owner == job_id:
                        self._finished_tokens[token] = job_id
            for token in [t for t, owner in self._retired_tokens.items() if owner == job_id]:
                self._retired_tokens.pop(token, None)
            self._drop_job(job_id)
            self._cancelled_jobs.discard(job_id)
            for token in [t for t, ticket in self._tickets.items() if ticket.job_id == job_id]:
                self._tickets.pop(token, None)
            self._condition.notify_all()

    def cancel(self, job_id: str) -> None:
        """Wake whoever waits for this job's answer at once (F-61-5)."""
        with self._condition:
            self._cancelled_jobs.add(job_id)
            for ticket in self._tickets.values():
                if ticket.job_id == job_id and ticket.state in {"issued", "delivered"}:
                    ticket.state = "cancelled"
            self._condition.notify_all()

    def close(self) -> None:
        """Cancel everything; every waiter returns."""
        with self._condition:
            self._closed = True
            for ticket in self._tickets.values():
                if ticket.state in {"issued", "delivered"}:
                    ticket.state = "cancelled"
            self._condition.notify_all()

    # -- the server side ------------------------------------------------------------------

    def issue(
        self,
        job_id: str,
        payload: dict[str, Any],
        *,
        engine: dict[str, Any],
        answer_seconds: float,
        until: float | None = None,
        limit_seconds: float | None = None,
    ) -> Ticket:
        """Open the next ticket of a job. The previous one, if any, is no longer valid.

        `until` bounds the ticket only once a resume hands it out again: reloading the page
        must not stretch the time of the part or the job (T-421). `limit_seconds` is what
        signs of progress may stretch the ticket to (`progress`).
        """
        with self._condition:
            # A call may have looked at its engine just before it closed; release_job has dropped
            # the cancel mark by then (T-225).
            if self._closed or job_id in self._cancelled_jobs or job_id in self._released:
                raise RelayCancelled("The job was cancelled.")
            self._forget_old()
            self._unstarted.pop(job_id, None)
            self._expire_overdue()
            for ticket in self._tickets.values():
                if ticket.job_id == job_id and ticket.state in {"issued", "delivered"}:
                    ticket.state = "expired"
            open_tickets = sum(t.state in {"issued", "delivered"} for t in self._tickets.values())
            if open_tickets >= self._capacity:
                raise RelayFull("Too many relay tickets are open.")
            seq = self._expected_seq.get(job_id, 0) + 1
            self._expected_seq[job_id] = seq
            ticket = Ticket(
                token=self._token_factory(24),
                job_id=job_id,
                seq=seq,
                payload=payload,
                engine=engine,
                deliver_by=self._clock() + DELIVER_SECONDS,
                answer_seconds=answer_seconds,
                until=until,
                limit_seconds=limit_seconds,
            )
            self._tickets[ticket.token] = ticket
            self._condition.notify_all()
            return ticket

    def wait_answer(self, ticket: Ticket) -> dict[str, Any]:
        """Block until the ticket is answered; raise when it cannot be any more.

        The ticket stays until its job ends, so a late answer gets its refusal; the prompt and the
        answer are of no more use and go (T-225).
        """
        with self._condition:
            try:
                return self._wait_answer(ticket)
            finally:
                ticket.payload, ticket.answer = {}, {}

    def _wait_answer(self, ticket: Ticket) -> dict[str, Any]:
        while True:
            if ticket.state == "answered":
                return ticket.answer
            if ticket.state == "cancelled" or self._closed:
                raise RelayCancelled("The job was cancelled.")
            # Another call may have marked an overdue ticket first (_expire_overdue); the
            # clock still says which deadline passed (T-414).
            now = self._clock()
            if ticket.answer_by is None and now >= ticket.deliver_by:
                ticket.state = "expired"
                raise RelayDeliveryTimeout("No browser picked up the request.")
            if ticket.answer_by is not None and now >= ticket.answer_by:
                ticket.state = "expired"
                raise RelayAnswerTimeout(ticket.granted_seconds)
            if ticket.state == "expired":
                raise RelayCancelled("The ticket was replaced.")
            self._condition.wait(timeout=_POLL_SECONDS)

    # -- the browser side -----------------------------------------------------------------

    def next_for(
        self,
        *,
        sub: str,
        session_id: str,
        world_id: str,
        job_id: str,
        wait: float,
        runner: str = "",
    ) -> Ticket | None:
        """The open ticket of this job for this session, waiting up to `wait` seconds.

        None when nothing arrives in time. A job that is not this session's is refused
        like an unknown one. The first runner takes the job; any other is refused as
        expired, without a failure counted, and one replaced while it waits gets None.

        The ticket is a copy: a resume that comes right after must not change the token the
        caller is about to send to the page it replaces (F-421-9).
        """
        deadline = self._clock() + wait
        caller = JobBinding(sub, session_id, world_id)
        with self._condition:
            self._refuse_if_blocked(session_id)
            self._forget_old()
            binding = self._bindings.get(job_id)
            if binding is None and self._finished.get(job_id, (None, 0.0))[0] == caller:
                return None
            if binding != caller:
                self._fail(session_id, RelayTicketNotFound())
            if self._runners.setdefault(job_id, runner) != runner:
                raise RelayTicketExpired()
            while True:
                if self._closed or self._bindings.get(job_id) != caller:
                    return None
                if self._runners.get(job_id) != runner:
                    return None
                self._expire_overdue()
                for ticket in self._tickets.values():
                    if ticket.job_id == job_id and ticket.state == "issued":
                        ticket.state = "delivered"
                        picked_up = self._clock()
                        granted = ticket.answer_seconds
                        if ticket.reissued and ticket.until is not None:
                            granted = min(granted, ticket.until - picked_up)
                        ticket.picked_up = picked_up
                        ticket.granted_seconds = granted
                        ticket.answer_by = picked_up + granted
                        self._condition.notify_all()
                        return replace(ticket)
                if job_id in self._cancelled_jobs or self._clock() >= deadline:
                    return None
                self._condition.wait(timeout=_POLL_SECONDS)

    def resume(
        self, job_id: str, *, sub: str, session_id: str, world_id: str, runner: str
    ) -> dict[str, Any] | None:
        """Let another loop of the job's own page work it: the engine the job is for.

        The open ticket stays the one its call waits for, with a new token and the pick-up
        deadline starting again; the old token answers nothing any more. The same runner
        once more changes nothing. An ended job, one resumed too often, and a late request of
        a loop already replaced are refused as expired. Another session of the same account in the same world may see the job
        anyway and is refused without a failure counted; anyone else counts as usual.
        """
        caller = JobBinding(sub, session_id, world_id)
        with self._condition:
            self._refuse_if_blocked(session_id)
            self._forget_old()
            binding = self._bindings.get(job_id)
            ended = binding is None
            if binding is None and job_id in self._finished:
                binding = self._finished[job_id][0]
            if binding != caller:
                if binding is not None and (binding.sub, binding.world_id) == (sub, world_id):
                    raise RelayTicketNotFound()
                self._fail(session_id, RelayTicketNotFound())
            if ended or self._closed or job_id in self._cancelled_jobs:
                raise RelayTicketExpired()
            if self._runners.get(job_id) == runner:
                return self._engines.get(job_id)
            retired = self._retired_runners.setdefault(job_id, set())
            if runner in retired or self._resumes.get(job_id, 0) >= RESUME_LIMIT:
                raise RelayTicketExpired()
            if job_id in self._runners:
                retired.add(self._runners[job_id])
            self._resumes[job_id] = self._resumes.get(job_id, 0) + 1
            self._runners[job_id] = runner
            self._expire_overdue()
            for token, ticket in list(self._tickets.items()):
                if ticket.job_id == job_id and ticket.state in {"issued", "delivered"}:
                    self._tickets.pop(token)
                    self._retired_tokens[token] = job_id
                    ticket.token = self._token_factory(24)
                    ticket.reissued = True
                    ticket.state = "issued"
                    ticket.answer_by = None
                    ticket.deliver_by = self._clock() + DELIVER_SECONDS
                    if ticket.until is not None:
                        ticket.deliver_by = min(ticket.deliver_by, ticket.until)
                    self._tickets[ticket.token] = ticket
            self._condition.notify_all()
            return self._engines.get(job_id)

    def job_of(self, token: str, *, sub: str, session_id: str, world_id: str) -> str | None:
        """The job of the caller's own ticket, or None. It only reads: nothing is counted."""
        with self._condition:
            ticket = self._tickets.get(token)
            if ticket is None:
                return None
            if self._bindings.get(ticket.job_id) != JobBinding(sub, session_id, world_id):
                return None
            return ticket.job_id

    def answer(
        self,
        token: str,
        *,
        sub: str,
        session_id: str,
        world_id: str,
        answer: dict[str, Any],
    ) -> Ticket:
        """Hand the browser's answer to the waiting call. Each ticket answers once.

        A late answer of the job's own session to a ticket of a finished job (cancelled
        ones included: the runner releases them at once) is refused as expired without
        counting (F-61-16): the browser may have finished computing just as the job
        ended. Anyone else still fails as before.
        """
        with self._condition:
            ticket = self._own_ticket(token, JobBinding(sub, session_id, world_id))
            if ticket.seq != self._expected_seq.get(ticket.job_id):
                self._fail(session_id, RelayTicketNotFound())
            if ticket.state != "delivered":
                self._fail(session_id, RelayTicketExpired())
            ticket.state = "answered"
            ticket.answer = answer
            self._condition.notify_all()
            return ticket

    def progress(self, token: str, *, sub: str, session_id: str, world_id: str) -> None:
        """The browser's model wrote on since its last sign: the ticket stays open a while longer.

        It never shortens a ticket's time, nor stretches it past its limit, nor past `until`
        once a resume handed it out again (T-421). A ticket no longer open is refused as expired
        without a failure counted: the sign may cross the page's own answer.
        """
        with self._condition:
            ticket = self._own_ticket(token, JobBinding(sub, session_id, world_id))
            if ticket.state != "delivered":
                raise RelayTicketExpired()
            if ticket.limit_seconds is None:
                return
            stretched = min(
                self._clock() + PROGRESS_SECONDS - ticket.picked_up, ticket.limit_seconds
            )
            if ticket.reissued and ticket.until is not None:
                stretched = min(stretched, ticket.until - ticket.picked_up)
            if stretched > ticket.granted_seconds:
                ticket.granted_seconds = stretched
                ticket.answer_by = ticket.picked_up + stretched

    # -- helpers --------------------------------------------------------------------------

    def _own_ticket(self, token: str, caller: JobBinding) -> Ticket:
        """The caller's ticket behind a token, overdue ones marked; raises when it is not theirs
        or belongs to a job or a loop that is over."""
        self._refuse_if_blocked(caller.session_id)
        self._forget_old()
        finished_job = self._finished_tokens.get(token)
        if finished_job is not None and self._finished.get(finished_job, (None,))[0] == caller:
            raise RelayTicketExpired()
        retired_job = self._retired_tokens.get(token)
        if retired_job is not None and self._bindings.get(retired_job) == caller:
            # The loop a resume replaced answers late: refused, no failure (T-421).
            raise RelayTicketExpired()
        ticket = self._tickets.get(token)
        if ticket is None or self._bindings.get(ticket.job_id) != caller:
            self._fail(caller.session_id, RelayTicketNotFound())
        assert ticket is not None  # noqa: S101 - _fail always raises
        self._expire_overdue()
        return ticket

    def _expire_overdue(self) -> None:
        now = self._clock()
        for ticket in self._tickets.values():
            if (ticket.state == "issued" and now >= ticket.deliver_by) or (
                ticket.state == "delivered"
                and ticket.answer_by is not None
                and now >= ticket.answer_by
            ):
                ticket.state = "expired"

    def _drop_job(self, job_id: str) -> None:
        for kept in (
            self._unstarted,
            self._engines,
            self._runners,
            self._resumes,
            self._retired_runners,
            self._expected_seq,
        ):
            kept.pop(job_id, None)

    def _forget_old(self) -> None:
        """Drop what has outlived its time. Every way in calls it, not only a browser's."""
        now = self._clock()
        for job_id in [j for j, until in self._released.items() if until <= now]:
            self._released.pop(job_id, None)
        for job_id in [j for j, until in self._unstarted.items() if until <= now]:
            self._bindings.pop(job_id, None)
            self._drop_job(job_id)
        cutoff = now - FAILURE_WINDOW_SECONDS
        for session_id in [s for s, times in self._failures.items() if times[-1] < cutoff]:
            self._failures.pop(session_id, None)
        for job_id in [j for j, (_, until) in self._finished.items() if until <= now]:
            self._finished.pop(job_id, None)
        for token in [t for t, j in self._finished_tokens.items() if j not in self._finished]:
            self._finished_tokens.pop(token, None)

    def _recent_failures(self, session_id: str) -> deque[float]:
        """The session's failures within the window; asking keeps nothing (T-225)."""
        failures = self._failures.get(session_id, deque())
        cutoff = self._clock() - FAILURE_WINDOW_SECONDS
        while failures and failures[0] < cutoff:
            failures.popleft()
        if not failures:
            self._failures.pop(session_id, None)
        return failures

    def _refuse_if_blocked(self, session_id: str) -> None:
        if len(self._recent_failures(session_id)) >= FAILURE_LIMIT:
            raise RelayTooManyFailures("Too many failed relay requests from this session.")

    def _fail(self, session_id: str, error: LookupError) -> None:
        failures = self._recent_failures(session_id)
        failures.append(self._clock())
        self._failures[session_id] = failures
        if len(failures) >= FAILURE_LIMIT:
            raise RelayTooManyFailures("Too many failed relay requests from this session.")
        raise error


__all__ = [
    "ANSWER_LIMIT_SECONDS",
    "ANSWER_SECONDS",
    "DELIVER_SECONDS",
    "FAILURE_LIMIT",
    "JOB_SECONDS",
    "JOB_TOTAL_SECONDS",
    "PROGRESS_SECONDS",
    "RESUME_LIMIT",
    "JobBinding",
    "RelayAnswerTimeout",
    "RelayCancelled",
    "RelayDeliveryTimeout",
    "RelayFull",
    "RelayTicketExpired",
    "RelayTicketNotFound",
    "RelayTicketStore",
    "RelayTooManyFailures",
    "Ticket",
]
