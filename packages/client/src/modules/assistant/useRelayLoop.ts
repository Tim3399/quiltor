import { useCallback, useEffect, useMemo, useRef } from "react";
import type {
  AssistantRelayGateway,
  RelayAnswerV1,
  RelayEngineV1,
  RelayRequestV1,
  RelayResumed,
} from "../../platform";
import { randomId } from "../../shared/id";
import { sleep } from "../../shared/sleep";
import type { ClientEngineExecutor, ClientEngineResult } from "./engines/types";

const RETRY_MS = 1000;
// The shortest a poll may take before the next one starts. relay/next is a long poll, but
// the server answers 204 at once while a job is finished or cancelled and not yet released,
// and a proxy may cut a poll short; without a floor the loop would fire as fast as the
// server answers (F-61-24). A ticket never waits for it.
const IDLE_FLOOR_MS = 1000;

// How long an engine's error waits before it is sent. Firefox cuts a page's requests off when the
// page starts to leave and fires `pagehide` only once the next document answers: reported at once,
// the cut-off request would be the engine's failure and end the job (F-421-12). Two seconds are a
// slow answer for that small document; a real error is shown this much later, so no longer.
const ERROR_HOLD_MS = 2000;
// Once the page has begun to leave, that document may take longer than any fixed hold (F-421-15):
// the error then waits for `pagehide` as long as the ticket's own time allows.
// Holding back never costs the answer its deadline: this much of it stays for sending.
const ANSWER_MARGIN_MS = 10_000;

/** Why the loop stopped. After `ended` the job's own status says how it finished. */
export type RelayLoopEnd = "ended" | "unauthorized" | "aborted";

export type RelayLoopOptions = {
  jobId: string;
  /** This start of the loop, named on every request it makes (T-421). */
  runner: string;
  executor: ClientEngineExecutor;
  relay: AssistantRelayGateway;
  signal: AbortSignal;
  /** When this page last began to leave, on the clock of performance.now(), or null. */
  leftAt?: () => number | null;
  /** The ticket being worked on, or null between tickets; the cancel path answers it. */
  onTicket?: (ticket: RelayRequestV1 | null) => void;
  retryMs?: number;
  idleFloorMs?: number;
  errorHoldMs?: number;
};

/**
 * How long to hold `result` back. Only what a leaving page cuts off: a provider's request, or the
 * reading of its answer. A provider's own refusal was read whole, and WebLLM calls nobody (it waits
 * for its retry itself, T-433): both go out at once.
 */
function holdFor(
  request: RelayRequestV1,
  result: ClientEngineResult,
  elapsedMs: number,
  errorHoldMs: number,
  leaving: boolean,
): number {
  if (!("error" in result) || (result.error.status ?? 0) >= 400) return 0;
  if (request.engine.kind === "webllm") return 0;
  const left = request.limits.answerBySeconds * 1000 - elapsedMs - ANSWER_MARGIN_MS;
  return leaving ? left : Math.min(errorHoldMs, left);
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** The answer to one ticket, refused here when it would be larger than the server takes. */
export function relayAnswerFor(request: RelayRequestV1, result: ClientEngineResult): RelayAnswerV1 {
  const base = { ticket: request.ticket, seq: request.seq };
  // The whole body counts against the server's limit, not only the text: a body above it is
  // refused unread (413), and the job would wait for an answer that never comes. That holds for
  // a provider's error as much as for its output (T-241).
  const fits = (answer: RelayAnswerV1) =>
    utf8Bytes(JSON.stringify(answer)) <= request.limits.maxOutputBytes;
  if ("error" in result) {
    const answer: RelayAnswerV1 = { ...base, error: result.error };
    if (fits(answer)) return answer;
    const { code, status } = result.error;
    return {
      ...base,
      error: { code, ...(status === undefined ? {} : { status }), detail: "error too large" },
    };
  }
  const answer: RelayAnswerV1 = { ...base, output: result };
  if (!fits(answer)) {
    return { ...base, error: { code: "provider_error", detail: "output too large" } };
  }
  return answer;
}

/**
 * Tells the server that the model is still writing the answer to this ticket (T-585). One report at
 * a time; a lost one is made up for by the next, and a refused one is the last: the ticket is over,
 * which the answer then finds out itself.
 */
function progressReporter(
  relay: AssistantRelayGateway,
  { ticket, seq }: RelayRequestV1,
  signal: AbortSignal,
): () => void {
  let quiet = false;
  return () => {
    if (quiet || signal.aborted) return;
    quiet = true;
    relay.relayAnswer({ ticket, seq, progress: true }, signal).then(
      ({ kind }) => {
        quiet = kind === "ended";
      },
      () => {
        quiet = false;
      },
    );
  };
}

/**
 * Work a client job's tickets until it is over: `relay/next`, the executor, `relay/answer`.
 * A 401 ends the loop as `unauthorized`; any other final status (404, 410, ...) as `ended`,
 * and the caller reads the job. Network failures are retried. An abort stops at once; the
 * open ticket is the canceller's to answer (`cancelRelayTicket`).
 */
export async function runRelayLoop(options: RelayLoopOptions): Promise<RelayLoopEnd> {
  const { jobId, runner, executor, relay, signal, onTicket } = options;
  const retryMs = options.retryMs ?? RETRY_MS;
  const idleFloorMs = options.idleFloorMs ?? IDLE_FLOOR_MS;
  while (!signal.aborted) {
    let next: Awaited<ReturnType<AssistantRelayGateway["relayNext"]>>;
    // A monotonic clock: a wall clock set back during the poll would stretch the pause (F-61-26).
    const polledAt = performance.now();
    try {
      next = await relay.relayNext(jobId, runner, signal);
    } catch {
      if (signal.aborted) break;
      await sleep(retryMs, signal);
      continue;
    }
    if (next.kind === "idle") {
      const early = Math.min(idleFloorMs - (performance.now() - polledAt), idleFloorMs);
      if (early > 0) await sleep(early, signal);
      continue;
    }
    if (next.kind === "ended") return next.status === 401 ? "unauthorized" : "ended";

    const request = next.request;
    onTicket?.(request);
    const takenAt = performance.now();
    let result: ClientEngineResult;
    try {
      result = await executor.execute(
        request.payload,
        signal,
        { ...request.limits, takenAt, provider: request.engine.provider },
        progressReporter(relay, request, signal),
      );
    } catch (error) {
      result = {
        error: {
          code: "provider_error",
          detail: error instanceof Error ? error.message : String(error),
        },
      };
    }
    const holdMs = holdFor(
      request,
      result,
      performance.now() - takenAt,
      options.errorHoldMs ?? ERROR_HOLD_MS,
      // Left before this ticket, she stayed after all: a real error is not hers to wait for.
      (options.leftAt?.() ?? 0) > takenAt,
    );
    if (holdMs > 0) await sleep(holdMs, signal);
    if (signal.aborted) break;

    let answered: Awaited<ReturnType<AssistantRelayGateway["relayAnswer"]>>;
    try {
      answered = await relay.relayAnswer(relayAnswerFor(request, result), signal);
    } catch {
      // Lost on the way: the ticket runs into its deadline and the job decides what follows.
      onTicket?.(null);
      if (signal.aborted) break;
      await sleep(retryMs, signal);
      continue;
    }
    onTicket?.(null);
    if (answered.kind === "ended") return answered.status === 401 ? "unauthorized" : "ended";
  }
  return "aborted";
}

/** Answer the open ticket with `cancelled`, so the server frees the job's slot at once (F-61-5). */
function cancelRelayTicket(
  relay: AssistantRelayGateway,
  ticket: RelayRequestV1 | null,
): Promise<void> {
  if (!ticket) return Promise.resolve();
  return relay
    .relayAnswer({ ticket: ticket.ticket, seq: ticket.seq, error: { code: "cancelled" } })
    .then(
      () => undefined,
      () => undefined,
    );
}

/**
 * Run `work` holding the job's browser lock: one tab of this browser works a job at a time, the
 * others wait without asking the server anything (T-421). The lock goes with the page, so a
 * reload or a closed tab hands the job on. It is let go at the abort itself rather than when
 * `work` returns: an engine still loading a model must not keep the next page waiting, and an
 * aborted loop sends nothing more. Which tab's answer counts is the server's to decide, never
 * the lock's. Null where the browser has no locks (an insecure context).
 */
function holdingJobLock(
  jobId: string,
  signal: AbortSignal,
  work: () => Promise<RelayLoopEnd>,
): Promise<RelayLoopEnd> | null {
  const locks = globalThis.navigator?.locks;
  if (!locks) return null;
  return locks
    .request(`quiltor-relay:${jobId}`, { signal }, () =>
      Promise.race([
        work(),
        new Promise<RelayLoopEnd>((resolve) => {
          if (signal.aborted) resolve("aborted");
          else signal.addEventListener("abort", () => resolve("aborted"), { once: true });
        }),
      ]),
    )
    .catch((error: unknown) => {
      if (signal.aborted) return "aborted";
      throw error;
    });
}

/**
 * One relay loop per client job. `start` runs it beside the job's own polling; `resume` takes up
 * a job an earlier page left running: it waits for the job's lock, asks the server, and only
 * then picks the executor for the engine the server names. `cancel` aborts the executor and
 * answers the open ticket with `cancelled`. The caller still sends the job's `cancel`: either
 * one alone frees the slot, so losing one of them is harmless.
 */
export function useRelayLoop(relay: AssistantRelayGateway) {
  const controller = useRef<AbortController | null>(null);
  const ticket = useRef<RelayRequestV1 | null>(null);
  const leftAt = useRef<number | null>(null);

  const stop = useCallback(() => {
    controller.current?.abort();
    controller.current = null;
    ticket.current = null;
  }, []);

  // Every start is a runner of its own, also a second one by this very hook: only a repeated
  // request of the same start may mean "nothing changed" to the server.
  const begin = useCallback(() => {
    stop();
    const own = new AbortController();
    controller.current = own;
    const runner = randomId();
    const run = (jobId: string, executor: ClientEngineExecutor) =>
      runRelayLoop({
        jobId,
        runner,
        executor,
        relay,
        signal: own.signal,
        leftAt: () => leftAt.current,
        onTicket: (current) => {
          if (controller.current === own) ticket.current = current;
        },
      });
    return { runner, run, signal: own.signal };
  }, [relay, stop]);

  const start = useCallback(
    (jobId: string, executor: ClientEngineExecutor): Promise<RelayLoopEnd> => {
      const { run, signal } = begin();
      let working = false;
      const work = () => {
        working = true;
        return run(jobId, executor);
      };
      const held = holdingJobLock(jobId, signal, work);
      if (!held) return work();
      // A browser that refuses the lock itself still runs the job it was just given.
      return held.catch((error: unknown) => {
        if (working) throw error;
        return work();
      });
    },
    [begin],
  );

  const resume = useCallback(
    (
      jobId: string,
      pickExecutor: (engine: RelayEngineV1) => ClientEngineExecutor,
      onRefused: (status: number) => void,
      sentHere = false,
    ): Promise<RelayLoopEnd> => {
      const { runner, run, signal } = begin();
      const work = async (): Promise<RelayLoopEnd> => {
        while (!signal.aborted) {
          let resumed: RelayResumed;
          try {
            resumed = await relay.relayResume(jobId, runner, signal);
          } catch {
            // Lost on the way: the same start asks again, under the same name.
            await sleep(RETRY_MS, signal);
            continue;
          }
          if (signal.aborted) break;
          if (resumed.kind === "ok") return run(jobId, pickExecutor(resumed.engine));
          if (resumed.status === 401) return "unauthorized";
          onRefused(resumed.status);
          return "ended";
        }
        return "aborted";
      };
      const held = holdingJobLock(jobId, signal, work);
      if (held) return held;
      // Without locks two tabs would take the job from each other: nobody takes it up then but
      // the page that sent it (F-421-13).
      return sentHere ? work() : Promise.resolve("ended");
    },
    [begin, relay],
  );

  const cancel = useCallback((): Promise<void> => {
    const open = ticket.current;
    stop();
    return cancelRelayTicket(relay, open);
  }, [relay, stop]);

  useEffect(() => {
    // A page being left has its requests cut off, an engine's among them. Reported as the
    // engine's failure, that would end the job the next page is to go on with (T-421).
    const leave = () => {
      leftAt.current = performance.now();
    };
    globalThis.addEventListener("beforeunload", leave);
    globalThis.addEventListener("pagehide", stop);
    return () => {
      globalThis.removeEventListener("beforeunload", leave);
      globalThis.removeEventListener("pagehide", stop);
      stop();
    };
  }, [stop]);

  return useMemo(() => ({ start, resume, cancel, stop }), [start, resume, cancel, stop]);
}
