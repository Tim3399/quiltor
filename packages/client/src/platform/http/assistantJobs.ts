import type {
  AssistantEngineWire,
  AssistantHistoryMessage,
  AssistantJobState,
  AssistantReply,
} from "../../modules/assistant";
import { randomId } from "../../shared/id";
import {
  ApplicationGatewayError,
  type AssistantBatchRequest,
  type AssistantGateway,
  type AssistantJobWait,
} from "../application";
import { type AssistantJobWireV1, decodeAssistantJobV1 } from "../contracts/v1/assistant";
import { currentUiLocale } from "./locale";
import {
  applicationCodeForHttpStatus,
  type HttpApplicationState,
  requestJson,
  withWorldBody,
  withWorldQuery,
} from "./request";

const JOBS_PATH = "/api/assistant/jobs";
const JOB_PATH = "/api/assistant/job";
const CANCEL_PATH = "/api/assistant/job/cancel";
const POLL_MS = 1000;
/**
 * A poll is answered at once; one that stays silent this long says nothing about the job but the
 * connection. A long answer on a slow line may take longer in all, as long as it arrives.
 */
const POLL_LIMIT_MS = 20_000;
/** A job is taken up within a second; one still queued after this waits for others to end. */
const QUEUED_AFTER_MS = 5_000;

type AssistantJobMethods = Pick<AssistantGateway, "jobStatus" | "cancelJob" | "wait" | "chat">;

type AssistantJobCreateResult = {
  ok: boolean;
  created: boolean;
  job: AssistantJobState;
};

type AssistantJobCreateWireV1 = Omit<AssistantJobCreateResult, "job"> & {
  job: AssistantJobWireV1;
};

function abortError(): DOMException {
  return new DOMException("The operation was aborted.", "AbortError");
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

/** What `work` gives; on an abort the caller is let go, and the work goes on. */
function untilAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const abort = () => reject(abortError());
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    const abort = () => {
      globalThis.clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
}

async function createJob(
  state: HttpApplicationState,
  question: string,
  history: AssistantHistoryMessage[],
  signal: AbortSignal | undefined,
  chapterIds: string[] | undefined,
  batch: AssistantBatchRequest | undefined,
  idempotencyKey: string,
  engine: AssistantEngineWire | undefined,
): Promise<AssistantJobCreateResult> {
  // Beside `engine`, not in it: an older server refuses an engine with a field it does not know.
  const { model: engineModel, ...engineWire } = engine ?? {};
  const request = async () => {
    const wire = await requestJson<AssistantJobCreateWireV1>(JOBS_PATH, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify(
        withWorldBody(state, {
          question,
          history,
          chapterIds,
          runBatches: batch?.runBatches,
          progressId: batch?.progressId,
          mode: batch?.mode,
          resumeFrom: batch?.resumeFrom,
          language: currentUiLocale(),
          // Absent for the server's own model, so older servers see the request they know.
          ...(engine ? { engine: engineWire, engineModel } : {}),
        }),
      ),
    });
    return {
      ...wire,
      job: decodeAssistantJobV1(wire.job, applicationCodeForHttpStatus(wire.job.httpStatus)),
    };
  };

  try {
    return await request();
  } catch (error) {
    // The server may have committed before the connection dropped. The same key safely resumes.
    if (signal?.aborted || error instanceof ApplicationGatewayError) throw error;
    return request();
  }
}

async function getJob(
  state: HttpApplicationState,
  id: string,
  signal?: AbortSignal,
  onArriving?: () => void,
): Promise<AssistantJobState> {
  const response = await requestJson<{ ok: boolean; job: AssistantJobWireV1 }>(
    withWorldQuery(state, `${JOB_PATH}?id=${encodeURIComponent(id)}`),
    { signal },
    onArriving,
  );
  return decodeAssistantJobV1(response.job, applicationCodeForHttpStatus(response.job.httpStatus));
}

async function cancelJob(
  state: HttpApplicationState,
  id: string,
  worldId?: string,
): Promise<AssistantJobState> {
  const response = await requestJson<{ ok: boolean; job: AssistantJobWireV1 }>(CANCEL_PATH, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(worldId ? { id, worldId } : withWorldBody(state, { id })),
  });
  return decodeAssistantJobV1(response.job, applicationCodeForHttpStatus(response.job.httpStatus));
}

function terminalReply(job: AssistantJobState): AssistantReply {
  const resume = job.resumePart ? { resume: { jobId: job.id, part: job.resumePart } } : {};
  if (job.status === "completed" && job.result) return { ...job.result, ...resume };
  if (job.status === "cancelled") throw abortError();
  if (job.status === "failed") {
    throw new ApplicationGatewayError(
      "Assistant request failed.",
      job.failureCode || "unavailable",
      // The conversation words the code itself; job.error is the server's or the browser's
      // own English detail, never meant for it (D-T-61-30, T-420).
      {
        params: {
          ...resume,
          ...(job.engineError
            ? { engineError: { ...job.engineError } }
            : {
                jobError: {
                  code: job.errorType,
                  ...(job.error ? { detail: job.error } : {}),
                  // When a usage limit stopped the job: the words name the reset (T-584).
                  ...(job.resetAt ? { resetAt: job.resetAt } : {}),
                },
              }),
        },
      },
    );
  }
  throw new Error(`Assistant job ${job.id} is not terminal.`);
}

/** `getJob`, given up after POLL_LIMIT_MS of silence: a dead connection may never end it. */
async function pollJob(
  state: HttpApplicationState,
  id: string,
  signal?: AbortSignal,
): Promise<AssistantJobState> {
  const poll = new AbortController();
  const abort = () => poll.abort();
  if (signal?.aborted) abort();
  signal?.addEventListener("abort", abort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const alive = () => {
    globalThis.clearTimeout(timer);
    timer = globalThis.setTimeout(abort, POLL_LIMIT_MS);
  };
  alive();
  try {
    return await getJob(state, id, poll.signal, alive);
  } finally {
    globalThis.clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

async function waitForJob(
  state: HttpApplicationState,
  id: string,
  signal?: AbortSignal,
  onWait: (wait: AssistantJobWait) => void = () => {},
): Promise<AssistantReply> {
  let queuedSince: number | null = null;
  while (true) {
    throwIfAborted(signal);
    let job: AssistantJobState;
    try {
      job = await pollJob(state, id, signal);
    } catch (error) {
      throwIfAborted(signal);
      // A confirmed durable job must survive temporary server/transport outages. Only
      // authoritative client errors are terminal; retrying keeps the same job and
      // idempotency key instead of allowing the UI to create a duplicate job.
      if (error instanceof ApplicationGatewayError && error.category !== "unavailable") {
        throw error;
      }
      onWait("unreachable");
      await delay(POLL_MS, signal);
      continue;
    }
    if (job.status === "completed" || job.status === "failed" || job.status === "cancelled") {
      return terminalReply(job);
    }
    queuedSince = job.status === "queued" ? (queuedSince ?? performance.now()) : null;
    const queued = queuedSince !== null && performance.now() - queuedSince >= QUEUED_AFTER_MS;
    onWait(queued ? "queued" : null);
    await delay(POLL_MS, signal);
  }
}

export function createAssistantJobsHttpGateway(state: HttpApplicationState): AssistantJobMethods {
  return {
    jobStatus: (id, signal) => getJob(state, id, signal),
    cancelJob: (id, worldId) => cancelJob(state, id, worldId),
    wait: (id, signal, onWait) => waitForJob(state, id, signal, onWait),
    chat: async (
      question,
      history = [],
      signal,
      chapterIds,
      batch,
      idempotencyKey = randomId(),
      onJobCreated,
      engine,
      onWait,
    ) => {
      throwIfAborted(signal);
      // An abort does not cut this request off: the server may have the job already, and only
      // the answer names it (T-576).
      const creating = createJob(
        state,
        question,
        history,
        signal,
        chapterIds,
        batch,
        idempotencyKey,
        engine,
      ).then((created) => {
        onJobCreated?.(created.job);
        return created;
      });
      const created = await untilAborted(creating, signal);
      if (
        created.job.status === "completed" ||
        created.job.status === "failed" ||
        created.job.status === "cancelled"
      ) {
        return terminalReply(created.job);
      }
      return waitForJob(state, created.job.id, signal, onWait);
    },
  };
}
