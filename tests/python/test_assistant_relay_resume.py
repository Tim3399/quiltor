"""A page that comes back goes on with its client job (T-421).

The clock is fake where deadlines matter, and every test waits for the ticket or the thread
it needs, never for a fixed pause (F-414-6).
"""

from __future__ import annotations

import json
import threading
import time
from collections import Counter
from typing import Any, cast

import _isolation  # noqa: F401

from quiltor.infrastructure.inference.relay import RelayInferenceEngine, RelayTicketStore
from quiltor.infrastructure.inference.relay.tickets import (
    DELIVER_SECONDS,
    RESUME_LIMIT,
    RelayTicketExpired,
    RelayTicketNotFound,
    RelayTooManyFailures,
)
from quiltor.modules.assistant.completion import _run_part
from quiltor.modules.assistant.engines import ClientEngineFailure
from quiltor.modules.assistant.ports import InferenceTimeoutError
from tests.python.logged_requests import logged_requests
from tests.python.narrowing import present
from tests.python.test_assistant_relay_engine import (
    ALICE,
    JOB,
    PATIENCE,
    PAYLOAD,
    Call,
    FakeClock,
    RelayTestCase,
    _output,
    _waiter_looked,
)
from tests.python.test_assistant_relay_routes import RelayRouteTestCase

BROWSER = {"kind": "webllm", "grammar": True}


class ThreadClock(FakeClock):
    """A fake clock that knows how often each thread looked at it."""

    def __init__(self) -> None:
        super().__init__()
        self.by_thread: Counter[int] = Counter()

    def __call__(self) -> float:
        self.by_thread[threading.get_ident()] += 1
        return super().__call__()


class ResumeTestCase(RelayTestCase):
    def setUp(self) -> None:
        self.clock = ThreadClock()
        self.tickets = RelayTicketStore(clock=self.clock)
        self.tickets.bind_job(JOB, BROWSER, **ALICE)
        self.engine = self._engine()

    def _engine(self, **options: Any) -> RelayInferenceEngine:
        return RelayInferenceEngine(self.tickets, JOB, BROWSER, clock=self.clock, **options)

    def pick_up(self, runner: str = "first", **binding: str):
        """Poll until the ticket is there. The fake clock would never end a long poll."""
        until = time.monotonic() + PATIENCE
        while time.monotonic() < until:
            ticket = self.tickets.next_for(
                **{**ALICE, **binding}, job_id=JOB, wait=0, runner=runner
            )
            if ticket is not None:
                return ticket
            time.sleep(0.005)
        return None

    def look(self, runner: str):
        return self.tickets.next_for(**ALICE, job_id=JOB, wait=0, runner=runner)

    def resume(self, runner: str, **binding: str):
        return self.tickets.resume(JOB, **{**ALICE, **binding}, runner=runner)

    def failures(self, session: str = ALICE["session_id"]) -> int:
        return len(self.tickets._recent_failures(session))

    def _waiting_poll(self, runner: str) -> tuple[threading.Thread, list[Any]]:
        """A long poll that is certainly inside its wait."""
        result: list[Any] = []
        poll = threading.Thread(
            target=lambda: result.append(
                self.tickets.next_for(**ALICE, job_id=JOB, wait=2, runner=runner)
            ),
            daemon=True,
        )
        poll.start()
        until = time.monotonic() + PATIENCE
        while self.clock.by_thread[poll.ident or 0] < 20 and time.monotonic() < until:
            time.sleep(0.005)
        self.assertTrue(poll.is_alive())
        return poll, result


class ResumeTests(ResumeTestCase):
    def test_a_ticket_already_picked_up_is_handed_out_again_and_answered(self):
        """F-421-1: a new start of the same session need not wait for the answer deadline."""
        call = Call(self.engine)
        old = present(self.pick_up())
        old_token = old.token
        self.clock.advance(100)
        self.assertEqual(self.resume("second"), BROWSER)
        new = present(self.look("second"))
        self.assertEqual((new.seq, new.payload), (old.seq, old.payload))
        self.assertNotEqual(new.token, old_token)
        # The old page's answer is refused, and that is no failure.
        with self.assertRaises(RelayTicketExpired):
            self.answer(old_token, _output('{"message": "old"}'))
        self.assertEqual(self.failures(), 0)
        # The answer deadline starts with the new pick-up.
        self.clock.advance(299)
        self.answer(new.token, _output('{"message": "new"}'))
        call.join(PATIENCE)
        self.assertEqual(call.result["message"], "new")

    def test_a_ticket_nobody_picked_up_gets_the_whole_pick_up_deadline_again(self):
        call = Call(self.engine)
        self.assertTrue(self._issued(call))
        self.clock.advance(DELIVER_SECONDS - 1)
        self.resume("second")
        self.clock.advance(DELIVER_SECONDS - 1)
        _waiter_looked(self.clock, gone=lambda: not call.thread.is_alive())
        self.answer(present(self.look("second")).token, _output("{}"))
        call.join(PATIENCE)
        self.assertIsNone(call.error)

    def test_an_old_poll_gets_neither_the_open_ticket_nor_the_next_one(self):
        for open_ticket in (True, False):
            with self.subTest(open_ticket=open_ticket):
                self.setUp()
                call = Call(self.engine)
                ticket = present(self.pick_up())
                if not open_ticket:
                    self.answer(ticket.token, _output("{}"))
                    call.join(PATIENCE)
                poll, result = self._waiting_poll("first")
                self.resume("second")
                if not open_ticket:
                    call = Call(self.engine)
                new = present(self.pick_up("second"))
                poll.join(PATIENCE)
                self.assertEqual(result, [None])
                self.answer(new.token, _output('{"message": "new"}'))
                call.join(PATIENCE)
                self.assertEqual(call.result["message"], "new")
                self.tickets.close()

    def test_a_poll_that_waits_ends_at_once_when_it_is_replaced(self):
        poll, result = self._waiting_poll("first")
        self.resume("second")
        # The clock stands still: only the replacement can end it.
        poll.join(PATIENCE)
        self.assertEqual(result, [None])

    def test_the_same_start_once_more_changes_nothing(self):
        call = Call(self.engine)
        present(self.pick_up())
        self.resume("second")
        token = present(self.look("second")).token
        self.assertEqual(self.resume("second"), BROWSER)
        self.assertEqual(self.tickets._tickets[token].state, "delivered")
        self.assertEqual(self.tickets._resumes[JOB], 1)
        self.answer(token, _output("{}"))
        call.join(PATIENCE)
        self.assertIsNone(call.error)

    def test_another_runner_gets_nothing_and_no_failure_is_counted(self):
        call = Call(self.engine)
        ticket = present(self.pick_up())
        for _ in range(7):
            with self.assertRaises(RelayTicketExpired):
                self.look("second")
        self.assertEqual(self.failures(), 0)
        self.answer(ticket.token, _output("{}"))
        call.join(PATIENCE)

    def test_a_page_without_runners_works_as_before(self):
        call = Call(self.engine)
        self.assertTrue(self._issued(call))
        ticket = present(self.tickets.next_for(**ALICE, job_id=JOB, wait=0))
        self.assertIsNone(self.tickets.next_for(**ALICE, job_id=JOB, wait=0))
        self.answer(ticket.token, _output("{}"))
        call.join(PATIENCE)
        self.assertIsNone(call.error)

    def test_two_runners_one_after_the_other_make_one_answer(self):
        call = Call(self.engine)
        tokens = [present(self.pick_up()).token]
        for runner in ("second", "third"):
            self.resume(runner)
            tokens.append(present(self.look(runner)).token)
        self.assertEqual(len(set(tokens)), 3)
        for token in tokens[:2]:
            with self.assertRaises(RelayTicketExpired):
                self.answer(token, _output('{"message": "old"}'))
        self.answer(tokens[2], _output('{"message": "third"}'))
        call.join(PATIENCE)
        self.assertEqual(call.result["message"], "third")
        self.assertEqual(self.failures(), 0)
        with self.assertRaises(RelayTicketExpired):
            self.answer(tokens[2], _output('{"message": "again"}'))

    def test_the_next_parts_go_to_the_runner_that_resumed(self):
        call = Call(self.engine)
        present(self.pick_up())
        self.resume("second")
        for seq in (1, 2, 3):
            ticket = present(self.pick_up("second"))
            self.assertEqual(ticket.seq, seq)
            self.answer(ticket.token, _output("{}"))
            call.join(PATIENCE)
            self.assertIsNone(call.error)
            if seq < 3:
                self.engine.start_part()
                call = Call(self.engine)
        with self.assertRaises(RelayTicketExpired):
            self.look("first")

    def test_a_late_resume_of_a_replaced_loop_changes_nothing(self):
        """F-421-8: a request sent before the reload that arrives after the new page's."""
        call = Call(self.engine)
        present(self.pick_up("page-1"))
        self.resume("page-2")
        self.resume("page-3")
        ticket = present(self.look("page-3"))
        for late in ("page-1", "page-2") * 4:
            with self.assertRaises(RelayTicketExpired):
                self.resume(late)
        self.assertEqual(self.failures(), 0)
        self.assertEqual(self.tickets._runners[JOB], "page-3")
        self.assertEqual(self.tickets._resumes[JOB], 2)
        # The living page still answers, and the next ticket is its own too.
        self.answer(ticket.token, _output('{"message": "page-3"}'))
        call.join(PATIENCE)
        self.assertEqual(call.result["message"], "page-3")
        call = Call(self.engine)
        self.answer(present(self.pick_up("page-3")).token, _output("{}"))
        call.join(PATIENCE)
        self.assertIsNone(call.error)

    def test_a_ticket_handed_out_keeps_its_token_through_a_resume(self):
        """F-421-9: what next_for returned is a copy, not the ticket the store goes on with."""
        call = Call(self.engine)
        old = present(self.pick_up("page-1"))
        before = (old.token, old.granted_seconds, old.payload, old.state)
        self.resume("page-2")
        self.assertEqual((old.token, old.granted_seconds, old.payload, old.state), before)
        new = present(self.look("page-2"))
        self.assertNotEqual(new.token, old.token)
        self.answer(new.token, _output("{}"))
        call.join(PATIENCE)
        self.assertIsNone(call.error)

    def test_an_overdue_ticket_is_not_revived(self):
        """F-421-10: nobody waits here, so only the resume itself can notice the deadline."""
        for picked_up in (False, True):
            with self.subTest(picked_up=picked_up):
                self.setUp()
                ticket = self.tickets.issue(JOB, PAYLOAD, engine=BROWSER, answer_seconds=300.0)
                if picked_up:
                    present(self.look("first"))
                self.clock.advance(300 if picked_up else DELIVER_SECONDS)
                self.resume("second")
                self.assertEqual(ticket.state, "expired")
                self.assertIsNone(self.look("second"))

    def test_the_eleventh_resume_is_refused_and_the_tenth_goes_on(self):
        call = Call(self.engine)
        present(self.pick_up())
        for number in range(RESUME_LIMIT):
            self.resume(f"r{number}")
        with self.assertRaises(RelayTicketExpired):
            self.resume("one-too-many")
        self.assertEqual(self.failures(), 0)
        last = f"r{RESUME_LIMIT - 1}"
        self.assertEqual(self.resume(last), BROWSER)
        self.answer(present(self.look(last)).token, _output("{}"))
        call.join(PATIENCE)
        self.assertIsNone(call.error)

    def _issued(self, call: Call) -> bool:
        until = time.monotonic() + PATIENCE
        while call.thread.is_alive() and time.monotonic() < until:
            if any(t.state == "issued" for t in list(self.tickets._tickets.values())):
                return True
            time.sleep(0.005)
        return False


class ResumeRefusalTests(ResumeTestCase):
    def test_another_session_of_the_account_in_this_world_is_no_failure(self):
        for _ in range(7):
            with self.assertRaises(RelayTicketNotFound):
                self.resume("second", session_id="session-b")
        self.assertEqual(self.failures("session-b"), 0)
        self.assertNotIn(JOB, self.tickets._runners)

    def test_another_account_or_world_is_a_failure(self):
        for binding in (
            {"sub": "bob", "session_id": "session-c"},
            {"world_id": "b" * 32, "session_id": "session-d"},
            {"sub": "bob", "world_id": "b" * 32, "session_id": "session-e"},
        ):
            with self.subTest(binding=binding):
                for _ in range(4):
                    with self.assertRaises(RelayTicketNotFound):
                        self.resume("second", **binding)
                with self.assertRaises(RelayTooManyFailures):
                    self.resume("second", **binding)

    def test_an_unknown_job_is_a_failure(self):
        with self.assertRaises(RelayTicketNotFound):
            self.tickets.resume("no-such-job", **ALICE, runner="second")
        self.assertEqual(self.failures(), 1)

    def test_a_shut_out_session_cannot_resume(self):
        for _ in range(5):
            with self.assertRaises((RelayTicketNotFound, RelayTooManyFailures)):
                self.answer("wrong", _output("{}"))
        with self.assertRaises(RelayTooManyFailures):
            self.resume("second")

    def test_an_ended_job_is_expired_for_its_session_and_unknown_to_the_rest(self):
        self.engine.close()
        with self.assertRaises(RelayTicketExpired):
            self.resume("second")
        self.assertEqual(self.failures(), 0)
        with self.assertRaises(RelayTicketNotFound):
            self.resume("second", session_id="session-b")
        self.assertEqual(self.failures("session-b"), 0)
        with self.assertRaises(RelayTicketNotFound):
            self.resume("second", sub="bob", session_id="session-c")
        self.assertEqual(self.failures("session-c"), 1)

    def test_a_replaced_page_answering_an_ended_job_is_no_failure(self):
        """F-421-4."""
        call = Call(self.engine)
        old_token = present(self.pick_up()).token
        self.resume("second")
        self.answer(present(self.look("second")).token, _output("{}"))
        call.join(PATIENCE)
        self.engine.close()
        with self.assertRaises(RelayTicketExpired):
            self.answer(old_token, _output("{}"))
        self.assertEqual(self.failures(), 0)
        # A stranger still fails with it, and the job left nothing behind.
        with self.assertRaises(RelayTicketNotFound):
            self.answer(old_token, _output("{}"), session_id="session-b")
        self.assertEqual(self.failures("session-b"), 1)
        for left in (
            self.tickets._runners,
            self.tickets._resumes,
            self.tickets._engines,
            self.tickets._retired_runners,
        ):
            self.assertNotIn(JOB, left)
        self.assertEqual(self.tickets._retired_tokens, {})

    def test_a_stranger_with_a_replaced_token_fails(self):
        call = Call(self.engine)
        old_token = present(self.pick_up()).token
        self.resume("second")
        with self.assertRaises(RelayTicketNotFound):
            self.answer(old_token, _output("{}"), session_id="session-b")
        self.assertEqual(self.failures("session-b"), 1)
        self.tickets.cancel(JOB)
        call.join(PATIENCE)

    def test_a_cancel_wins_before_and_after_a_resume(self):
        for resumed in (False, True):
            with self.subTest(resumed=resumed):
                self.setUp()
                call = Call(self.engine)
                present(self.pick_up())
                if resumed:
                    self.resume("second")
                self.tickets.cancel(JOB)
                with self.assertRaises(RelayTicketExpired):
                    self.resume("third")
                call.join(PATIENCE)
                self.assertEqual(str(call.error), "cancelled")
                self.assertIsNone(self.look("second" if resumed else "first"))
                self.assertEqual(self.failures(), 0)

    def test_a_closed_store_resumes_nothing(self):
        self.tickets.close()
        with self.assertRaises(RelayTicketExpired):
            self.resume("second")


class ResumeDeadlineTests(ResumeTestCase):
    def test_a_resumed_ticket_must_be_answered_within_the_time_of_the_part(self):
        call = Call(self._engine(job_seconds=100.0))
        present(self.pick_up())
        self.clock.advance(70)
        self.resume("second")
        self.clock.advance(10)
        ticket = present(self.look("second"))
        self.assertEqual(ticket.granted_seconds, 20.0)
        self.clock.advance(19)
        _waiter_looked(self.clock, gone=lambda: not call.thread.is_alive())
        self.assertTrue(call.thread.is_alive(), call.error)
        self.clock.advance(1)
        call.join(PATIENCE)
        self.assertIsInstance(call.error, InferenceTimeoutError)
        self.assertEqual(cast(InferenceTimeoutError, call.error).timeout_seconds, 20.0)

    def test_a_resumed_ticket_must_be_picked_up_within_the_time_of_the_part(self):
        call = Call(self._engine(job_seconds=100.0))
        present(self.pick_up())
        self.clock.advance(70)
        self.resume("second")
        self.clock.advance(30)
        call.join(PATIENCE)
        self.assertEqual(cast(ClientEngineFailure, call.error).code, "client_unavailable")

    def test_resuming_over_and_over_does_not_stretch_the_part(self):
        call = Call(self._engine(job_seconds=100.0))
        present(self.pick_up())
        for number in range(3):
            self.clock.advance(33)
            self.resume(f"r{number}")
            present(self.look(f"r{number}"))
        self.clock.advance(1)
        call.join(PATIENCE)
        self.assertIsInstance(call.error, InferenceTimeoutError)

    def test_without_a_resume_the_time_of_the_part_changes_nothing(self):
        call = Call(self._engine(job_seconds=100.0))
        ticket = present(self.pick_up())
        self.clock.advance(299)
        _waiter_looked(self.clock, gone=lambda: not call.thread.is_alive())
        self.assertTrue(call.thread.is_alive(), call.error)
        self.answer(ticket.token, _output("{}"))
        call.join(PATIENCE)
        self.assertIsNone(call.error)

    def test_the_time_of_the_part_also_binds_its_second_try(self):
        engine = self._engine(job_seconds=100.0, answer_seconds={"webllm": 30.0, "cloud": 30.0})
        inner = engine.invoke
        engine.invoke = lambda payload: _run_part(lambda: inner(payload))  # type: ignore[method-assign]
        call = Call(engine)
        present(self.pick_up())
        self.clock.advance(30)
        self.assertEqual(present(self.pick_up()).seq, 2)
        self.clock.advance(20)
        self.resume("second")
        self.clock.advance(25)
        self.assertEqual(present(self.look("second")).granted_seconds, 25.0)
        self.clock.advance(25)
        call.join(PATIENCE)
        self.assertIsInstance(call.error, InferenceTimeoutError)
        self.assertEqual(cast(InferenceTimeoutError, call.error).timeout_seconds, 25.0)


class ResumeRouteTests(RelayRouteTestCase):
    def tearDown(self):
        # The workers end before their database goes; some jobs here are still open.
        self.runner.close(timeout=PATIENCE)
        super().tearDown()

    def _resume(self, body: Any, session: str | None = None, world: str | None = None):
        status, _, raw, _ = self._request(
            "POST",
            f"/api/assistant/relay/resume?world={world or self.world}",
            body,
            cookies={"__Host-quiltor_session": session or self.alice},
        )
        result: dict[str, Any] = json.loads(raw) if raw else {}
        return status, result

    def _next_as(self, job: str, runner: str):
        status, _, raw, _ = self._request(
            "GET",
            f"/api/assistant/relay/next?world={self.world}&job={job}&runner={runner}",
            cookies={"__Host-quiltor_session": self.alice},
        )
        result: dict[str, Any] = json.loads(raw) if raw else {}
        return status, result

    def _cancel(self, job: str, session: str) -> int:
        return self._request(
            "POST",
            "/api/assistant/job/cancel",
            {"worldId": self.world, "id": job},
            cookies={"__Host-quiltor_session": session},
        )[0]

    def test_a_reloaded_page_finishes_the_job(self):
        job = self._job()
        status, body = self._next_as(job, "page-1")
        self.assertEqual(status, 200, body)
        old = body["request"]["ticket"]
        status, body = self._resume({"job": job, "runner": "page-2"})
        self.assertEqual((status, body), (200, {"ok": True, "engine": BROWSER}))
        self.assertEqual(self._next_as(job, "page-1")[0], 410)
        status, body = self._next_as(job, "page-2")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["request"]["limits"]["answerBySeconds"], 300.0)
        output = {"content": json.dumps({"message": "Ja."}), "finishReason": "stop"}
        self.assertEqual(self._answer({"ticket": old, "output": output})[0], 410)
        answer = {"ticket": body["request"]["ticket"], "output": output}
        self.assertEqual(self._answer(answer)[0], 200)
        self.assertEqual(self._job_state(job)["status"], "completed")
        self.assertEqual(self._resume({"job": job, "runner": "page-3"})[0], 410)
        # Also once the store no longer remembers it: the job itself says it is over.
        self.tickets._finished.clear()
        self.assertEqual(self._resume({"job": job, "runner": "page-3"})[0], 410)

    def test_a_resume_between_pick_up_and_answer_never_gives_the_old_page_the_new_token(self):
        """F-421-9: the resume comes after next_for returned and before the route answers."""
        job = self._job()
        pick_up = self.tickets.next_for

        def resumed_at_once(**caller: Any):
            ticket = pick_up(**caller)
            self.tickets.resume(
                job,
                sub=caller["sub"],
                session_id=caller["session_id"],
                world_id=caller["world_id"],
                runner="page-2",
            )
            return ticket

        self.tickets.next_for = resumed_at_once  # type: ignore[method-assign]
        status, old = self._next_as(job, "page-1")
        self.tickets.next_for = pick_up  # type: ignore[method-assign]
        self.assertEqual(status, 200, old)
        status, new = self._next_as(job, "page-2")
        self.assertEqual(status, 200, new)
        self.assertNotEqual(old["request"]["ticket"], new["request"]["ticket"])
        output = {"content": json.dumps({"message": "Ja."}), "finishReason": "stop"}
        for _ in range(6):  # refused, and never counted as a failure
            status, _ = self._answer({"ticket": old["request"]["ticket"], "output": output})
            self.assertEqual(status, 410)
        status, _ = self._answer({"ticket": new["request"]["ticket"], "output": output})
        self.assertEqual(status, 200)
        self.assertEqual(self._job_state(job, timeout=PATIENCE)["status"], "completed")

    def test_the_route_names_the_time_really_granted(self):
        """F-421-10: shortened by the time of the part, not the engine's full 300 s."""
        job = self._job()
        self.assertEqual(self._next_as(job, "page-1")[0], 200)
        (ticket,) = self.tickets._tickets.values()
        ticket.until = time.monotonic() + 50
        self.assertEqual(self._resume({"job": job, "runner": "page-2"})[0], 200)
        status, body = self._next_as(job, "page-2")
        self.assertEqual(status, 200, body)
        granted = body["request"]["limits"]["answerBySeconds"]
        self.assertGreater(granted, 0)
        self.assertLessEqual(granted, 50)

    def test_the_engine_is_the_jobs_own(self):
        engine = {"kind": "cloud", "provider": "openai", "grammar": False}
        job = self._job(engine=engine)
        status, body = self._resume({"job": job, "runner": "page-2"})
        self.assertEqual((status, body["engine"]), (200, engine))

    def test_a_wrong_runner_or_body_is_400(self):
        job = self._job()
        for runner in ("", "a" * 65, "a b", "ä", "a\n", 7, None):
            with self.subTest(runner=runner):
                status, body = self._resume({"job": job, "runner": runner})
                self.assertEqual((status, body["error"]["code"]), (400, "relay.runner_invalid"))
        for body in ([], {"runner": "page-2"}, {"job": 7, "runner": "page-2"}):
            with self.subTest(body=body):
                status, refused = self._resume(body)
                self.assertEqual(
                    (status, refused["error"]["code"]), (400, "assistant.job_id_invalid")
                )
        self.assertEqual(self._next_as(job, "a%20b")[0], 400)
        self.assertEqual(self._next_as(job, "a" * 64)[0], 200)

    def test_another_account_and_a_server_job_look_like_no_job(self):
        job = self._job()
        bob = self._login("bob", roles=())
        bob_world = self._create_world(bob)
        status, body = self._resume({"job": job, "runner": "b"}, session=bob, world=bob_world)
        self.assertEqual((status, body["error"]["code"]), (404, "assistant.job_not_found"))
        status, _ = self._resume({"job": job, "runner": "b"}, session=bob)
        self.assertIn(status, {403, 404})
        paid = self._login("paid")
        world = self._create_world(paid)
        status, _, raw, _ = self._request(
            "POST",
            "/api/assistant/jobs",
            {"worldId": world, "question": "Wer?"},
            headers={"Idempotency-Key": "server-key"},
            cookies={"__Host-quiltor_session": paid},
        )
        self.assertEqual(status, 202, raw)
        server_job = json.loads(raw)["job"]["id"]
        status, body = self._resume({"job": server_job, "runner": "b"}, session=paid, world=world)
        self.assertEqual((status, body["error"]["code"]), (404, "assistant.job_not_found"))

    def test_another_session_of_the_account_may_cancel_but_not_resume(self):
        job = self._job()
        self.assertEqual(self._next_as(job, "page-1")[0], 200)
        other = self._login("alice", roles=())
        for _ in range(6):
            status, body = self._resume({"job": job, "runner": "b"}, session=other)
            self.assertEqual((status, body["error"]["code"]), (404, "relay.ticket_not_found"))
        self.assertEqual(self._cancel(job, other), 200)
        self.assertEqual(self._job_state(job, timeout=PATIENCE)["status"], "cancelled")
        # The account is free again.
        self._job(session=other)

    def test_with_the_switch_off_the_route_is_403(self):
        job = self._job()
        self.application.assistant_client_ai = False
        status, body = self._resume({"job": job, "runner": "page-2"})
        self.assertEqual((status, body["error"]["code"]), (403, "assistant.client_ai_disabled"))

    def test_the_runner_is_not_logged(self):
        job = self._job()
        resume, following = "/api/assistant/relay/resume", "/api/assistant/relay/next"
        with (
            self.assertLogs("quiltor", level="DEBUG") as captured,
            logged_requests(resume, following, resume),
        ):
            self._resume({"job": job, "runner": "LEAK-resume"})
            self._next_as(job, "LEAK-resume")
            self._resume({"job": job, "runner": "LEAK resume"})
        self.assertNotIn("LEAK", "\n".join(captured.output))


if __name__ == "__main__":
    import unittest

    unittest.main()
