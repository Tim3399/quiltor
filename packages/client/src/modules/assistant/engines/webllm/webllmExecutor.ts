import type { ClientEngineExecutor, ClientEngineResult } from "../types";
import type { ModelStore } from "./modelStore";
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
 * them.
 */
const BROKEN_ENGINE =
  /deleted object|BindingError|ModelNotLoaded|not loaded|device (?:was )?lost|GPU(?:Pipeline|Validation|OutOfMemory|Internal)Error|OperationError|is invalid due to a previous error|\[Invalid [A-Z]\w*/i;

function errorText(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function engineBroken(error: unknown): boolean {
  return BROKEN_ENGINE.test(errorText(error));
}

/**
 * Whether a load found no GPU to load on (T-433). After a driver reset the browser has none for
 * some seconds, or offers a lesser adapter, without the features and limits the model needs.
 * web-llm has an error class for the missing WebGPU and the missing feature; tvmjs throws plain
 * Errors for the missing adapter and the limits, so those are known by their text alone. A
 * device lost while loading unloads the engine, which aborts the load with a reason of its own.
 *
 * On a device that never had a GPU the same errors are final: only an engine that was dropped
 * before makes them a reason to wait.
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

/**
 * How long to wait for the GPU to come back before loading again (T-433).
 * PLACEHOLDER: not measured yet; phase 2 sets it from the observed resets.
 */
const GPU_RETURN_PAUSE_MS = 10_000;

/** What made an engine go, for whoever reads the console after a run (T-408). */
function note(event: string, error: unknown) {
  console.warn(`webllm: ${event}:`, errorText(error));
}

export function createWebllmExecutor(
  store: ModelStore,
  {
    grammar,
    reloadPauseMs = RELOAD_PAUSE_MS,
    gpuReturnPauseMs = GPU_RETURN_PAUSE_MS,
  }: { grammar: boolean; reloadPauseMs?: number; gpuReturnPauseMs?: number },
): ClientEngineExecutor {
  // An engine worked here and was dropped: a GPU that is missing now can come back (T-433).
  let dropped = false;
  const drop = (engine: WebllmEngine) => {
    dropped = true;
    return store.discard(engine);
  };
  /** How long to wait before loading once more; null when that would change nothing. */
  const pauseAfter = (error: unknown): number | null => {
    if (dropped && GPU_GONE.test(errorText(error))) return gpuReturnPauseMs;
    return engineBroken(error) ? reloadPauseMs : null;
  };
  return {
    async execute(payload, signal) {
      const first = await attempt(payload, signal);
      if (!("broken" in first)) return first;
      // One fresh engine per ticket: a model that fails the same way after a reload is reported,
      // not reloaded without end.
      await drop(first.broken);
      const second = await attempt(payload, signal);
      if (!("broken" in second)) return second;
      await drop(second.broken);
      return second.result;
    },
  };

  type Attempt = ClientEngineResult | { broken: WebllmEngine; result: ClientEngineResult };

  async function attempt(payload: Record<string, unknown>, signal: AbortSignal): Promise<Attempt> {
    // An abort while a broken engine was being dropped: no loading a fresh one for it (T-411).
    signal.throwIfAborted();
    let engine: Awaited<ReturnType<ModelStore["engine"]>>;
    try {
      engine = await store.engine();
    } catch (error) {
      note("load failed", error);
      const wait = pauseAfter(error);
      if (wait === null) return webllmFailure(error);
      // A load that fails on the GPU is tried once more, on a fresh engine after a pause; one
      // that fails again is reported (T-408). The store does not keep a failed load.
      await pause(wait, signal);
      try {
        engine = await store.engine();
      } catch (again) {
        note("load failed again", again);
        return webllmFailure(again);
      }
    }
    if (!engine) return { error: { code: "engine_unavailable", detail: "model not loaded" } };
    // One generation at a time on an engine (T-349): web-llm disposes its grammar matcher
    // when a second one starts, and the first then fails with "Cannot pass deleted object
    // as a pointer of type GrammarMatcher". An aborted generation frees the engine only once
    // it has returned, not when the abort was asked for.
    const previous = turns.get(engine) ?? Promise.resolve();
    let release: () => void = () => {};
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    turns.set(
      engine,
      previous.then(() => mine),
    );
    await previous;
    try {
      return await generate(engine, payload, signal);
    } finally {
      release();
    }
  }

  async function generate(
    engine: NonNullable<Awaited<ReturnType<ModelStore["engine"]>>>,
    payload: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<Attempt> {
    signal.throwIfAborted();
    const stop = () => engine.interruptGenerate();
    signal.addEventListener("abort", stop, { once: true });
    try {
      const reply = await engine.chat.completions.create(webllmRequest(payload, grammar));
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
        note("engine dropped", error);
        return { broken: engine, result };
      }
      // web-llm starts the call's grammar matcher alongside the prefill and awaits it only after
      // it. A prompt over the context window throws in the prefill and leaves that start running;
      // it later overwrites the matcher of whatever call runs by then (T-362). The engine is
      // dropped so the next call starts on a fresh one; this ticket keeps its own answer.
      if ("error" in result && result.error.code === "context_too_large") {
        note("engine dropped after a context overflow", error);
        await drop(engine);
      }
      return result;
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  // An abort that is already past fires no event any more (T-411).
  if (signal.aborted) return Promise.reject(signal.reason);
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", stop, { once: true });
  });
}
