"""The relay: model calls of a client-engine job travel to the browser as tickets (T-61 Teil 2).

The clock is fake where deadlines matter; waits poll it, so moving it is enough to make a
deadline pass. Threads stand in for the job worker that waits and the browser that answers.
"""

from __future__ import annotations

import json
import os
import sqlite3
import tempfile
import threading
import time
import unittest
from collections.abc import Callable
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.bootstrap.application import assistant_client_job_slots, build_assistant_services
from quiltor.infrastructure.inference.relay import RelayInferenceEngine, RelayTicketStore
from quiltor.infrastructure.inference.relay.tickets import (
    ANSWER_LIMIT_SECONDS,
    ANSWER_SECONDS,
    DELIVER_SECONDS,
    FAILURE_WINDOW_SECONDS,
    FINISHED_SECONDS,
    JOB_TOTAL_SECONDS,
    PROGRESS_SECONDS,
    UNSTARTED_SECONDS,
    RelayAnswerTimeout,
    RelayDeliveryTimeout,
    RelayTicketExpired,
    RelayTicketNotFound,
    RelayTooManyFailures,
)
from quiltor.infrastructure.inference.token_cache import BoundedTokenCountCache
from quiltor.infrastructure.persistence.assistant_jobs import (
    ABANDONED_CLIENT_JOB_SECONDS,
    AssistantJobStore,
)
from quiltor.modules.assistant.completion import _run_part
from quiltor.modules.assistant.engines import ClientEngineFailure
from quiltor.modules.assistant.jobs import AssistantJobRunner
from quiltor.modules.assistant.ports import (
    ClientJobRunning,
    IncompleteInferenceResponse,
    InferenceContextTooLargeError,
    InferenceDeadlineError,
    InferenceTimeoutError,
    InferenceUnavailableError,
    InferenceValidationError,
)
from quiltor.modules.assistant.runtime import AssistantRuntime
from tests.python.narrowing import present
from tests.python.test_assistant_jobs import (
    WORLD_ID,
    FakeAssistant,
    FakeInteractionLogger,
    FakeWorldAccess,
    SilentLogger,
    TestMetrics,
    create_world_file,
    execution,
    intent,
)

JOB = "job-1"
ALICE = {"sub": "alice", "session_id": "session-a", "world_id": WORLD_ID}
PAYLOAD = {
    "messages": [{"role": "system", "content": "x" * 300}, {"role": "user", "content": "Wer?"}],
    "max_tokens": 100,
    "response_format": {
        "type": "json_schema",
        "json_schema": {"name": "quiltor_reply", "schema": {"type": "object"}},
    },
}


#: Real seconds to wait for another thread. Only a hang takes that long; the clock that the
#: deadlines follow stands still meanwhile.
PATIENCE = 15.0


class FakeClock:
    def __init__(self) -> None:
        self.now = 1000.0
        self.reads = 0

    def __call__(self) -> float:
        self.reads += 1
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


def _waiter_looked(clock: FakeClock, gone: Callable[[], bool] = lambda: False) -> None:
    """Wait until whoever waits has read the clock and acted on it: two more reads, the
    second of which shows that the first ended nothing. No fixed pause, which a loaded
    machine can outlast."""
    seen = clock.reads
    until = time.monotonic() + PATIENCE
    while clock.reads < seen + 2 and not gone() and time.monotonic() < until:
        time.sleep(0.005)


class Call:
    """`invoke` in a thread of its own, as the job worker runs it."""

    def __init__(self, engine: RelayInferenceEngine, payload: dict[str, Any] = PAYLOAD) -> None:
        self.result: Any = None
        self.error: BaseException | None = None
        self.thread = threading.Thread(target=self._run, args=(engine, payload), daemon=True)
        self.thread.start()

    def _run(self, engine: RelayInferenceEngine, payload: dict[str, Any]) -> None:
        try:
            self.result = engine.invoke(payload)
        except BaseException as exc:
            self.error = exc

    def join(self, timeout: float = 3.0) -> None:
        self.thread.join(timeout)
        if self.thread.is_alive():
            raise AssertionError("invoke did not return")


def _output(content: Any, finish: str = "stop", usage: dict[str, Any] | None = None):
    return {
        "output": {
            "content": content,
            "finishReason": finish,
            **({"usage": usage} if usage else {}),
        }
    }


class RelayTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = FakeClock()
        self.tickets = RelayTicketStore(clock=self.clock)
        self.tickets.bind_job(JOB, **ALICE)
        self.engine = RelayInferenceEngine(
            self.tickets, JOB, {"kind": "webllm", "grammar": True}, clock=self.clock
        )

    def tearDown(self) -> None:
        self.tickets.close()

    def pick_up(self, **binding: str):
        return self.tickets.next_for(**{**ALICE, **binding}, job_id=JOB, wait=2)

    def answer(self, token: str, answer: dict[str, Any], **binding: str):
        return self.tickets.answer(token, **{**ALICE, **binding}, answer=answer)


class RelayDeliveryTests(RelayTestCase):
    def test_an_answer_in_time_comes_back_parsed(self):
        call = Call(self.engine)
        ticket = present(self.pick_up())
        self.assertEqual(ticket.seq, 1)
        self.assertEqual(ticket.payload, PAYLOAD)
        self.answer(ticket.token, _output(json.dumps({"message": "Tarek."})))
        call.join()
        self.assertIsNone(call.error)
        self.assertEqual(call.result["message"], "Tarek.")
        self.assertEqual(call.result["_runtime"]["engine"], "webllm")
        self.assertEqual(call.result["_runtime"]["seq"], 1)

    def test_a_ticket_nobody_picks_up_ends_the_call_as_unavailable(self):
        call = Call(self.engine)
        time.sleep(0.1)
        self.clock.advance(DELIVER_SECONDS + 1)
        call.join()
        self.assertIsInstance(call.error, InferenceUnavailableError)
        self.assertEqual(str(call.error), "client_unavailable")

    def test_a_picked_up_ticket_without_an_answer_times_out(self):
        call = Call(self.engine)
        present(self.pick_up())
        self.clock.advance(301)
        call.join()
        self.assertIsInstance(call.error, InferenceTimeoutError)

    def test_each_engine_kind_waits_its_own_answer_deadline(self):
        """F-61-31: a WebLLM ticket gets the WebLLM deadline, a cloud ticket the cloud one."""
        for kind, seconds in (("webllm", 300.0), ("cloud", 120.0)):
            with self.subTest(kind=kind):
                job = f"job-{kind}"
                self.tickets.bind_job(job, **ALICE)
                engine = RelayInferenceEngine(
                    self.tickets,
                    job,
                    {"kind": kind, "grammar": True},
                    clock=self.clock,
                    answer_seconds={"webllm": 300.0, "cloud": 120.0},
                )
                call = Call(engine)
                present(self.tickets.next_for(**ALICE, job_id=job, wait=2))
                self.clock.advance(seconds + 1)
                call.join()
                error = call.error
                self.assertIsInstance(error, InferenceTimeoutError)
                self.assertEqual(cast(InferenceTimeoutError, error).timeout_seconds, seconds)

    def test_each_part_of_an_extraction_has_its_own_time(self):
        # D-238: a part past its time ends; the next part starts its own. In the browser that is
        # 40 minutes: six slow calls of one part took 18 (T-585).
        for kind, minutes in (("webllm", 40), ("cloud", 20)):
            with self.subTest(kind=kind):
                job = f"parts-{kind}"
                self.tickets.bind_job(job, **ALICE)
                engine = RelayInferenceEngine(
                    self.tickets, job, {"kind": kind, "grammar": True}, clock=self.clock
                )

                def answered(job: str = job, engine: RelayInferenceEngine = engine) -> None:
                    call = Call(engine)
                    # Checked before picking the ticket up: the fake clock stands, so a ticket
                    # that never comes would wait forever.
                    call.thread.join(0.5)
                    self.assertTrue(call.thread.is_alive(), call.error)
                    ticket = present(self.tickets.next_for(**ALICE, job_id=job, wait=2))
                    self.answer(ticket.token, _output("{}"))
                    call.join()
                    self.assertIsNone(call.error)

                answered()
                self.clock.advance((minutes - 1) * 60)
                engine.start_part()
                self.clock.advance((minutes - 1) * 60)
                answered()
                self.clock.advance(2 * 60)
                call = Call(engine)
                call.join()
                self.assertIsInstance(call.error, InferenceDeadlineError)
                self.assertEqual(
                    cast(InferenceDeadlineError, call.error).timeout_seconds, minutes * 60.0
                )

    def test_a_job_in_parts_has_two_hours_altogether(self):
        # D-238: however many parts, the job ends after two hours.
        for _ in range(6):
            self.engine.start_part()
            self.clock.advance(19 * 60)
        self.engine.start_part()
        self.clock.advance(7 * 60)
        call = Call(self.engine)
        call.join()
        self.assertIsInstance(call.error, InferenceDeadlineError)
        self.assertEqual(cast(InferenceDeadlineError, call.error).timeout_seconds, 2 * 60 * 60.0)

    def test_a_ticket_answers_once(self):
        call = Call(self.engine)
        ticket = present(self.pick_up())
        self.answer(ticket.token, _output("{}"))
        call.join()
        with self.assertRaises(RelayTicketExpired):
            self.answer(ticket.token, _output("{}"))

    def test_a_ticket_is_refused_to_anyone_but_its_session(self):
        call = Call(self.engine)
        ticket = present(self.pick_up())
        for binding in ({"session_id": "session-b"}, {"world_id": "b" * 32}, {"sub": "bob"}):
            with self.subTest(binding=binding), self.assertRaises(RelayTicketNotFound):
                self.answer(ticket.token, _output("{}"), **binding)
        with self.assertRaises(RelayTicketNotFound):
            self.answer("no-such-ticket", _output("{}"))
        # The job itself is not this session's either.
        with self.assertRaises(RelayTicketNotFound):
            self.tickets.next_for(**{**ALICE, "session_id": "session-b"}, job_id=JOB, wait=0)
        self.answer(ticket.token, _output("{}"))
        call.join()

    def test_an_earlier_ticket_of_the_job_is_no_longer_valid(self):
        first_call = Call(self.engine)
        first = present(self.pick_up())
        self.answer(first.token, _output("{}"))
        first_call.join()
        second_call = Call(self.engine)
        second = present(self.pick_up())
        self.assertEqual(second.seq, 2)
        with self.assertRaises(RelayTicketNotFound):
            self.answer(first.token, _output("{}"))
        self.answer(second.token, _output("{}"))
        second_call.join()

    def test_five_failures_shut_the_session_out(self):
        call = Call(self.engine)
        ticket = present(self.pick_up())
        for _ in range(4):
            with self.assertRaises(RelayTicketNotFound):
                self.answer("wrong", _output("{}"))
        with self.assertRaises(RelayTooManyFailures):
            self.answer("wrong", _output("{}"))
        with self.assertRaises(RelayTooManyFailures):
            self.answer(ticket.token, _output("{}"))
        # Ten minutes later the session may try again.
        self.clock.advance(601)
        call.join()  # the waiting call has long timed out by then

    def test_a_cancel_wakes_the_waiting_call_at_once(self):
        call = Call(self.engine)
        present(self.pick_up())
        started = time.monotonic()
        self.tickets.cancel(JOB)
        call.join(timeout=1)
        self.assertLess(time.monotonic() - started, 1)
        self.assertIsInstance(call.error, InferenceUnavailableError)
        self.assertEqual(str(call.error), "cancelled")


class RelayProgressTests(RelayTestCase):
    """A browser that is slow but writes keeps its ticket; one that is gone does not (T-585)."""

    #: How often the page looks whether its model wrote on (PROGRESS_POLL_MS).
    POLL = 15.0

    def progress(self, token: str, **binding: str) -> None:
        self.tickets.progress(token, **{**ALICE, **binding})

    def _write(self, call: Call, token: str, seconds: float) -> None:
        """The browser writes for that long and says so at every look."""
        for _ in range(int(seconds / self.POLL)):
            self.clock.advance(self.POLL)
            self.progress(token)
        self._still_waits(call)

    def _still_waits(self, call: Call) -> None:
        _waiter_looked(self.clock, gone=lambda: not call.thread.is_alive())
        self.assertTrue(call.thread.is_alive(), call.error)

    def _timed_out_after(self, call: Call, seconds: float) -> None:
        call.join(PATIENCE)
        self.assertIsInstance(call.error, InferenceTimeoutError)
        self.assertEqual(cast(InferenceTimeoutError, call.error).timeout_seconds, seconds)

    def test_a_slow_answer_that_is_still_being_written_completes(self):
        call = Call(self.engine)
        ticket = present(self.pick_up())
        self._write(call, ticket.token, 420)
        self.answer(ticket.token, _output('{"message": "Tarek."}'))
        call.join(PATIENCE)
        self.assertIsNone(call.error)
        self.assertEqual(call.result["message"], "Tarek.")

    def test_without_progress_the_ticket_ends_at_its_answer_time(self):
        call = Call(self.engine)
        present(self.pick_up())
        self.clock.advance(299)
        self._still_waits(call)
        self.clock.advance(1)
        self._timed_out_after(call, 300.0)

    def test_early_progress_neither_shortens_nor_stretches_the_answer_time(self):
        call = Call(self.engine)
        ticket = present(self.pick_up())
        self._write(call, ticket.token, 150)
        self.clock.advance(149)
        self._still_waits(call)
        self.clock.advance(1)
        self._timed_out_after(call, ANSWER_SECONDS["webllm"])

    def test_a_browser_gone_while_writing_is_given_up_soon_after_its_last_sign(self):
        call = Call(self.engine)
        ticket = present(self.pick_up())
        self._write(call, ticket.token, 300)
        self.clock.advance(PROGRESS_SECONDS - 1)
        self._still_waits(call)
        self.clock.advance(1)
        self._timed_out_after(call, 300 + PROGRESS_SECONDS)
        self.assertLess(PROGRESS_SECONDS, ANSWER_SECONDS["webllm"])

    def test_endless_progress_ends_at_the_limit(self):
        call = Call(self.engine)
        ticket = present(self.pick_up())
        limit = ANSWER_LIMIT_SECONDS["webllm"]
        self._write(call, ticket.token, limit - self.POLL)
        self.clock.advance(self.POLL)
        with self.assertRaises(RelayTicketExpired):
            self.progress(ticket.token)
        self._timed_out_after(call, limit)
        # Not counted: the page could not know.
        self.assertEqual(len(self.tickets._recent_failures(ALICE["session_id"])), 0)

    def test_the_limit_ends_before_another_process_counts_the_job_as_abandoned(self):
        self.assertLessEqual(
            JOB_TOTAL_SECONDS + DELIVER_SECONDS + ANSWER_LIMIT_SECONDS["webllm"],
            ABANDONED_CLIENT_JOB_SECONDS,
        )

    def test_a_cloud_answer_is_not_stretched(self):
        engine = RelayInferenceEngine(
            self.tickets, JOB, {"kind": "cloud", "provider": "openai"}, clock=self.clock
        )
        call = Call(engine)
        ticket = present(self.pick_up())
        self.clock.advance(ANSWER_SECONDS["cloud"] - 1)
        self.progress(ticket.token)
        self.clock.advance(1)
        self._timed_out_after(call, ANSWER_SECONDS["cloud"])

    def test_an_operators_longer_answer_time_stays(self):
        engine = RelayInferenceEngine(
            self.tickets,
            JOB,
            {"kind": "webllm"},
            clock=self.clock,
            answer_seconds={"webllm": 900.0, "cloud": 120.0},
        )
        call = Call(engine)
        ticket = present(self.pick_up())
        self._write(call, ticket.token, 885)
        self.clock.advance(15)
        self._timed_out_after(call, 900.0)

    def test_progress_does_not_stretch_a_resumed_ticket_past_its_part(self):
        engine = RelayInferenceEngine(
            self.tickets, JOB, {"kind": "webllm"}, clock=self.clock, job_seconds=400.0
        )
        call = Call(engine)
        present(self.pick_up())
        self.clock.advance(50)
        self.tickets.resume(JOB, **ALICE, runner="second")
        ticket = present(self.tickets.next_for(**ALICE, job_id=JOB, wait=0, runner="second"))
        self._write(call, ticket.token, 345)
        self.clock.advance(5)
        self._timed_out_after(call, 350.0)

    def test_progress_is_the_sessions_own_and_ends_with_the_ticket(self):
        call = Call(self.engine)
        ticket = present(self.pick_up())
        for binding in ({"session_id": "session-b"}, {"world_id": "b" * 32}, {"sub": "bob"}):
            with self.subTest(binding=binding), self.assertRaises(RelayTicketNotFound):
                self.progress(ticket.token, **binding)
        self.answer(ticket.token, _output("{}"))
        call.join(PATIENCE)
        with self.assertRaises(RelayTicketExpired):
            self.progress(ticket.token)
        self.tickets.release_job(JOB)
        with self.assertRaises(RelayTicketExpired):
            self.progress(ticket.token)


class RelayLatePickUpTests(RelayTestCase):
    """A browser picks a ticket up late; the job goes on (T-414)."""

    #: Just above the largest gap measured (32.1 s); the former deadline was 20 s.
    LATE = 33.0

    def _late_call(self) -> Call:
        call = Call(self.engine)
        while call.thread.is_alive() and not any(
            ticket.state == "issued" for ticket in list(self.tickets._tickets.values())
        ):
            time.sleep(0.005)
        self.clock.advance(self.LATE)
        _waiter_looked(self.clock, gone=lambda: not call.thread.is_alive())
        self.assertTrue(call.thread.is_alive(), call.error)
        return call

    def test_a_ticket_picked_up_late_is_answered_and_the_job_goes_on(self):
        call = self._late_call()
        ticket = present(self.tickets.next_for(**ALICE, job_id=JOB, wait=0))
        # The answer deadline starts with the pick-up, not with the issue.
        self.clock.advance(299)
        self.answer(ticket.token, _output('{"message": "Tarek."}'))
        call.join(PATIENCE)
        self.assertEqual(call.result["message"], "Tarek.")
        second_call = self._late_call()
        second = present(self.tickets.next_for(**ALICE, job_id=JOB, wait=0))
        self.assertEqual(second.seq, 2)
        self.answer(second.token, _output("{}"))
        second_call.join(PATIENCE)
        self.assertIsNone(second_call.error)

    def test_a_late_ticket_goes_to_one_of_two_tabs_and_is_answered_once(self):
        call = self._late_call()
        ticket = present(self.tickets.next_for(**ALICE, job_id=JOB, wait=0))
        self.assertIsNone(self.tickets.next_for(**ALICE, job_id=JOB, wait=0))
        self.answer(ticket.token, _output('{"message": "first"}'))
        with self.assertRaises(RelayTicketExpired):
            self.answer(ticket.token, _output('{"message": "second"}'))
        call.join(PATIENCE)
        self.assertEqual(call.result["message"], "first")

    def test_a_late_answer_does_not_answer_the_ticket_issued_after_it(self):
        call = Call(self.engine)
        old = present(self.pick_up())
        self.clock.advance(301)
        call.join(PATIENCE)
        self.assertIsInstance(call.error, InferenceTimeoutError)
        retry = self._late_call()
        new = present(self.tickets.next_for(**ALICE, job_id=JOB, wait=0))
        with self.assertRaises(RelayTicketNotFound):
            self.answer(old.token, _output('{"message": "old"}'))
        self.answer(new.token, _output('{"message": "new"}'))
        retry.join(PATIENCE)
        self.assertEqual(retry.result["message"], "new")

    def test_a_cancel_of_a_late_ticket_works_at_once_and_nobody_gets_it(self):
        call = self._late_call()
        self.tickets.cancel(JOB)
        call.join(PATIENCE)
        self.assertEqual(str(call.error), "cancelled")
        self.assertIsNone(self.tickets.next_for(**ALICE, job_id=JOB, wait=0))

    def test_a_late_ticket_stays_out_of_other_sessions(self):
        call = self._late_call()
        for foreign in ({"session_id": "session-b"}, {"world_id": "b" * 32}, {"sub": "bob"}):
            with self.subTest(foreign=foreign), self.assertRaises(RelayTicketNotFound):
                self.tickets.next_for(**{**ALICE, **foreign}, job_id=JOB, wait=0)
        # A stranger's own job does not bring this ticket along either.
        stranger = {"sub": "bob", "session_id": "session-c", "world_id": WORLD_ID}
        self.tickets.bind_job("job-b", **stranger)
        self.assertIsNone(self.tickets.next_for(**stranger, job_id="job-b", wait=0))
        ticket = present(self.tickets.next_for(**ALICE, job_id=JOB, wait=0))
        self.answer(ticket.token, _output("{}"))
        call.join(PATIENCE)
        self.assertIsNone(call.error)

    def test_a_closed_tab_ends_the_job_at_the_limit(self):
        call = self._late_call()
        token = next(iter(self.tickets._tickets))
        self.clock.advance(DELIVER_SECONDS - self.LATE)
        call.join(PATIENCE)
        self.assertEqual(cast(ClientEngineFailure, call.error).code, "client_unavailable")
        # The tab coming back after all gets nothing and answers nothing.
        self.assertIsNone(self.tickets.next_for(**ALICE, job_id=JOB, wait=0))
        with self.assertRaises(RelayTicketExpired):
            self.answer(token, _output("{}"))

    def test_an_overdue_ticket_marked_by_another_call_still_names_its_deadline(self):
        """The poll of a returning tab marks the ticket before its waiter looks at the clock;
        that is no cancellation."""
        for picked_up, error in ((False, RelayDeliveryTimeout), (True, RelayAnswerTimeout)):
            with self.subTest(picked_up=picked_up):
                job = f"job-{picked_up}"
                self.tickets.bind_job(job, **ALICE)
                ticket = self.tickets.issue(job, PAYLOAD, engine={}, answer_seconds=300.0)
                if picked_up:
                    present(self.tickets.next_for(**ALICE, job_id=job, wait=0))
                self.clock.advance(DELIVER_SECONDS + 300)
                self.assertIsNone(self.tickets.next_for(**ALICE, job_id=job, wait=0))
                self.assertEqual(ticket.state, "expired")
                with self.assertRaises(error):
                    self.tickets.wait_answer(ticket)


class RelayAfterTheJobTests(RelayTestCase):
    """What happens once a job's engine is closed (T-61 Teil 2, Critic r1)."""

    def _one_call(self) -> None:
        call = Call(self.engine)
        ticket = present(self.pick_up())
        self.answer(ticket.token, _output("{}"))
        call.join()
        self.assertIsNone(call.error)

    def test_after_close_the_next_call_ends_at_once_and_opens_no_ticket(self):
        """F-61-12: a cancel between two model calls of the pipeline."""
        self._one_call()
        self.engine.close()
        call = Call(self.engine)
        call.join(timeout=1)
        self.assertIsInstance(call.error, InferenceUnavailableError)
        self.assertEqual(str(call.error), "cancelled")
        self.assertEqual(
            [t for t in self.tickets._tickets.values() if t.state in {"issued", "delivered"}], []
        )

    def test_the_own_session_polling_a_finished_job_is_no_failure(self):
        """F-61-13: the browser does not know which ticket was the last one."""
        for index in range(7):
            job_id = f"job-{index}"
            self.tickets.bind_job(job_id, **ALICE)
            engine = RelayInferenceEngine(
                self.tickets, job_id, {"kind": "webllm", "grammar": True}, clock=self.clock
            )
            call = Call(engine)
            ticket = present(self.tickets.next_for(**ALICE, job_id=job_id, wait=2))
            self.tickets.answer(ticket.token, **ALICE, answer=_output("{}"))
            call.join()
            engine.close()
            started = time.monotonic()
            self.assertIsNone(self.tickets.next_for(**ALICE, job_id=job_id, wait=2))
            self.assertLess(time.monotonic() - started, 1)
        # Still the right session after seven finished jobs: nothing was counted.
        self.assertEqual(len(self.tickets._recent_failures(ALICE["session_id"])), 0)

    def test_another_session_polling_a_finished_job_still_fails(self):
        self._one_call()
        self.engine.close()
        stranger = {**ALICE, "session_id": "session-b"}
        for _ in range(4):
            with self.assertRaises(RelayTicketNotFound):
                self.tickets.next_for(**stranger, job_id=JOB, wait=0)
        with self.assertRaises(RelayTooManyFailures):
            self.tickets.next_for(**stranger, job_id=JOB, wait=0)

    def test_a_poll_waiting_while_the_job_ends_returns_at_once(self):
        """The long poll stops when the job is released, not at its own deadline."""
        result: list[Any] = []
        poll = threading.Thread(
            target=lambda: result.append(self.tickets.next_for(**ALICE, job_id=JOB, wait=10)),
            daemon=True,
        )
        poll.start()
        time.sleep(0.1)
        started = time.monotonic()
        self.engine.close()
        poll.join(2)
        self.assertFalse(poll.is_alive())
        self.assertLess(time.monotonic() - started, 1)
        self.assertEqual(result, [None])


class RelayKeepsNothingTests(RelayTestCase):
    """T-225: the store of a server that runs for weeks keeps nothing longer than it needs."""

    def test_a_session_that_only_asks_leaves_nothing(self):
        for index in range(50):
            job = f"asked-{index}"
            session = {**ALICE, "session_id": f"session-{index}"}
            self.tickets.bind_job(job, **session)
            self.assertIsNone(self.tickets.next_for(**session, job_id=job, wait=0))
        self.assertEqual(self.tickets._failures, {})

    def test_the_failures_of_sessions_that_never_return_go_after_the_window(self):
        for index in range(50):
            with self.assertRaises(RelayTicketNotFound):
                self.pick_up(session_id=f"stranger-{index}")
        self.assertEqual(len(self.tickets._failures), 50)
        self.clock.advance(FAILURE_WINDOW_SECONDS + 1)
        self.assertIsNone(self.tickets.next_for(**ALICE, job_id=JOB, wait=0))
        self.assertEqual(self.tickets._failures, {})

    def test_a_long_job_does_not_keep_its_prompts_and_answers(self):
        tokens = []
        for _ in range(12):
            call = Call(self.engine)
            ticket = present(self.pick_up())
            tokens.append(ticket.token)
            self.answer(ticket.token, _output("{}"))
            call.join(PATIENCE)
            self.assertIsNone(call.error)
        kept = list(self.tickets._tickets.values())
        self.assertEqual([ticket.token for ticket in kept], tokens)
        self.assertEqual([(ticket.payload, ticket.answer) for ticket in kept], [({}, {})] * 12)
        # The refusals stay: an older ticket is unknown, the last one is spent.
        with self.assertRaises(RelayTicketNotFound):
            self.answer(tokens[0], _output("{}"))
        with self.assertRaises(RelayTicketExpired):
            self.answer(tokens[-1], _output("{}"))

    def test_an_expired_ticket_does_not_keep_its_prompt(self):
        call = Call(self.engine)
        ticket = present(self.pick_up())
        self.clock.advance(301)
        call.join(PATIENCE)
        self.assertIsInstance(call.error, InferenceTimeoutError)
        self.assertEqual(self.tickets._tickets[ticket.token].payload, {})

    def test_a_job_that_never_starts_is_forgotten_after_a_day(self):
        call = Call(self.engine)
        present(self.pick_up())
        for index in range(20):
            self.tickets.bind_job(f"queued-{index}", {"kind": "webllm"}, **ALICE)
        self.clock.advance(UNSTARTED_SECONDS + 1)
        self.tickets.bind_job("new", **ALICE)
        # The job that has opened a ticket is its engine's to release.
        self.assertEqual(set(self.tickets._bindings), {JOB, "new"})
        self.assertEqual(self.tickets._engines, {})
        self.assertEqual(set(self.tickets._unstarted), {"new"})
        self.assertEqual(set(self.tickets._expected_seq), {JOB, "new"})
        call.join(PATIENCE)

    def test_finished_jobs_go_without_a_browser_asking(self):
        self.engine.close()
        self.assertEqual(set(self.tickets._finished), {JOB})
        # It never opened a ticket, so its place in the queue and its count go with it.
        self.assertEqual((self.tickets._unstarted, self.tickets._expected_seq), ({}, {}))
        self.clock.advance(FINISHED_SECONDS + 1)
        self.tickets.bind_job("new", **ALICE)
        self.assertEqual((self.tickets._finished, self.tickets._released), ({}, {}))

    def test_a_job_over_before_its_binding_is_a_finished_one(self):
        engine = RelayInferenceEngine(self.tickets, "quick", {"kind": "webllm"}, clock=self.clock)
        engine.close()
        self.tickets.bind_job("quick", **ALICE)
        self.assertNotIn("quick", self.tickets._bindings)
        self.assertIsNone(self.tickets.next_for(**ALICE, job_id="quick", wait=0))
        with self.assertRaises(RelayTicketNotFound):
            self.tickets.next_for(**{**ALICE, "sub": "bob"}, job_id="quick", wait=0)

    def test_a_call_that_passed_its_check_before_the_close_ends_at_once(self):
        """The close falls between the look at the engine and the ticket, with a binding and
        without one: nobody could pick that ticket up."""
        issue = self.tickets.issue
        for job in (JOB, "unbound"):
            with self.subTest(job=job):
                engine = RelayInferenceEngine(
                    self.tickets, job, {"kind": "webllm", "grammar": True}, clock=self.clock
                )

                def closed_first(*args: Any, engine_: Any = engine, **options: Any):
                    engine_.close()
                    return issue(*args, **options)

                with patch.object(self.tickets, "issue", closed_first):
                    call = Call(engine)
                    call.join()
                self.assertIsInstance(call.error, InferenceUnavailableError)
                self.assertEqual(str(call.error), "cancelled")
                self.assertEqual(self.tickets._tickets, {})


class RelayOutputTests(RelayTestCase):
    def _answered(self, answer: dict[str, Any], payload: dict[str, Any] = PAYLOAD) -> Call:
        call = Call(self.engine, payload)
        ticket = present(self.pick_up())
        self.answer(ticket.token, answer)
        call.join()
        return call

    def test_nesting_too_deep_to_read_is_a_validation_error(self):
        call = self._answered(_output("[" * 100_000))
        self.assertIsInstance(call.error, InferenceValidationError)

    def test_text_that_is_no_json_is_a_validation_error(self):
        call = self._answered(_output("Gern geschehen!"))
        self.assertIsInstance(call.error, InferenceValidationError)

    def test_a_cut_off_answer_is_incomplete_and_the_retry_takes_a_new_ticket(self):
        runtime = AssistantRuntime(
            Path("."),
            Path("."),
            self.engine,
            progress=MagicMock(),
            read_tools=MagicMock(),
            token_cache=BoundedTokenCountCache(),
        )
        result: dict[str, Any] = {}
        worker = threading.Thread(
            target=lambda: result.update(runtime._invoke_with_growth(PAYLOAD, prompt_tokens=10)),
            daemon=True,
        )
        worker.start()
        first = present(self.pick_up())
        self.answer(first.token, _output('{"message": "Tar', finish="length"))
        second = present(self.pick_up())
        self.assertEqual(second.seq, 2)
        self.assertEqual(second.payload["max_tokens"], 200)
        self.answer(second.token, _output('{"message": "Tarek."}'))
        worker.join(3)
        self.assertEqual(result["message"], "Tarek.")

    def test_a_cut_off_answer_alone_raises_incomplete(self):
        call = self._answered(_output('{"message": "Tar', finish="length"))
        self.assertIsInstance(call.error, IncompleteInferenceResponse)

    def test_the_browser_errors_map_onto_the_inference_errors(self):
        call = self._answered({"error": {"code": "provider_error", "status": 401}})
        self.assertIsInstance(call.error, InferenceUnavailableError)
        # A browser whose window is too small is named like a server's (T-456).
        call = self._answered({"error": {"code": "context_too_large", "detail": "too long"}})
        self.assertIsInstance(call.error, InferenceContextTooLargeError)

    def test_a_browser_error_keeps_its_code_and_detail_apart(self):
        call = self._answered(
            {"error": {"code": "engine_unavailable", "detail": "model not loaded"}}
        )
        self.assertIsInstance(call.error, ClientEngineFailure)
        failure = cast(ClientEngineFailure, call.error)
        self.assertEqual((failure.code, failure.detail), ("engine_unavailable", "model not loaded"))

    def test_a_code_outside_the_list_becomes_client_error(self):
        call = self._answered({"error": {"code": "gpu_on_fire", "detail": "x"}})
        self.assertEqual(cast(ClientEngineFailure, call.error).code, "client_error")

    def test_without_grammar_the_request_carries_the_schema_in_the_prompt(self):
        engine = RelayInferenceEngine(
            self.tickets,
            JOB,
            {"kind": "cloud", "provider": "openai", "grammar": False},
            clock=self.clock,
        )
        call = Call(engine)
        ticket = present(self.pick_up())
        self.assertEqual(ticket.payload["response_format"], {"type": "json_object"})
        self.assertIn("JSON schema", ticket.payload["messages"][0]["content"])
        self.answer(ticket.token, _output("{}"))
        call.join()

    def test_the_calibration_follows_the_browser_but_only_so_far(self):
        # A webllm engine starts at 0.9 (T-307); the bound is relative to calibration 1.0.
        estimate = self.engine.count_tokens("y" * 300) / self.engine.calibration
        self._answered(_output("{}", usage={"promptTokens": 1_000_000}))
        self._answered(_output("{}", usage={"promptTokens": 1_000_000}))
        self.assertEqual(self.engine.calibration, 2.0)
        self.assertLessEqual(self.engine.count_tokens("y" * 300), estimate * 2 + 1)
        for _ in range(6):
            self._answered(_output("{}", usage={"promptTokens": 1}))
        self.assertEqual(self.engine.calibration, 0.5)

    def test_the_engine_reports_the_client_window(self):
        self.assertEqual(self.engine.identity, f"relay:{JOB}")
        self.assertEqual(self.engine.status()["contextTokens"], 8192)


class _RelayRuntime:
    """A job runtime whose one model call goes through the relay engine."""

    def __init__(self, engine: RelayInferenceEngine) -> None:
        self.engine = engine
        self.closed = threading.Event()

    def reload(self) -> None:
        pass

    def complete(self, question, *args, **kwargs):
        try:
            return self.engine.invoke(PAYLOAD)
        except InferenceUnavailableError:
            # Some clean-up after the release, so a close() that does not join would
            # return while this thread still runs.
            time.sleep(0.3)
            raise

    def close(self) -> None:
        self.closed.set()
        self.engine.close()


class RelayRunnerCase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.data = Path(self.tmp.name)
        create_world_file(self.data)
        self.tickets = RelayTicketStore()
        self.runtimes: dict[str, _RelayRuntime] = {}

    def tearDown(self) -> None:
        self.tickets.close()
        time.sleep(0.3)
        self.tmp.cleanup()

    def _runner(self, store_factory=None, assistant=None) -> AssistantJobRunner:
        def factory(job: dict[str, Any], request: dict[str, Any]) -> _RelayRuntime:
            runtime = _RelayRuntime(
                RelayInferenceEngine(self.tickets, job["id"], {"kind": "webllm", "grammar": True})
            )
            self.runtimes[job["id"]] = runtime
            return runtime

        return AssistantJobRunner(
            assistant or FakeAssistant(),
            store_factory=store_factory
            or (lambda: AssistantJobStore(self.data / "assistant-jobs.sqlite3")),
            interaction_logger=FakeInteractionLogger(),
            world_access=FakeWorldAccess(self.data),
            structured_logger=SilentLogger(),
            metrics=TestMetrics(),
            client_runtime_factory=factory,
        )

    def _submit(self, runner: AssistantJobRunner, key: str, engine: str = "webllm"):
        job, _ = runner.submit(
            owner_sub="alice",
            world_id=WORLD_ID,
            idempotency_key=key,
            intent=intent(key),
            execution=execution(key),
            engine_kind=engine,
        )
        # As the job route does once submit returns (Teil 3).
        self.tickets.bind_job(job["id"], sub="alice", session_id="s", world_id=WORLD_ID)
        return job

    def _wait_delivered(self, job_id: str):
        ticket = self.tickets.next_for(
            sub="alice", session_id="s", world_id=WORLD_ID, job_id=job_id, wait=3
        )
        return present(ticket)


class RelayRunnerTests(RelayRunnerCase):
    def test_a_cancel_frees_the_account_for_its_next_client_job_at_once(self):
        runner = self._runner()
        try:
            job = self._submit(runner, "first")
            self._wait_delivered(job["id"])
            with self.assertRaises(ClientJobRunning):
                self._submit(runner, "blocked")
            started = time.monotonic()
            runner.cancel(job["id"], "alice", WORLD_ID)
            done = runner.wait(job["id"], "alice", WORLD_ID, timeout=2)
            self.assertLess(time.monotonic() - started, 2)
            self.assertEqual(done["status"], "cancelled")
            self._submit(runner, "second")
        finally:
            runner.close()

    def test_close_releases_a_waiting_client_job_and_joins_its_thread(self):
        runner = self._runner()
        job = self._submit(runner, "waiting")
        self._wait_delivered(job["id"])
        with runner._active_lock:
            threads = list(runner._active_threads.values())
        self.assertEqual(len(threads), 1)
        started = time.monotonic()
        runner.close(timeout=2)
        self.assertLess(time.monotonic() - started, 2)
        self.assertFalse(threads[0].is_alive())
        self.assertTrue(self.runtimes[job["id"]].closed.is_set())

    def test_a_failing_claim_does_not_end_the_client_worker(self):
        class FlakyStore(AssistantJobStore):
            failed = False

            def claim_next_client(self):
                if not FlakyStore.failed:
                    FlakyStore.failed = True
                    raise sqlite3.OperationalError("database is locked")
                return super().claim_next_client()

        runner = self._runner(
            store_factory=lambda: FlakyStore(self.data / "assistant-jobs.sqlite3")
        )
        try:
            job = self._submit(runner, "after-the-failure")
            ticket = self._wait_delivered(job["id"])
            self.assertTrue(FlakyStore.failed)
            self.tickets.answer(
                ticket.token,
                sub="alice",
                session_id="s",
                world_id=WORLD_ID,
                answer=_output(json.dumps({"message": "ok", "proposals": [], "sources": []})),
            )
            done = runner.wait(job["id"], "alice", WORLD_ID, timeout=5)
            self.assertEqual(done["status"], "completed")
        finally:
            runner.close()

    def test_a_failing_claim_does_not_end_the_server_worker(self):
        class FlakyStore(AssistantJobStore):
            failed = False

            def claim_next_server(self):
                if not FlakyStore.failed:
                    FlakyStore.failed = True
                    raise sqlite3.OperationalError("database is locked")
                return super().claim_next_server()

        assistant = FakeAssistant()
        runner = self._runner(
            store_factory=lambda: FlakyStore(self.data / "assistant-jobs.sqlite3"),
            assistant=assistant,
        )
        try:
            job = self._submit(runner, "server-job", engine="server")
            done = runner.wait(job["id"], "alice", WORLD_ID, timeout=5)
            self.assertTrue(FlakyStore.failed)
            self.assertEqual(done["status"], "completed")
        finally:
            runner.close()


class _ExtractionRuntime(_RelayRuntime):
    """The first part of an extraction, with the retry the pipeline gives it (D-248)."""

    def complete(self, question, *args, **kwargs):
        return _run_part(lambda: super(_ExtractionRuntime, self).complete(question))


class ClosedTabTests(RelayRunnerCase):
    """How long a closed tab keeps its account from the next client job (T-414)."""

    def setUp(self) -> None:
        super().setUp()
        self.clock = FakeClock()
        self.tickets = RelayTicketStore(clock=self.clock)
        self.runtime_type: type[_RelayRuntime] = _RelayRuntime

    def _runner(self, store_factory=None, assistant=None) -> AssistantJobRunner:
        runner = super()._runner(store_factory, assistant)

        def factory(job: dict[str, Any], request: dict[str, Any]) -> _RelayRuntime:
            engine = RelayInferenceEngine(
                self.tickets, job["id"], {"kind": "webllm", "grammar": True}, clock=self.clock
            )
            self.runtimes[job["id"]] = runtime = self.runtime_type(engine)
            return runtime

        runner.client_runtime_factory = factory
        return runner

    def _wait_issued(self, job_id: str, seq: int = 1) -> None:
        until = time.monotonic() + PATIENCE
        while time.monotonic() < until:
            if any(
                ticket.job_id == job_id and ticket.seq == seq and ticket.state == "issued"
                for ticket in list(self.tickets._tickets.values())
            ):
                return
            time.sleep(0.005)
        self.fail("No ticket was issued.")

    def _still_refused(self, runner: AssistantJobRunner, key: str) -> None:
        _waiter_looked(self.clock)
        with self.assertRaises(ClientJobRunning):
            self._submit(runner, key)

    def _failed_and_free(self, runner: AssistantJobRunner, job: dict[str, Any]) -> dict[str, Any]:
        done = runner.wait(job["id"], "alice", WORLD_ID, timeout=PATIENCE)
        self.assertEqual(done["status"], "failed")
        # The next job is not only accepted, it runs.
        self._wait_issued(self._submit(runner, "next")["id"])
        return done

    def test_an_unclaimed_ticket_holds_the_account_for_the_pick_up_deadline(self):
        runner = self._runner()
        try:
            job = self._submit(runner, "closed")
            self._wait_issued(job["id"])
            self.clock.advance(DELIVER_SECONDS - 1)
            self._still_refused(runner, "early")
            self.clock.advance(1)
            done = self._failed_and_free(runner, job)
            self.assertEqual(done["engineError"], {"code": "client_unavailable"})
        finally:
            runner.close()

    def test_a_tab_closed_while_computing_holds_the_account_for_the_answer_deadline(self):
        runner = self._runner()
        try:
            job = self._submit(runner, "closed")
            self._wait_delivered(job["id"])
            self.clock.advance(ANSWER_SECONDS["webllm"] - 1)
            self._still_refused(runner, "early")
            self.clock.advance(1)
            self.assertEqual(self._failed_and_free(runner, job)["errorType"], "timeout")
        finally:
            runner.close()

    def test_a_tab_closed_during_an_extraction_adds_the_pick_up_deadline(self):
        # The part is tried once more, and its second ticket finds no browser.
        self.runtime_type = _ExtractionRuntime
        runner = self._runner()
        try:
            job = self._submit(runner, "closed")
            self._wait_delivered(job["id"])
            self.clock.advance(ANSWER_SECONDS["webllm"])
            self._wait_issued(job["id"], seq=2)
            self.clock.advance(DELIVER_SECONDS - 1)
            self._still_refused(runner, "early")
            self.clock.advance(1)
            done = self._failed_and_free(runner, job)
            self.assertEqual(done["engineError"], {"code": "client_unavailable"})
        finally:
            runner.close()

    def test_the_author_frees_the_account_by_cancelling_the_closed_tabs_job(self):
        for delivered in (False, True):
            with self.subTest(delivered=delivered):
                runner = self._runner()
                try:
                    job = self._submit(runner, f"closed-{delivered}")
                    if delivered:
                        self._wait_delivered(job["id"])
                    else:
                        self._wait_issued(job["id"])
                    runner.cancel(job["id"], "alice", WORLD_ID)
                    done = runner.wait(job["id"], "alice", WORLD_ID, timeout=PATIENCE)
                    self.assertEqual(done["status"], "cancelled")
                    after = self._submit(runner, f"after-{delivered}")
                    # Until its ticket is out, a cancel may miss the job's runtime (T-418).
                    self._wait_issued(after["id"])
                    runner.cancel(after["id"], "alice", WORLD_ID)
                    runner.wait(after["id"], "alice", WORLD_ID, timeout=PATIENCE)
                finally:
                    runner.close()


class ClientCacheTests(unittest.TestCase):
    def test_a_client_job_leaves_the_server_cache_alone(self):
        """F-61-1: one cache per client runtime; the server's keeps its counts."""
        with tempfile.TemporaryDirectory() as directory:
            server_engine = MagicMock()
            server_engine.identity = "server:model"
            services = build_assistant_services(
                base=Path("."),
                data=Path(directory),
                assistant=cast(Any, MagicMock()),
                lock=threading.Lock(),
                observability=cast(
                    Any, SimpleNamespace(logger=SilentLogger(), metrics=TestMetrics())
                ),
                capabilities=cast(Any, MagicMock()),
                inference=server_engine,
            )
            factory = present(services.jobs.client_runtime_factory)
            client = factory({"id": "job-c", "engine": "webllm"}, {"engine": {"kind": "webllm"}})
            server_cache = services.runtime.token_cache
            self.assertIsNot(client.token_cache, server_cache)

            server_counts: list[str] = []

            def server_counter(text: str) -> int:
                server_counts.append(text)
                return 1000

            server_cache.count("server:model", "same text", server_counter)
            client.token_cache.count(client.url, "same text", lambda text: 7)
            server_cache.count("server:model", "same text", server_counter)
            self.assertEqual(len(server_counts), 1)
            client.close()


class ClientDeadlineWiringTests(unittest.TestCase):
    def test_the_environment_deadlines_reach_the_client_job_engine(self):
        """F-61-31: the bootstrap hands the configured deadlines to every client engine."""
        environment = {
            "QUILTOR_ASSISTANT_RELAY_ANSWER_SECONDS_WEBLLM": "900",
            "QUILTOR_ASSISTANT_RELAY_ANSWER_SECONDS_CLOUD": "45",
            "QUILTOR_ASSISTANT_RELAY_JOB_MINUTES": "7",
        }
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, environment):
            services = build_assistant_services(
                base=Path("."),
                data=Path(directory),
                assistant=cast(Any, MagicMock()),
                lock=threading.Lock(),
                observability=cast(
                    Any, SimpleNamespace(logger=SilentLogger(), metrics=TestMetrics())
                ),
                capabilities=cast(Any, MagicMock()),
                inference=MagicMock(),
            )
            factory = present(services.jobs.client_runtime_factory)
            client = factory({"id": "job-d", "engine": "webllm"}, {"engine": {"kind": "webllm"}})
            try:
                engine = cast(RelayInferenceEngine, client.inference)
                self.assertIsInstance(engine, RelayInferenceEngine)
                self.assertEqual(engine._answer_seconds, {"webllm": 900.0, "cloud": 45.0})
                self.assertEqual(engine._job_seconds, 7 * 60.0)
            finally:
                client.close()

    def test_the_number_of_client_jobs_is_a_whole_number_from_1_to_64(self):
        for configured, expected in (("", 8), ("  ", 8), ("1", 1), (" 64 ", 64)):
            with self.subTest(configured):
                self.assertEqual(assistant_client_job_slots(configured), expected)
        for configured in ("0", "65", "-1", "1.5", "acht", "\u0661"):
            with self.subTest(configured), self.assertRaises(RuntimeError) as refused:
                assistant_client_job_slots(configured)
            self.assertEqual(
                str(refused.exception),
                "QUILTOR_ASSISTANT_CLIENT_JOBS must be a whole number from 1 to 64.",
            )


if __name__ == "__main__":
    unittest.main()
