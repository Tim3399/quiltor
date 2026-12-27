import { within } from "../../boundedWait";
import type { ClientEngineExecutor, ClientEngineResult } from "../types";
import {
  createGpuWatch,
  GPU_NO_ANSWER,
  GPU_NOT_BACK,
  GPU_SILENT,
  type GpuWatch,
  latestLoad,
  pause,
} from "./gpuReturn";
import { LOAD_SILENT, type ModelStore } from "./modelStore";
import type { WebllmCompletionRequest, WebllmEngine } from "./webllmTypes";

type ServerPayload = {
  messages?: unknown;
  temperature?: unknown;
  max_tokens?: unknown;
  response_format?: { json_schema?: { schema?: unknown } };
};

// Qwen3 opens with an empty think block even with thinking off; the server parses what follows.
const THINK_BLOCK = /^\s*<think>[\s\S]*?<\/think>\s*/;

/**
 * The request for WebLLM from the server's body. WebLLM knows no `json_schema` format: with
 * `grammar` the schema the server sent goes along as a `json_object` grammar, as a string.
 * Its form is the server's (D-162); nothing here depends on it.
 */
export function webllmRequest(payload: ServerPayload, grammar: boolean): WebllmCompletionRequest {
  const request: WebllmCompletionRequest = {
    messages: Array.isArray(payload.messages) ? payload.messages : [],
    stream: false,
    extra_body: { enable_thinking: false },
  };
  if (typeof payload.temperature === "number") request.temperature = payload.temperature;
  if (typeof payload.max_tokens === "number") request.max_tokens = payload.max_tokens;
  const schema = payload.response_format?.json_schema?.schema;
  if (grammar && schema !== undefined) {
    request.response_format = { type: "json_object", schema: JSON.stringify(schema) };
  }
  return request;
}

/** Per engine, the generation the next one waits for (T-349). */
const turns = new WeakMap<object, Promise<void>>();

/** The relay's error for what WebLLM threw. */
function webllmFailure(error: unknown): ClientEngineResult {
  const name = error instanceof Error ? error.name : "";
  const detail = error instanceof Error ? error.message : String(error);
  if (name === "ContextWindowSizeExceededError") {
    return { error: { code: "context_too_large", detail } };
  }
  return { error: { code: "engine_unavailable", detail } };
}

/**
 * Whether the engine itself is broken rather than the request (T-362). web-llm disposes a
 * pipeline and its grammar matcher when it unloads (a lost device does that on its own) but
 * keeps the engine object; every later generation on it then fails with "Cannot pass deleted
 * object as a pointer of type GrammarMatcher". The worker proxy may hand the error over with
 * its name folded into the message, so both are read.
 *
 * The WebGPU errors mean the same (T-408). web-llm compiles all of a model's kernels while it
 * loads (`reload` -> `asyncLoadWebGPUPipelines` -> `createComputePipelineAsync`); one that fails
 * validation rejects with a `GPUPipelineError`, and the shader module it came from stays
 * invalid: "[Invalid ShaderModule] is invalid due to a previous error". The other GPU error
 * kinds (`GPUValidationError`, `GPUOutOfMemoryError`, `GPUInternalError`) leave invalid objects
 * behind the same way, and a buffer read on a lost or destroyed device rejects with an
 * `OperationError`. None of them is about the request -- whether a generation or a load meets
 * them. Chrome 158 hands a device lost during a generation over through the worker as "The
 * current Object has already been disposed" (D-576F-3).
 */
const BROKEN_ENGINE =
  /deleted object|BindingError|ModelNotLoaded|not loaded|device (?:was )?lost|GPU(?:Pipeline|Validation|OutOfMemory|Internal)Error|OperationError|has already been disposed|is invalid due to a previous error|\[Invalid [A-Z]\w*/i;

function errorText(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function engineBroken(error: unknown): boolean {
  return BROKEN_ENGINE.test(errorText(error));
}

/**
 * Whether a load found no GPU, or a lesser one, to load on (T-433). Through the worker only the
 * text of an error arrives. web-llm has a class for the missing WebGPU and the missing feature,
 * so its name is in it; tvmjs throws plain Errors for the missing adapter and the limits. A
 * device lost while loading unloads the engine, which aborts the load with a reason of its own.
 * Whether the GPU is there is asked of the browser, not read from here: this only tells a load
 * worth repeating, once the GPU is there again, from one that failed for another reason.
 */
const GPU_GONE =
  /WebGPUNot(?:Available|Found)Error|FeatureSupportError|ShaderF16SupportError|WebGPU is not supported|Cannot find WebGPU|requires (?:feature|WebGPU extension) |find a compatible GPU|Cannot initialize runtime because of requested max|Engine\.unload\(\) is called/i;

/**
 * Answers relay tickets with the in-browser model. A model not on disk is `engine_unavailable`:
 * a job never starts a download of gigabytes, the user does that in the panel. An abort stops
 * the generation and rejects; the relay loop answers `cancelled` itself.
 */
/**
 * How long to wait before loading again after a load failed on the GPU (T-408). In the version
 * stage a reload right after a dropped engine failed with a GPUPipelineError, and the next one,
 * nine seconds later, succeeded: the GPU had not yet let go of the engine before it.
 */
const RELOAD_PAUSE_MS = 3_000;

/** The answer when the GPU is away and this ticket can wait no longer. */
const NO_GPU: ClientEngineResult = {
  error: { code: "engine_unavailable", detail: GPU_NOT_BACK },
};

/** The same, when the browser never answered the last question about its GPU (T-576). */
const NO_GPU_ANSWER: ClientEngineResult = {
  error: { code: "engine_unavailable", detail: GPU_NO_ANSWER },
};

/** The answer for a wait that ended without a GPU, or null to go on and load. */
function givenUp(found: Awaited<ReturnType<GpuWatch["back"]>>): ClientEngineResult | null {
  if (found === "gone") return NO_GPU;
  if (found === "silent") return NO_GPU_ANSWER;
  return null;
}

/**
 * The time of a call without a ticket; the product makes none. A ticket always names its grant:
 * the relay contract fills in a missing one (assistantRelay.ts).
 */
const NO_TICKET_SECONDS = 300;
/**
 * How long before the server ends a ticket the page answers it itself; of a short grant, a fifth.
 */
const RESERVE_MS = 30_000;

/**
 * How long a generation that wrote on may then stay silent, if that is later than its ticket's own
 * time (T-585): a slow model is not a silent GPU, and the server keeps its ticket open too, for
 * PROGRESS_SECONDS = 150 after each sign. Below that, so the ticket still gets an answer. A
 * generation that never had this long is not called dead either (F-576-5).
 */
export const SILENCE_LIMIT_MS = 120_000;

/**
 * How long a cancelled ticket waits for its generation to return. The engine is not given up then:
 * web-llm reads the interrupt between two steps, and the prefill of a long prompt is one that may
 * take longer (F-576-9). The next ticket waits for it, at most SILENCE_LIMIT_MS.
 */
export const STOP_LIMIT_MS = 5_000;

/**
 * The time of one ticket (F-576-5). It counts from the ticket's pick-up, as the server's does, and
 * follows what the server granted: the wait for the GPU, the load, the turn of a generation before
 * and the generation itself all come out of it. A GPU that stops answering mid-generation (in
 * D-576F-3 a stopped GPU process) leaves web-llm's call pending for good, and so may a load: the
 * ticket is answered with the reason before the server ends it without one.
 */
function ticketTime(limits?: { answerBySeconds: number; takenAt?: number }) {
  const granted = (limits?.answerBySeconds ?? NO_TICKET_SECONDS) * 1000;
  const endsAt = (limits?.takenAt ?? performance.now()) + granted;
  const answerAt = endsAt - Math.min(RESERVE_MS, granted / 5);
  return {
    /** Until when a load may start. */
    latest: latestLoad(endsAt),
    left: () => Math.max(0, answerAt - performance.now()),
  };
}
type TicketTime = ReturnType<typeof ticketTime>;

/** The `detail` of an answer given while the model was still loading; the load goes on. */
export const LOAD_NOT_DONE = "the model was not loaded in time";
const LOADING_RESULT: ClientEngineResult = {
  error: { code: "engine_unavailable", detail: LOAD_NOT_DONE },
};

/** The `detail` of an answer given for want of time alone: the engine is kept (F-576-8). */
export const ANSWER_NOT_DONE = "the answer was not done in time";
const NOT_DONE_RESULT: ClientEngineResult = {
  error: { code: "engine_unavailable", detail: ANSWER_NOT_DONE },
};

/** The answer for a generation that gave no sign for so long that its engine is given up. */
const GPU_SILENT_RESULT: ClientEngineResult = {
  error: { code: "engine_unavailable", detail: GPU_SILENT },
};

const NO_ANSWER = Symbol("no answer");

/** A time limit that signs of life can move back; only `atMost` shortens it, for good. */
function timeLimit(ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let end = Number.NEGATIVE_INFINITY;
  let last = false;
  let expire: () => void = () => {};
  const late = new Promise<typeof NO_ANSWER>((resolve) => {
    expire = () => resolve(NO_ANSWER);
  });
  const endIn = (more: number) => {
    end = performance.now() + more;
    clearTimeout(timer);
    timer = setTimeout(expire, more);
  };
  endIn(ms);
  return {
    atLeast(more: number) {
      if (!last && performance.now() + more > end) endIn(more);
    },
    atMost(more: number) {
      last = true;
      if (performance.now() + more < end) endIn(more);
    },
    /** The answer, or NO_ANSWER once the time is up; leaves no timer behind. */
    inTime<T>(answer: Promise<T>): Promise<T | typeof NO_ANSWER> {
      return Promise.race([answer, late]).finally(() => clearTimeout(timer));
    },
  };
}

/** Only seen when a fresh engine breaks too, under a ticket that waited for both. */
const ENGINE_DROPPED: ClientEngineResult = {
  error: { code: "engine_unavailable", detail: "the engine was dropped" },
};

/** What made an engine go, for whoever reads the console after a run (T-408). */
function note(event: string, error: unknown) {
  console.warn(`webllm: ${event}:`, errorText(error));
}

/** How often a generation is asked whether it wrote on (T-585). */
const PROGRESS_POLL_MS = 15_000;

/**
 * Reports each time the engine's text has changed since the last look, until the returned function
 * is called. Only written text counts: a page that merely lives, before a model that hangs, must not
 * keep its ticket. The first look finds where the text stands, perhaps still the last reply's.
 */
function watchProgress(engine: WebllmEngine, left: number, onProgress: () => void): () => void {
  // With little time left the looks come closer, or a generation that writes would be cut off
  // before anyone saw it write (F-576-5).
  const every = Math.min(PROGRESS_POLL_MS, Math.max(1_000, left / 3));
  let seen: string | null = null;
  let asking = false;
  let over = false;
  const look = async () => {
    if (asking) return;
    asking = true;
    try {
      const text = await engine.getMessage();
      if (over) return;
      // An empty text is the start of a call, not a sign of it.
      if (seen !== null && text !== seen && text) onProgress();
      seen = text;
    } catch {
      // No sign then; the generation itself says what is wrong.
    } finally {
      asking = false;
    }
  };
  if (every < PROGRESS_POLL_MS) void look();
  const timer = setInterval(() => void look(), every);
  return () => {
    over = true;
    clearInterval(timer);
  };
}

export function createWebllmExecutor(
  store: ModelStore,
  {
    grammar,
    reloadPauseMs = RELOAD_PAUSE_MS,
    gpu = createGpuWatch({ onWaiting: (waiting, again) => store.setWaiting(waiting, again) }),
  }: { grammar: boolean; reloadPauseMs?: number; gpu?: GpuWatch },
): ClientEngineExecutor {
  // An engine worked here and was dropped; `reload` while no fresh one took its place.
  let dropped = false;
  let reload = false;
  // Engines found broken: a ticket queued behind the one that found out never runs on it.
  const dead = new WeakSet<WebllmEngine>();
  const drop = (engine: WebllmEngine) => {
    dropped = true;
    reload = true;
    return store.discard(engine);
  };
  const engineLoaded = async () => {
    const engine = await store.engine();
    if (engine) {
      reload = false;
      gpu.worked();
    }
    return engine;
  };
  return {
    async execute(payload, signal, limits, onProgress) {
      const time = ticketTime(limits);
      const first = await attempt(payload, signal, time, onProgress);
      if (!("broken" in first)) return first;
      // One fresh engine per ticket: a model that fails the same way after a reload is reported,
      // not reloaded without end.
      await drop(first.broken);
      const second = await attempt(payload, signal, time, onProgress);
      if (!("broken" in second)) return second;
      await drop(second.broken);
      return second.result;
    },
  };

  type Attempt = ClientEngineResult | { broken: WebllmEngine; result: ClientEngineResult };

  async function attempt(
    payload: Record<string, unknown>,
    signal: AbortSignal,
    time: TicketTime,
    onProgress?: () => void,
  ): Promise<Attempt> {
    const { latest } = time;
    // The load is shared and goes on without this ticket, which only waits as long as it may.
    const loadedInTime = () =>
      within<WebllmEngine | null | typeof NO_ANSWER>(engineLoaded, time.left(), NO_ANSWER, signal);
    // An abort while a broken engine was being dropped: no loading a fresh one for it (T-411).
    signal.throwIfAborted();
    let engine: Awaited<ReturnType<typeof loadedInTime>>;
    // No load before the browser has a GPU again (T-433): it could only fail.
    if (reload) {
      const away = givenUp(await gpu.back(signal, latest));
      if (away) return away;
    }
    try {
      engine = await loadedInTime();
    } catch (error) {
      note("load failed", error);
      const found = await gpu.back(signal, latest);
      const away = givenUp(found);
      if (away) return away;
      const lostHere = dropped && GPU_GONE.test(errorText(error));
      if (found !== "returned") {
        const silent = errorText(error).includes(LOAD_SILENT) && performance.now() <= latest;
        if (!engineBroken(error) && !lostHere && !silent) return webllmFailure(error);
        // A load that fails on the GPU is tried once more, on a fresh engine after a pause; one
        // that fails again is reported (T-408). The store does not keep a failed load.
        await pause(reloadPauseMs, signal);
      }
      try {
        engine = await loadedInTime();
      } catch (again) {
        note("load failed again", again);
        return webllmFailure(again);
      }
    }
    if (engine === NO_ANSWER) return LOADING_RESULT;
    if (!engine) return { error: { code: "engine_unavailable", detail: "model not loaded" } };
    // One generation at a time on an engine (T-349): web-llm disposes its grammar matcher
    // when a second one starts, and the first then fails with "Cannot pass deleted object
    // as a pointer of type GrammarMatcher". An aborted generation frees the engine only once
    // it has returned or the engine was given up, not when the abort was asked for.
    const previous = turns.get(engine) ?? Promise.resolve();
    let release: () => void = () => {};
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    turns.set(
      engine,
      previous.then(() => mine),
    );
    let returned: Promise<void> | undefined;
    try {
      const free = await within<unknown>(() => previous, time.left(), NO_ANSWER, signal);
      if (free === NO_ANSWER) return NOT_DONE_RESULT;
      if (dead.has(engine)) return { broken: engine, result: ENGINE_DROPPED };
      return await generate(engine, payload, signal, time, onProgress, (stopping) => {
        returned = stopping;
      });
    } finally {
      if (returned) void returned.then(release);
      else release();
    }
  }

  /** The engine no longer answers: the next ticket waits for the GPU and loads afresh. */
  function giveUp(engine: WebllmEngine) {
    dead.add(engine);
    console.warn("webllm: generation got no answer from the GPU");
    // This ticket has its answer and does not wait for the unload; the next load does.
    void drop(engine);
  }

  async function generate(
    engine: NonNullable<Awaited<ReturnType<ModelStore["engine"]>>>,
    payload: Record<string, unknown>,
    signal: AbortSignal,
    time: TicketTime,
    onProgress: (() => void) | undefined,
    /** Told of a generation that is left to return on its own; the engine is not free before. */
    onLeft: (returned: Promise<void>) => void,
  ): Promise<Attempt> {
    signal.throwIfAborted();
    const started = performance.now();
    const limit = timeLimit(time.left());
    // A generation that hangs does not return on an interrupt either, and its ticket does not wait
    // for that (F-576s6-2).
    const stop = () => {
      engine.interruptGenerate();
      limit.atMost(STOP_LIMIT_MS);
    };
    signal.addEventListener("abort", stop, { once: true });
    const unwatch =
      onProgress &&
      watchProgress(engine, time.left(), () => {
        limit.atLeast(SILENCE_LIMIT_MS);
        onProgress();
      });
    try {
      const running = engine.chat.completions.create(webllmRequest(payload, grammar));
      const reply = await limit.inTime(running);
      if (reply === NO_ANSWER) {
        engine.interruptGenerate();
        const ran = signal.aborted ? 0 : performance.now() - started;
        if (ran >= SILENCE_LIMIT_MS) {
          giveUp(engine);
          return GPU_SILENT_RESULT;
        }
        // Cancelled, or the wait or the load before it took the ticket's time. That says nothing
        // about the GPU yet, and a fresh load would cost the next ticket the same time again.
        const over = timeLimit(SILENCE_LIMIT_MS - ran);
        const settled = running.then(
          () => true,
          () => false,
        );
        onLeft(
          over.inTime(settled).then((well) => {
            if (well !== true) giveUp(engine);
          }),
        );
        signal.throwIfAborted();
        return NOT_DONE_RESULT;
      }
      signal.throwIfAborted();
      const choice = reply.choices?.[0];
      const content = choice?.message?.content;
      if (typeof content !== "string") {
        return { error: { code: "engine_unavailable", detail: "no content" } };
      }
      const usage = reply.usage;
      return {
        content: content.replace(THINK_BLOCK, ""),
        finishReason: choice?.finish_reason === "length" ? "length" : "stop",
        ...(usage
          ? {
              usage: {
                promptTokens: usage.prompt_tokens,
                completionTokens: usage.completion_tokens,
              },
            }
          : {}),
      };
    } catch (error) {
      if (signal.aborted) throw signal.reason ?? error;
      const result = webllmFailure(error);
      if (engineBroken(error)) {
        dead.add(engine);
        note("engine dropped", error);
        return { broken: engine, result };
      }
      // web-llm starts the call's grammar matcher alongside the prefill and awaits it only after
      // it. A prompt over the context window throws in the prefill and leaves that start running;
      // it later overwrites the matcher of whatever call runs by then (T-362). The engine is
      // dropped so the next call starts on a fresh one; this ticket keeps its own answer.
      if ("error" in result && result.error.code === "context_too_large") {
        dead.add(engine);
        note("engine dropped after a context overflow", error);
        await drop(engine);
      }
      return result;
    } finally {
      unwatch?.();
      signal.removeEventListener("abort", stop);
    }
  }
}
