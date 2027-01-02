"""Persistent, idempotent execution queue for expensive assistant requests.

`AssistantRuntime.complete()` stays synchronous and owns one logical model task:
retrieval, planning, constrained generation, repair, and proposal building. This
module adds the durable execution boundary around that task.

The queue provides four guarantees that the HTTP/UI layer cannot provide on its
own:

* a client-generated idempotency key makes retries of the same logical request
  safe;
* only one job on the server engine is allowed to run at a time for this Quiltor
  data directory; jobs on a client engine (T-61) run beside it, one per account;
* queued/running work survives a browser reload and is recovered after a server
  restart;
* terminal results are persisted long enough for a reconnecting client to read
  them without resending the prompt.

The queue database is process infrastructure and therefore lives beside, not
inside, the per-world SQLite files. Manuscript/figure state and interaction
history remain world-owned data.
"""

from __future__ import annotations

import json
import sqlite3
import uuid
from collections.abc import Callable, Iterable
from contextlib import AbstractContextManager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from quiltor.application.errors import RequestInvalid
from quiltor.domain.canonical_json import canonical_digest
from quiltor.infrastructure.inference.relay.tickets import JOB_TOTAL_SECONDS
from quiltor.infrastructure.persistence.sqlite.connection import connection
from quiltor.infrastructure.persistence.start_retry import retry_colliding_start
from quiltor.modules.assistant.engines import (
    CLIENT_FAILURE_CODES,
    EXTRACTION_FAILURE_CODES,
    SERVER,
)
from quiltor.modules.assistant.ports import ClientJobRunning, IdempotencyConflict, TooManyOpenJobs

JOB_RETENTION_DAYS = 7

#: A client job running longer than this has no process any more: its engine ends it at
#: JOB_TOTAL_SECONDS in whichever process runs it (T-437). Server jobs end themselves the same
#: way, at JOB_TOTAL_SECONDS for a job that runs in parts and SERVER_JOB_SECONDS for every
#: other job (D-T-399-3f), checked before each inference call.
ABANDONED_CLIENT_JOB_SECONDS = JOB_TOTAL_SECONDS + 600.0

SCHEMA = """
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS assistant_jobs (
  id TEXT PRIMARY KEY,
  owner_sub TEXT NOT NULL,
  world_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  request_json TEXT NOT NULL,
  progress_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('queued','running','completed','failed','cancelled')),
  result_json TEXT,
  error TEXT NOT NULL DEFAULT '',
  error_type TEXT NOT NULL DEFAULT '',
  http_status INTEGER NOT NULL DEFAULT 0,
  interaction_id TEXT NOT NULL DEFAULT '',
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  engine_kind TEXT NOT NULL DEFAULT 'server',
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  UNIQUE(owner_sub, world_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS assistant_jobs_queue
  ON assistant_jobs(status, created_at, id);
CREATE INDEX IF NOT EXISTS assistant_jobs_finished
  ON assistant_jobs(finished_at);

PRAGMA user_version = 1;
"""


#: What `request_json` becomes when a job ends without a result of its own: the snapshot goes,
#: the finished parts of an extraction stay as long as the job, for a run that goes on (T-346).
KEPT_PARTS = """CASE
      WHEN NOT json_valid(request_json) THEN '{}'
      WHEN json_type(request_json, '$.kept')='object'
        THEN json_object('kept', json_extract(request_json, '$.kept'))
      ELSE '{}' END"""


#: The job this one went on from loses its parts once they are this one's: a job that ended with
#: parts to go on from holds them all. A cancelled or whole run leaves them where they were.
#: The parts of the later job are read once, whatever else the account has (F-N20s8-1).
MOVE_PARTS = """
UPDATE assistant_jobs SET request_json='{}'
WHERE status IN ('completed','failed') AND (id, owner_sub, world_id) IN (
  SELECT CASE WHEN json_valid(later.request_json)
      AND json_extract(later.request_json, '$.kept.next')>1
    THEN json_extract(later.request_json, '$.kept.from') END,
    later.owner_sub, later.world_id
  FROM assistant_jobs AS later
  WHERE later.finished_at=:now AND later.status IN ('completed','failed'))
"""

#: What the ended jobs of one account may take in the queue file, results and parts together.
MAX_ENDED_BYTES = 64 * 1024 * 1024

#: Beyond it the oldest go, as they would after JOB_RETENTION_DAYS. Those that ended just now
#: stay: whoever asked has not read them yet.
DROP_OLDEST = """
DELETE FROM assistant_jobs WHERE id IN (
  SELECT id FROM (
    SELECT id, finished_at, SUM(
        length(CAST(request_json AS BLOB)) + COALESCE(length(CAST(result_json AS BLOB)), 0)
      ) OVER (PARTITION BY owner_sub ORDER BY finished_at DESC, id) AS held
    FROM assistant_jobs
    WHERE status IN ('completed','failed','cancelled') AND finished_at IS NOT NULL
      AND owner_sub IN (SELECT owner_sub FROM assistant_jobs WHERE finished_at=:now))
  WHERE held>:limit AND finished_at<:now)
"""


def _settle(conn: sqlite3.Connection, now: str) -> None:
    """What the jobs that ended at `now` mean for the older ones of their accounts."""
    conn.execute(MOVE_PARTS, {"now": now})
    conn.execute(DROP_OLDEST, {"now": now, "limit": MAX_ENDED_BYTES})


def _kept(row: sqlite3.Row) -> dict[str, Any] | None:
    """The parts an ended job left behind."""
    if row["status"] not in ("completed", "failed"):
        return None
    try:
        kept = json.loads(row["request_json"]).get("kept")
    except (ValueError, AttributeError):
        return None
    return kept if isinstance(kept, dict) else None


def _resume_part(row: sqlite3.Row) -> int | None:
    """The part a later run goes on from; None where it would begin with the first anyway."""
    part = (_kept(row) or {}).get("next")
    return part if isinstance(part, int) and part > 1 else None


def _now() -> str:
    return datetime.now(UTC).isoformat()


def _abandoned_before() -> str:
    moment = datetime.now(UTC) - timedelta(seconds=ABANDONED_CLIENT_JOB_SECONDS)
    return moment.isoformat()


def _still_claimed(row: sqlite3.Row, claimed_at: str | None) -> bool:
    """Whether a result may still be written for the claim made at `claimed_at`."""
    return claimed_at is None or (row["status"] == "running" and row["started_at"] == claimed_at)


class AssistantJobStore:
    """SQLite persistence and atomic state transitions for assistant jobs."""

    def __init__(self, path: Path):
        self.path = path
        #: The presence file of this process, written with every job it claims; empty when it
        #: has none (no locks, or the start lock timed out). Set by the job runner (T-453).
        self.runner = ""
        self.path.parent.mkdir(parents=True, exist_ok=True)
        retry_colliding_start(self._create)
        self.prune()

    def _create(self) -> None:
        with self._connection() as conn:
            conn.executescript(SCHEMA)
            # Queues written before T-61 have no engine column; every job in them ran on
            # the server engine, which is the column's default.
            columns = {row["name"] for row in conn.execute("PRAGMA table_info(assistant_jobs)")}
            if "engine_kind" not in columns:
                conn.execute(
                    "ALTER TABLE assistant_jobs ADD COLUMN engine_kind TEXT NOT NULL "
                    "DEFAULT 'server'"
                )
            # Which process runs a job, and how often a neighbour has released one (T-453).
            # With defaults: an older version beside inserts with a fixed list of columns.
            for column, definition in (
                ("runner", "TEXT NOT NULL DEFAULT ''"),
                ("runner_started_at", "TEXT NOT NULL DEFAULT ''"),
                ("replays", "INTEGER NOT NULL DEFAULT 0"),
                # When a usage limit refused the job, the moment it resets (T-584).
                ("reset_at", "TEXT NOT NULL DEFAULT ''"),
            ):
                if column not in columns:
                    conn.execute(f"ALTER TABLE assistant_jobs ADD COLUMN {column} {definition}")

    def _connection(self) -> AbstractContextManager[sqlite3.Connection]:
        return connection(self.path)

    @staticmethod
    def _public(row: sqlite3.Row | None) -> dict[str, Any] | None:
        if row is None:
            return None
        result = None
        if row["result_json"]:
            try:
                result = json.loads(row["result_json"])
            except ValueError:
                result = None
        resume_part = _resume_part(row)
        return {
            "id": row["id"],
            "status": row["status"],
            "progressId": row["progress_id"] or None,
            "result": result,
            "error": row["error"],
            "errorType": row["error_type"],
            # A client engine's failure as a code the client words, with the browser's own
            # detail beside it (D-T-61-30); absent for every other job. A server job never has
            # one: its own InferenceContextTooLargeError shares the code `context_too_large`.
            **(
                {
                    "engineError": {
                        "code": row["error_type"],
                        **({"detail": row["error"]} if row["error"] else {}),
                    }
                }
                if row["status"] == "failed"
                and (
                    (row["engine_kind"] != SERVER and row["error_type"] in CLIENT_FAILURE_CODES)
                    or row["error_type"] in EXTRACTION_FAILURE_CODES
                )
                else {}
            ),
            "httpStatus": row["http_status"] or None,
            # Only on a job a usage limit refused or stopped (T-584): when it resets, UTC.
            **({"resetAt": row["reset_at"]} if row["reset_at"] else {}),
            # Only on an extraction that kept finished parts and left some unread (T-346).
            **({"resumePart": resume_part} if resume_part is not None else {}),
            "interactionId": row["interaction_id"] or None,
            "cancelRequested": bool(row["cancel_requested"]),
            "engine": row["engine_kind"],
            "createdAt": row["created_at"],
            "startedAt": row["started_at"],
            "finishedAt": row["finished_at"],
        }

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
        engine_kind: str = SERVER,
        admit: Callable[[], Exception | None] | None = None,
    ) -> tuple[dict[str, Any], bool]:
        """Create or reuse one job atomically.

        The key represents one *user action*, not the prompt text. A fresh key
        therefore always creates a fresh job, even when the question happens to
        equal another in-flight question. Retries reuse the original key and get
        the original job back.

        With `max_open`, an owner who already has that many queued or running jobs
        gets TooManyOpenJobs instead of a new one. The count comes after the key
        lookup, so a retry never meets the limit, and sits in the same transaction
        as the insert, so two requests at once cannot both slip under it.

        A job on a client engine is refused with ClientJobRunning while the owner has
        another open one, in the same transaction: one browser computes one job at a
        time, with or without the limit above.

        `admit` runs after the key lookup, so a retry gets its job and never this refusal;
        an exception it returns is raised and nothing is stored: usage limits (T-584), a nearly
        full disk (T-553).
        """

        key = idempotency_key.strip()
        if not key or len(key) > 200:
            raise RequestInvalid("Idempotency-Key must contain between 1 and 200 characters.")

        digest = canonical_digest(intent)
        request_json = json.dumps(execution, ensure_ascii=False, separators=(",", ":"))

        with self._connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            existing = conn.execute(
                """
                SELECT * FROM assistant_jobs
                WHERE owner_sub=? AND world_id=? AND idempotency_key=?
                """,
                (owner_sub, world_id, key),
            ).fetchone()
            if existing is not None:
                if existing["request_hash"] != digest:
                    raise IdempotencyConflict(
                        "This idempotency key has already been used for another request."
                    )
                conn.commit()
                public = self._public(existing)
                assert public is not None  # noqa: S101 - type narrowing, not a runtime check
                return public, False

            if admit is not None:
                refused = admit()
                if refused is not None:
                    conn.rollback()
                    raise refused

            if engine_kind != SERVER:
                running = conn.execute(
                    """
                    SELECT id FROM assistant_jobs
                    WHERE owner_sub=? AND engine_kind!='server'
                      AND (status='queued' OR (status='running' AND started_at>=?))
                    ORDER BY created_at, id LIMIT 1
                    """,
                    (owner_sub, _abandoned_before()),
                ).fetchone()
                if running is not None:
                    conn.rollback()
                    raise ClientJobRunning(running["id"])

            if max_open is not None:
                (open_jobs,) = conn.execute(
                    """
                    SELECT COUNT(*) FROM assistant_jobs
                    WHERE owner_sub=? AND (status='queued' OR (status='running'
                      AND (engine_kind='server' OR started_at>=?)))
                    """,
                    (owner_sub, _abandoned_before()),
                ).fetchone()
                if open_jobs >= max_open:
                    conn.rollback()
                    raise TooManyOpenJobs(max_open)

            job_id = uuid.uuid4().hex
            conn.execute(
                """
                INSERT INTO assistant_jobs(
                  id, owner_sub, world_id, idempotency_key, request_hash,
                  request_json, progress_id, status, engine_kind, created_at
                ) VALUES(?,?,?,?,?,?,?,'queued',?,?)
                """,
                (
                    job_id,
                    owner_sub,
                    world_id,
                    key,
                    digest,
                    request_json,
                    progress_id or "",
                    engine_kind,
                    _now(),
                ),
            )
            row = conn.execute("SELECT * FROM assistant_jobs WHERE id=?", (job_id,)).fetchone()
            conn.commit()
            public = self._public(row)
            assert public is not None  # noqa: S101 - type narrowing, not a runtime check
            return public, True

    def get(self, job_id: str, owner_sub: str, world_id: str) -> dict[str, Any] | None:
        with self._connection() as conn:
            row = conn.execute(
                "SELECT * FROM assistant_jobs WHERE id=? AND owner_sub=? AND world_id=?",
                (job_id, owner_sub, world_id),
            ).fetchone()
        return self._public(row)

    def request_for(self, job_id: str) -> dict[str, Any]:
        with self._connection() as conn:
            row = conn.execute(
                "SELECT request_json FROM assistant_jobs WHERE id=?",
                (job_id,),
            ).fetchone()
        if row is None:
            raise KeyError(job_id)
        value = json.loads(row["request_json"])
        if not isinstance(value, dict):
            raise ValueError(f"Assistant job {job_id} has an invalid request payload.")
        return value

    def kept_parts(self, job_id: str, owner_sub: str, world_id: str) -> dict[str, Any] | None:
        """The finished parts an ended job of this account and world left behind (T-346)."""
        with self._connection() as conn:
            row = conn.execute(
                "SELECT status, request_json FROM assistant_jobs "
                "WHERE id=? AND owner_sub=? AND world_id=?",
                (job_id, owner_sub, world_id),
            ).fetchone()
        return _kept(row) if row is not None else None

    def keep_parts(
        self, job_id: str, kept: dict[str, Any], *, claimed_at: str | None = None
    ) -> None:
        """Write the finished parts of a running job beside its request; `claimed_at` as in
        finish_success. Not of a cancelled one: its world may be gone for good."""
        with self._connection() as conn:
            conn.execute(
                """
                UPDATE assistant_jobs
                SET request_json=json_set(request_json, '$.kept', json(:kept))
                WHERE id=:id AND status='running' AND cancel_requested=0
                  AND (:claimed_at IS NULL OR started_at=:claimed_at)
                """,
                {
                    "id": job_id,
                    "kept": json.dumps(kept, ensure_ascii=False, separators=(",", ":")),
                    "claimed_at": claimed_at,
                },
            )

    def claim_next_server(self) -> dict[str, Any] | None:
        """Atomically claim one queued server-engine job when none is running.

        The server engine is one model on the operator's hardware or bill: one job at a
        time. Jobs on a client engine neither count here nor are claimed here.
        """

        return self._claim(
            blocked_by="SELECT id FROM assistant_jobs WHERE status='running' "
            "AND engine_kind='server' LIMIT 1",
            candidates="SELECT * FROM assistant_jobs WHERE status='queued' "
            "AND engine_kind='server' ORDER BY created_at, id LIMIT 1",
        )

    def claim_next_client(self) -> dict[str, Any] | None:
        """Atomically claim the oldest queued client-engine job whose owner has none running.

        Each account computes on its own engine, so two accounts run side by side; one
        account runs one job at a time.
        """

        return self._claim(
            blocked_by=None,
            candidates="""
                SELECT * FROM assistant_jobs AS candidate
                WHERE candidate.status='queued' AND candidate.engine_kind!='server'
                  AND NOT EXISTS (
                    SELECT 1 FROM assistant_jobs AS other
                    WHERE other.owner_sub=candidate.owner_sub
                      AND other.engine_kind!='server' AND other.status='running'
                      AND other.started_at>=?
                  )
                ORDER BY candidate.created_at, candidate.id LIMIT 1
            """,
            parameters=(_abandoned_before(),),
        )

    def _claim(
        self, *, blocked_by: str | None, candidates: str, parameters: tuple[str, ...] = ()
    ) -> dict[str, Any] | None:
        with self._connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            if blocked_by is not None and conn.execute(blocked_by).fetchone() is not None:
                conn.rollback()
                return None

            row = conn.execute(candidates, parameters).fetchone()
            if row is None:
                conn.rollback()
                return None

            started = _now()
            conn.execute(
                "UPDATE assistant_jobs SET status='running', started_at=?, runner=?, "
                "runner_started_at=? WHERE id=?",
                (started, self.runner, started, row["id"]),
            )
            claimed = conn.execute(
                "SELECT * FROM assistant_jobs WHERE id=?",
                (row["id"],),
            ).fetchone()
            conn.commit()
            public = self._public(claimed)
            assert public is not None and claimed is not None  # noqa: S101 - type narrowing, not a runtime check
            public["_ownerSub"] = claimed["owner_sub"]
            public["_worldId"] = claimed["world_id"]
            return public

    def cancel_requested(self, job_id: str) -> bool:
        with self._connection() as conn:
            row = conn.execute(
                "SELECT cancel_requested FROM assistant_jobs WHERE id=?",
                (job_id,),
            ).fetchone()
        return bool(row and row["cancel_requested"])

    def cancel(self, job_id: str, owner_sub: str, world_id: str) -> dict[str, Any] | None:
        with self._connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(
                "SELECT * FROM assistant_jobs WHERE id=? AND owner_sub=? AND world_id=?",
                (job_id, owner_sub, world_id),
            ).fetchone()
            if row is None:
                conn.rollback()
                return None

            if row["status"] == "queued":
                conn.execute(
                    """
                    UPDATE assistant_jobs
                    SET status='cancelled', cancel_requested=1, finished_at=?, request_json='{}'
                    WHERE id=?
                    """,
                    (_now(), job_id),
                )
            elif row["status"] == "running":
                # AssistantRuntime has no cooperative cancellation hook yet. The
                # current inference must therefore finish before another job can
                # start; its result is discarded at the terminal transition.
                conn.execute(
                    "UPDATE assistant_jobs SET cancel_requested=1 WHERE id=?",
                    (job_id,),
                )

            updated = conn.execute(
                "SELECT * FROM assistant_jobs WHERE id=?",
                (job_id,),
            ).fetchone()
            conn.commit()
            return self._public(updated)

    def finish_success(
        self,
        job_id: str,
        result: dict[str, Any],
        interaction_id: str,
        *,
        claimed_at: str | None = None,
        keep_parts: bool = False,
    ) -> dict[str, Any] | None:
        """Commit success unless cancellation won the race at the boundary. `keep_parts`: the
        extraction left parts unread, so the finished ones stay for a run that goes on.

        With `claimed_at`, only while the job is still the one claimed then: a job another
        process has released meanwhile keeps what happened to it since (T-453).
        """

        return self._finish(
            job_id,
            claimed_at,
            f"""
            UPDATE assistant_jobs
            SET status='completed', result_json=:result, error='', error_type='',
                http_status=0, interaction_id=:interaction_id, finished_at=:now,
                request_json={KEPT_PARTS if keep_parts else "'{}'"}
            WHERE id=:id
            """,  # noqa: S608 - a constant of this module, no input
            {
                "result": json.dumps(result, ensure_ascii=False, separators=(",", ":")),
                "interaction_id": interaction_id,
            },
        )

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
    ) -> dict[str, Any] | None:
        """Commit failure unless cancellation won the race at the boundary; `claimed_at` as in
        finish_success. `reset_at`: when the usage limit that refused the job resets."""

        return self._finish(
            job_id,
            claimed_at,
            f"""
            UPDATE assistant_jobs
            SET status='failed', result_json=NULL, error=:error, error_type=:error_type,
                http_status=:http_status, interaction_id=:interaction_id, finished_at=:now,
                request_json={KEPT_PARTS}, reset_at=:reset_at
            WHERE id=:id
            """,  # noqa: S608 - a constant of this module, no input
            {
                "error": error,
                "error_type": error_type,
                "http_status": http_status,
                "interaction_id": interaction_id,
                "reset_at": reset_at,
            },
        )

    def _finish(
        self, job_id: str, claimed_at: str | None, update: str, values: dict[str, Any]
    ) -> dict[str, Any] | None:
        """End a job with `update`, or as cancelled where cancellation came first.

        `update` finds the job as `:id` and the time as `:now`, next to its own `values`.
        """

        with self._connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(
                "SELECT cancel_requested, status, started_at FROM assistant_jobs WHERE id=?",
                (job_id,),
            ).fetchone()
            if row is None or not _still_claimed(row, claimed_at):
                conn.rollback()
                return None
            if row["cancel_requested"]:
                conn.execute(
                    """
                    UPDATE assistant_jobs
                    SET status='cancelled', result_json=NULL, error='', error_type='',
                        http_status=0, finished_at=?, request_json='{}'
                    WHERE id=?
                    """,
                    (_now(), job_id),
                )
            else:
                now = _now()
                conn.execute(update, {**values, "id": job_id, "now": now})
                _settle(conn, now)
            updated = conn.execute(
                "SELECT * FROM assistant_jobs WHERE id=?",
                (job_id,),
            ).fetchone()
            conn.commit()
            return self._public(updated)

    def release_unstarted_client_jobs(self, job_ids: Iterable[str]) -> None:
        """Fail those of the caller's client jobs that nobody has started (T-437).

        A job claimed meanwhile, here or by another process, is running and stays untouched.
        """

        with self._connection() as conn:
            conn.executemany(
                f"""
                UPDATE assistant_jobs
                SET status='failed', finished_at=?, request_json={KEPT_PARTS},
                    error='The browser computing this job is no longer connected.',
                    error_type='client_unavailable', http_status=503
                WHERE id=? AND engine_kind!='server' AND status='queued'
                """,  # noqa: S608 - a constant of this module, no input
                [(_now(), job_id) for job_id in job_ids],
            )

    def release_runner(self, runner: str) -> int:
        """Release the jobs a process that has ended left running (T-453). How many.

        Only rows that process claimed itself: an older version beside sets `started_at` but no
        `runner`, so a row whose `runner_started_at` is not its `started_at` is not that
        process's. A server job runs once more and fails the time after: a job that ends its
        process would otherwise take every neighbour down in turn. A client job's browser is
        gone with the process.
        """

        if not runner:
            return 0
        now = _now()
        with self._connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            released = conn.execute(
                """
                UPDATE assistant_jobs
                SET status='cancelled', finished_at=?, request_json='{}'
                WHERE status='running' AND runner=? AND runner_started_at=started_at AND cancel_requested=1
                """,
                (now, runner),
            ).rowcount
            released += conn.execute(
                f"""
                UPDATE assistant_jobs
                SET status='failed', finished_at=?, request_json={KEPT_PARTS},
                    error='The browser computing this job is no longer connected.',
                    error_type='client_unavailable', http_status=503
                WHERE status='running' AND runner=? AND runner_started_at=started_at AND engine_kind!='server'
                """,  # noqa: S608 - a constant of this module, no input
                (now, runner),
            ).rowcount
            released += conn.execute(
                f"""
                UPDATE assistant_jobs
                SET status='failed', finished_at=?, request_json={KEPT_PARTS},
                    error='The process computing this job ended twice.',
                    error_type='runtime_unavailable', http_status=503
                WHERE status='running' AND runner=? AND runner_started_at=started_at AND engine_kind='server' AND replays>=1
                """,  # noqa: S608 - a constant of this module, no input
                (now, runner),
            ).rowcount
            _settle(conn, now)
            released += conn.execute(
                """
                UPDATE assistant_jobs
                SET status='queued', started_at=NULL, runner='', runner_started_at='',
                    replays=replays+1
                WHERE status='running' AND runner=? AND runner_started_at=started_at AND engine_kind='server'
                """,
                (runner,),
            ).rowcount
            conn.commit()
        return released

    def recover_interrupted(self) -> None:
        """Recover rows left `running` by a previous process.

        Model inference has no side effects. Replaying an interrupted inference on the
        server engine is therefore safe; an interaction is only written after complete()
        returns. A job on a client engine cannot be replayed: the browser that held the
        model or the key, and the session bound to it, are gone with the old process. It
        fails as `client_unavailable`, queued or running.
        """

        now = _now()
        with self._connection() as conn:
            conn.execute(
                """
                UPDATE assistant_jobs
                SET status='cancelled', finished_at=?, request_json='{}'
                WHERE status='running' AND cancel_requested=1
                """,
                (now,),
            )
            conn.execute(
                f"""
                UPDATE assistant_jobs
                SET status='failed', finished_at=?, request_json={KEPT_PARTS},
                    error='The browser computing this job is no longer connected.',
                    error_type='client_unavailable', http_status=503
                WHERE engine_kind!='server' AND status IN ('queued','running')
                """,  # noqa: S608 - a constant of this module, no input
                (now,),
            )
            _settle(conn, now)
            conn.execute(
                """
                UPDATE assistant_jobs
                SET status='queued', started_at=NULL
                WHERE status='running' AND cancel_requested=0
                """
            )

    def forget_world(self, owner_sub: str, world_id: str) -> list[str]:
        """Remove what the queue holds of a world that is gone for good; the ids still running.

        A running job keeps its row, without its request: whoever computes it reads there that
        it is cancelled, and ends it without a result (T-705).
        """

        with self._connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            conn.execute(
                "DELETE FROM assistant_jobs WHERE owner_sub=? AND world_id=? AND status!='running'",
                (owner_sub, world_id),
            )
            conn.execute(
                "UPDATE assistant_jobs SET cancel_requested=1, request_json='{}' "
                "WHERE owner_sub=? AND world_id=?",
                (owner_sub, world_id),
            )
            running = conn.execute(
                "SELECT id FROM assistant_jobs WHERE owner_sub=? AND world_id=?",
                (owner_sub, world_id),
            ).fetchall()
            conn.commit()
        return [row["id"] for row in running]

    def prune(self) -> None:
        cutoff = (datetime.now(UTC) - timedelta(days=JOB_RETENTION_DAYS)).isoformat()
        with self._connection() as conn:
            conn.execute(
                """
                DELETE FROM assistant_jobs
                WHERE status IN ('completed','failed','cancelled')
                  AND finished_at IS NOT NULL
                  AND finished_at < ?
                """,
                (cutoff,),
            )


__all__ = ["AssistantJobStore"]
