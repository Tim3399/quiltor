import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createGpuWatch,
  GPU_NO_ANSWER,
  GPU_NOT_BACK,
  GPU_SILENT,
  OPEN_QUESTIONS,
} from "./gpuReturn";
import { createModelStore, type ModelStore } from "./modelStore";
import { ASK_LIMIT_MS, GPU_RETURN_LIMIT_MS, type GpuState, probeWebGpu } from "./webgpu";
import { createWebllmExecutor, SILENCE_LIMIT_MS, webllmRequest } from "./webllmExecutor";
import { CONTEXT_WINDOW_SIZE, createWebllmRuntime, MODEL_ID } from "./webllmRuntime";
import type {
  WebllmCompletion,
  WebllmCompletionRequest,
  WebllmEngine,
  WebllmPackage,
  WebllmRuntime,
} from "./webllmTypes";

afterEach(() => {
  vi.restoreAllMocks();
});

/** When a ticket that names no limits is answered at the latest: 30 s before the server ends it. */
const ANSWERED_BY_MS = 270_000;

const SCHEMA = { type: "object", properties: { step: { type: "object" } }, required: ["step"] };
const PAYLOAD = {
  model: "server-model",
  messages: [{ role: "user", content: "Wo wohnt Ada?" }],
  temperature: 0.2,
  max_tokens: 512,
  response_format: { type: "json_schema", json_schema: { name: "s", schema: SCHEMA } },
};

function engineAnswering(
  answer: WebllmCompletion | ((request: WebllmCompletionRequest) => Promise<WebllmCompletion>),
): WebllmEngine {
  return {
    chat: {
      completions: {
        create: vi.fn(typeof answer === "function" ? answer : async () => answer),
      },
    },
    getMessage: vi.fn(async () => ""),
    interruptGenerate: vi.fn(),
    unload: vi.fn(async () => {}),
  };
}

function runtimeWith(engine: WebllmEngine, cached = true): WebllmRuntime {
  return {
    load: vi.fn(async (onProgress) => {
      onProgress({ progress: 0.5, text: "half" });
      return engine;
    }),
    isCached: vi.fn(async () => cached),
    remove: vi.fn(async () => {}),
  };
}

function executorFor(engine: WebllmEngine, { cached = true, grammar = true } = {}) {
  const store = createModelStore(runtimeWith(engine, cached), { persist: async () => true });
  return createWebllmExecutor(store, { grammar });
}

function named(name: string, message: string) {
  const error = new Error(message);
  error.name = name;
  return error;
}

describe("webllm runtime (T-61 part 7)", () => {
  it("loads the model in a worker with a context window of 8192", async () => {
    const engine = engineAnswering({});
    const appConfig = { model_list: [] };
    const webllm = {
      prebuiltAppConfig: appConfig,
      CreateWebWorkerMLCEngine: vi.fn(async () => engine),
      hasModelInCache: vi.fn(async () => true),
      deleteModelAllInfoInCache: vi.fn(async () => {}),
    } satisfies WebllmPackage;
    const worker = { terminate: vi.fn() } as unknown as Worker;
    const onProgress = vi.fn();
    await createWebllmRuntime(webllm, () => worker).load(onProgress);
    expect(CONTEXT_WINDOW_SIZE).toBe(8192);
    expect(webllm.CreateWebWorkerMLCEngine).toHaveBeenCalledWith(
      worker,
      MODEL_ID,
      { appConfig, initProgressCallback: onProgress },
      { context_window_size: 8192 },
    );
  });

  it("asks the package's cache for the same model it removes", async () => {
    const appConfig = { model_list: [] };
    const webllm = {
      prebuiltAppConfig: appConfig,
      CreateWebWorkerMLCEngine: vi.fn(),
      hasModelInCache: vi.fn(async () => false),
      deleteModelAllInfoInCache: vi.fn(async () => {}),
    } satisfies WebllmPackage;
    const runtime = createWebllmRuntime(webllm, () => ({}) as Worker);
    await expect(runtime.isCached()).resolves.toBe(false);
    await runtime.remove();
    expect(webllm.hasModelInCache).toHaveBeenCalledWith(MODEL_ID, appConfig);
    expect(webllm.deleteModelAllInfoInCache).toHaveBeenCalledWith(MODEL_ID, appConfig);
  });
});

// T-433: an engine's worker ends with it, and takes no answer along.
describe("webllm worker", () => {
  function deferred<T>() {
    let resolve: (value: T) => void = () => {};
    let reject: (reason: unknown) => void = () => {};
    const promise = new Promise<T>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    return { promise, resolve, reject };
  }

  function runtimeOver(engine: WebllmEngine | Error) {
    const worker = { terminate: vi.fn() };
    const webllm = {
      prebuiltAppConfig: { model_list: [] },
      CreateWebWorkerMLCEngine: vi.fn(async () => {
        if (engine instanceof Error) throw engine;
        return engine;
      }),
      hasModelInCache: vi.fn(async () => true),
      deleteModelAllInfoInCache: vi.fn(async () => {}),
    } satisfies WebllmPackage;
    return { worker, runtime: createWebllmRuntime(webllm, () => worker as unknown as Worker) };
  }
  const request: WebllmCompletionRequest = { messages: [], stream: false };
  const ANSWER: WebllmCompletion = { choices: [{ message: { content: "{}" } }] };

  it("ends the worker once the engine has unloaded, and only then", async () => {
    const unloaded = deferred<void>();
    const engine = engineAnswering(ANSWER);
    engine.unload = vi.fn(() => unloaded.promise);
    const { worker, runtime } = runtimeOver(engine);
    const loaded = await runtime.load(() => {});
    const unloading = loaded.unload();
    await Promise.resolve();
    expect(worker.terminate).not.toHaveBeenCalled();
    unloaded.resolve();
    await unloading;
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    await loaded.unload();
    expect(engine.unload).toHaveBeenCalledTimes(1);
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it("ends the worker when the unload fails", async () => {
    const engine = engineAnswering(ANSWER);
    engine.unload = vi.fn(async () => {
      throw new Error("deleted object");
    });
    const { worker, runtime } = runtimeOver(engine);
    await expect((await runtime.load(() => {})).unload()).rejects.toThrow("deleted object");
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["rejects", async () => Promise.reject(new Error("deleted object"))],
    [
      "throws",
      () => {
        throw new Error("deleted object");
      },
    ],
  ])(
    "lets an answer arrive although the unload %s at once, and still reports that",
    async (_, unload) => {
      const answer = deferred<WebllmCompletion>();
      const engine = engineAnswering(() => answer.promise);
      engine.unload = vi.fn(unload);
      const { worker, runtime } = runtimeOver(engine);
      const loaded = await runtime.load(() => {});
      const reply = loaded.chat.completions.create(request);
      const unloading = expect(loaded.unload()).rejects.toThrow("deleted object");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(worker.terminate).not.toHaveBeenCalled();
      answer.resolve(ANSWER);
      await expect(reply).resolves.toEqual(ANSWER);
      await unloading;
      expect(worker.terminate).toHaveBeenCalledTimes(1);
    },
  );

  it("ends a worker whose unload failed and whose answer hangs", async () => {
    vi.useFakeTimers();
    try {
      const engine = engineAnswering(() => new Promise<WebllmCompletion>(() => {}));
      engine.unload = vi.fn(async () => {
        throw new Error("deleted object");
      });
      const { worker, runtime } = runtimeOver(engine);
      const loaded = await runtime.load(() => {});
      const failed = expect(loaded.chat.completions.create(request)).rejects.toThrow("ModelNot");
      const unloading = expect(loaded.unload()).rejects.toThrow("deleted object");
      await vi.advanceTimersByTimeAsync(4_999);
      expect(worker.terminate).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await failed;
      await unloading;
      expect(worker.terminate).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends the worker of a load that failed", async () => {
    const { worker, runtime } = runtimeOver(new Error("no GPU"));
    await expect(runtime.load(() => {})).rejects.toThrow("no GPU");
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it("lets an answer still under way arrive before the worker ends", async () => {
    const answer = deferred<WebllmCompletion>();
    const { worker, runtime } = runtimeOver(engineAnswering(() => answer.promise));
    const loaded = await runtime.load(() => {});
    const reply = loaded.chat.completions.create(request);
    const unloading = loaded.unload();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(worker.terminate).not.toHaveBeenCalled();
    answer.resolve(ANSWER);
    await expect(reply).resolves.toEqual(ANSWER);
    await unloading;
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it.each(["the unload", "an answer"])(
    "ends a worker whose %s hangs, leaving none waiting",
    async (what) => {
      vi.useFakeTimers();
      try {
        const engine = engineAnswering(() => new Promise<WebllmCompletion>(() => {}));
        if (what === "the unload") engine.unload = vi.fn(() => new Promise<void>(() => {}));
        const { worker, runtime } = runtimeOver(engine);
        const loaded = await runtime.load(() => {});
        const reply = loaded.chat.completions.create(request);
        const failed = expect(reply).rejects.toThrow("ModelNotLoaded");
        const unloading = loaded.unload();
        await vi.advanceTimersByTimeAsync(4_999);
        expect(worker.terminate).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await unloading;
        await failed;
        expect(worker.terminate).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("leaves another page's worker and its running answer alone", async () => {
    const answer = deferred<WebllmCompletion>();
    const here = runtimeOver(engineAnswering(ANSWER));
    const there = runtimeOver(engineAnswering(() => answer.promise));
    const [mine, other] = [await here.runtime.load(() => {}), await there.runtime.load(() => {})];
    const running = other.chat.completions.create(request);
    await mine.unload();
    expect(here.worker.terminate).toHaveBeenCalledTimes(1);
    expect(there.worker.terminate).not.toHaveBeenCalled();
    answer.resolve(ANSWER);
    await expect(running).resolves.toEqual(ANSWER);
  });

  it("answers a ticket on a fresh engine although the broken one never unloads", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const broken = engineAnswering(async () => {
        throw named("BindingError", "deleted object");
      });
      broken.unload = vi.fn(() => new Promise<void>(() => {}));
      const engines = [broken, engineAnswering(ANSWER)];
      const workers: { terminate: ReturnType<typeof vi.fn> }[] = [];
      const webllm = {
        prebuiltAppConfig: { model_list: [] },
        CreateWebWorkerMLCEngine: vi.fn(async () => engines.shift() as WebllmEngine),
        hasModelInCache: vi.fn(async () => true),
        deleteModelAllInfoInCache: vi.fn(async () => {}),
      } satisfies WebllmPackage;
      const runtime = createWebllmRuntime(webllm, () => {
        workers.push({ terminate: vi.fn() });
        return workers[workers.length - 1] as unknown as Worker;
      });
      const executor = createWebllmExecutor(createModelStore(runtime, {}), { grammar: true });
      const reply = executor.execute(PAYLOAD, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(reply).resolves.toMatchObject({ content: "{}" });
      expect(workers.map((worker) => worker.terminate.mock.calls.length)).toEqual([1, 0]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("webllm request", () => {
  it("sends the server's schema as a json_object grammar string with grammar", () => {
    expect(webllmRequest(PAYLOAD, true)).toEqual({
      messages: PAYLOAD.messages,
      temperature: 0.2,
      max_tokens: 512,
      stream: false,
      extra_body: { enable_thinking: false },
      response_format: { type: "json_object", schema: JSON.stringify(SCHEMA) },
    });
  });

  it("passes the seed of an evaluation run on, zero included, and names none without one", () => {
    expect(webllmRequest({ ...PAYLOAD, seed: 1000 }, true).seed).toBe(1000);
    expect(webllmRequest({ ...PAYLOAD, seed: 0 }, true).seed).toBe(0);
    expect(webllmRequest(PAYLOAD, true)).not.toHaveProperty("seed");
  });

  it("sends no response format without grammar", () => {
    expect(webllmRequest(PAYLOAD, false).response_format).toBeUndefined();
  });
});

describe("webllm executor", () => {
  it("answers with the model's text, without Qwen's empty think block", async () => {
    const engine = engineAnswering({
      choices: [
        { message: { content: '<think>\n\n</think>\n{"step":{}}' }, finish_reason: "length" },
      ],
      usage: { prompt_tokens: 40, completion_tokens: 4 },
    });
    await expect(
      executorFor(engine).execute(PAYLOAD, new AbortController().signal),
    ).resolves.toEqual({
      content: '{"step":{}}',
      finishReason: "length",
      usage: { promptTokens: 40, completionTokens: 4 },
    });
  });

  it("maps a context overflow to context_too_large", async () => {
    const engine = engineAnswering(async () => {
      throw named("ContextWindowSizeExceededError", "9000 > 8192");
    });
    await expect(
      executorFor(engine).execute(PAYLOAD, new AbortController().signal),
    ).resolves.toEqual({
      error: { code: "context_too_large", detail: "9000 > 8192" },
    });
  });

  it("maps any other failure, a lost GPU among them, to engine_unavailable", async () => {
    const engine = engineAnswering(async () => {
      throw named("WebGPUNotAvailableError", "no WebGPU");
    });
    await expect(
      executorFor(engine).execute(PAYLOAD, new AbortController().signal),
    ).resolves.toEqual({
      error: { code: "engine_unavailable", detail: "no WebGPU" },
    });
  });

  it("never starts a download: a model not on disk is engine_unavailable", async () => {
    const engine = engineAnswering({});
    await expect(
      executorFor(engine, { cached: false }).execute(PAYLOAD, new AbortController().signal),
    ).resolves.toEqual({ error: { code: "engine_unavailable", detail: "model not loaded" } });
    expect(engine.chat.completions.create).not.toHaveBeenCalled();
  });

  it("stops the generation on abort and rejects", async () => {
    const controller = new AbortController();
    let finish: (value: WebllmCompletion) => void = () => {};
    const engine = engineAnswering(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = executorFor(engine).execute(PAYLOAD, controller.signal);
    await vi.waitFor(() => expect(engine.chat.completions.create).toHaveBeenCalled());
    controller.abort();
    expect(engine.interruptGenerate).toHaveBeenCalled();
    finish({ choices: [{ message: { content: "{}" } }] });
    await expect(pending).rejects.toThrow();
  });

  // T-349: web-llm disposes its grammar matcher when a second generation starts on the same
  // engine ("Cannot pass deleted object as a pointer of type GrammarMatcher"). The fake engine
  // fails the same way whenever two generations overlap.
  function engineFailingOnOverlap() {
    let running = 0;
    const finishers: ((value: WebllmCompletion) => void)[] = [];
    const engine = engineAnswering(async () => {
      running += 1;
      try {
        if (running > 1) {
          throw named(
            "BindingError",
            "Cannot pass deleted object as a pointer of type GrammarMatcher",
          );
        }
        return await new Promise<WebllmCompletion>((resolve) => finishers.push(resolve));
      } finally {
        running -= 1;
      }
    });
    const answer = (content: string) =>
      finishers.shift()?.({ choices: [{ message: { content } }] });
    return { engine, answer };
  }

  it("runs one generation at a time on an engine", async () => {
    const { engine, answer } = engineFailingOnOverlap();
    const executor = executorFor(engine);
    const first = executor.execute(PAYLOAD, new AbortController().signal);
    const second = executor.execute(PAYLOAD, new AbortController().signal);
    await vi.waitFor(() => expect(engine.chat.completions.create).toHaveBeenCalledTimes(1));
    answer('{"n":1}');
    await expect(first).resolves.toMatchObject({ content: '{"n":1}' });
    await vi.waitFor(() => expect(engine.chat.completions.create).toHaveBeenCalledTimes(2));
    answer('{"n":2}');
    await expect(second).resolves.toMatchObject({ content: '{"n":2}' });
  });

  it("starts the next generation only after an aborted one has returned", async () => {
    const { engine, answer } = engineFailingOnOverlap();
    const executor = executorFor(engine);
    const controller = new AbortController();
    const aborted = executor.execute(PAYLOAD, controller.signal);
    await vi.waitFor(() => expect(engine.chat.completions.create).toHaveBeenCalledTimes(1));
    controller.abort();
    const next = executor.execute(PAYLOAD, new AbortController().signal);
    // The interrupted generation has not returned yet: the next one must not start.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(engine.chat.completions.create).toHaveBeenCalledTimes(1);
    answer("{}");
    await expect(aborted).rejects.toThrow();
    await vi.waitFor(() => expect(engine.chat.completions.create).toHaveBeenCalledTimes(2));
    answer('{"ok":true}');
    await expect(next).resolves.toMatchObject({ content: '{"ok":true}' });
  });

  // T-362: web-llm disposes a pipeline, its grammar matcher with it, when it unloads (a lost
  // device does that on its own) but keeps the engine object. Every later generation on that
  // engine then fails with the BindingError, while the store kept handing it out for the rest
  // of the tab: from part 2 on every part of a job failed, and so did the next job.
  function engineDyingAfter(
    answers: number,
    failure: () => Error = () =>
      named("BindingError", "Cannot pass deleted object as a pointer of type GrammarMatcher"),
  ) {
    let calls = 0;
    return engineAnswering(async () => {
      calls += 1;
      if (calls > answers) {
        throw failure();
      }
      return { choices: [{ message: { content: `{"call":${calls}}` } }] };
    });
  }

  it("replaces an engine whose pipeline was disposed and answers the part on a fresh one", async () => {
    const dying = engineDyingAfter(1);
    const fresh = engineAnswering({ choices: [{ message: { content: '{"fresh":true}' } }] });
    const engines = [dying, fresh];
    const runtime: WebllmRuntime = {
      load: vi.fn(async () => engines.shift() ?? fresh),
      isCached: vi.fn(async () => true),
      remove: vi.fn(async () => {}),
    };
    const executor = createWebllmExecutor(createModelStore(runtime, {}), { grammar: true });
    const parts = [];
    for (let part = 0; part < 3; part += 1) {
      parts.push(await executor.execute(PAYLOAD, new AbortController().signal));
    }
    expect(parts).toEqual([
      { content: '{"call":1}', finishReason: "stop" },
      { content: '{"fresh":true}', finishReason: "stop" },
      { content: '{"fresh":true}', finishReason: "stop" },
    ]);
    expect(dying.unload).toHaveBeenCalledTimes(1);
    expect(runtime.load).toHaveBeenCalledTimes(2);
  });

  it("reports a fresh engine that fails the same way instead of reloading without end", async () => {
    const runtime: WebllmRuntime = {
      load: vi.fn(async () => engineDyingAfter(0)),
      isCached: vi.fn(async () => true),
      remove: vi.fn(async () => {}),
    };
    const executor = createWebllmExecutor(createModelStore(runtime, {}), { grammar: true });
    await expect(executor.execute(PAYLOAD, new AbortController().signal)).resolves.toEqual({
      error: {
        code: "engine_unavailable",
        detail: "Cannot pass deleted object as a pointer of type GrammarMatcher",
      },
    });
    expect(runtime.load).toHaveBeenCalledTimes(2);
  });

  // T-408: web-llm compiles a kernel's pipeline the first time a call needs it
  // (createComputePipelineAsync). One that fails WebGPU validation stays invalid, and every
  // later call on that engine fails the same way -- in the version stage from part 9 on, and
  // the next job too, because the store kept the engine. These are the forms such a failure
  // takes once it reaches the executor through the worker.
  const GPU_FAILURES: [string, () => Error][] = [
    [
      "GPUPipelineError",
      () =>
        named(
          "GPUPipelineError",
          '[Invalid ShaderModule (unlabeled)] is invalid due to a previous error. - While validating compute stage ([Invalid ShaderModule (unlabeled)], entryPoint: "index_kernel").',
        ),
    ],
    [
      "the same, with its name folded into the message",
      () =>
        new Error(
          "GPUPipelineError: [Invalid ShaderModule (unlabeled)] is invalid due to a previous error.",
        ),
    ],
    ["GPUValidationError", () => named("GPUValidationError", "[Buffer] is invalid.")],
    ["GPUOutOfMemoryError", () => named("GPUOutOfMemoryError", "Out of memory.")],
    ["GPUInternalError", () => named("GPUInternalError", "Internal error.")],
    [
      "OperationError",
      () => named("OperationError", "Failed to execute 'mapAsync' on 'GPUBuffer'."),
    ],
    // D-576F-3: a lost device as Chrome 158 hands it over through the worker.
    ["a disposed object", () => new Error("The current Object has already been disposed")],
  ];

  for (const [form, failure] of GPU_FAILURES) {
    it(`drops an engine after ${form} and runs the part and the next job on a fresh one`, async () => {
      const dying = engineDyingAfter(1, failure);
      const fresh = engineAnswering({ choices: [{ message: { content: '{"fresh":true}' } }] });
      const engines = [dying, fresh];
      const runtime: WebllmRuntime = {
        load: vi.fn(async () => engines.shift() ?? fresh),
        isCached: vi.fn(async () => true),
        remove: vi.fn(async () => {}),
      };
      const executor = createWebllmExecutor(createModelStore(runtime, {}), { grammar: true });
      const parts = [];
      for (let part = 0; part < 3; part += 1) {
        parts.push(await executor.execute(PAYLOAD, new AbortController().signal));
      }
      expect(parts).toEqual([
        { content: '{"call":1}', finishReason: "stop" },
        { content: '{"fresh":true}', finishReason: "stop" },
        { content: '{"fresh":true}', finishReason: "stop" },
      ]);
      expect(dying.unload).toHaveBeenCalledTimes(1);
      expect(runtime.load).toHaveBeenCalledTimes(2);
    });
  }

  // T-576 (D-576F-3): Chrome 158 reports a device lost during a generation through the worker as
  // this, and the engine is as dead as after the forms above.
  const DISPOSED = () => new Error("The current Object has already been disposed");

  it("runs a retry after a disposed engine on a fresh one, not on the disposed one", async () => {
    // Both engines of the first ticket are lost; "Erneut versuchen" sends the next ticket.
    const fresh = engineAnswering({ choices: [{ message: { content: '{"fresh":true}' } }] });
    const engines = [engineDyingAfter(0, DISPOSED), engineDyingAfter(0, DISPOSED), fresh];
    const runtime: WebllmRuntime = {
      load: vi.fn(async () => engines.shift() ?? fresh),
      isCached: vi.fn(async () => true),
      remove: vi.fn(async () => {}),
    };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const executor = createWebllmExecutor(createModelStore(runtime, {}), { grammar: true });
    await expect(executor.execute(PAYLOAD, new AbortController().signal)).resolves.toEqual({
      error: { code: "engine_unavailable", detail: "The current Object has already been disposed" },
    });
    await expect(executor.execute(PAYLOAD, new AbortController().signal)).resolves.toEqual({
      content: '{"fresh":true}',
      finishReason: "stop",
    });
    expect(runtime.load).toHaveBeenCalledTimes(3);
  });

  // D-576F-4: a GPU that stops answering mid-generation (a stopped GPU process in D-576F-3)
  // leaves web-llm's call pending for good.
  it("ends a generation the GPU gives no answer to, and runs the next ticket on a fresh engine", async () => {
    vi.useFakeTimers();
    try {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const silent = engineAnswering(() => new Promise<WebllmCompletion>(() => {}));
      // Unloading on that GPU does not return either; the runtime ends it after its limit.
      silent.unload = vi.fn(() => new Promise<void>((resolve) => setTimeout(resolve, 5_000)));
      const fresh = engineAnswering({ choices: [{ message: { content: '{"fresh":true}' } }] });
      const engines = [silent, fresh];
      const runtime: WebllmRuntime = {
        load: vi.fn(async () => engines.shift() ?? fresh),
        isCached: vi.fn(async () => true),
        remove: vi.fn(async () => {}),
      };
      const gpu = createGpuWatch({ state: async () => "ready", hadAdapter: async () => true });
      const executor = createWebllmExecutor(createModelStore(runtime, {}), { grammar: true, gpu });
      const outcome = vi.fn();
      executor.execute(PAYLOAD, new AbortController().signal).then(outcome, outcome);
      await vi.advanceTimersByTimeAsync(ANSWERED_BY_MS - 1);
      expect(outcome).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toHaveBeenCalledExactlyOnceWith({
        error: { code: "engine_unavailable", detail: GPU_SILENT },
      });
      expect(silent.interruptGenerate).toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith("webllm: generation got no answer from the GPU");
      const next = executor.execute(PAYLOAD, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(runtime.load).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(next).resolves.toEqual({
        content: '{"fresh":true}',
        finishReason: "stop",
      });
      expect(runtime.load).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never runs a ticket queued behind a silent generation on that engine", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const silent = engineAnswering(() => new Promise<WebllmCompletion>(() => {}));
      const fresh = engineAnswering({ choices: [{ message: { content: '{"fresh":true}' } }] });
      const engines = [silent, fresh];
      const runtime: WebllmRuntime = {
        load: vi.fn(async () => engines.shift() ?? fresh),
        isCached: vi.fn(async () => true),
        remove: vi.fn(async () => {}),
      };
      const gpu = createGpuWatch({ state: async () => "ready", hadAdapter: async () => true });
      const executor = createWebllmExecutor(createModelStore(runtime, {}), { grammar: true, gpu });
      const first = vi.fn();
      const queued = vi.fn();
      executor.execute(PAYLOAD, new AbortController().signal).then(first, first);
      await vi.advanceTimersByTimeAsync(10_000);
      executor.execute(PAYLOAD, new AbortController().signal).then(queued, queued);
      await vi.advanceTimersByTimeAsync(ANSWERED_BY_MS - 9_000);
      expect(first).toHaveBeenCalledExactlyOnceWith({
        error: { code: "engine_unavailable", detail: GPU_SILENT },
      });
      expect(queued).toHaveBeenCalledExactlyOnceWith({
        content: '{"fresh":true}',
        finishReason: "stop",
      });
      expect(silent.chat.completions.create).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends a generation that fell silent before the server ends its ticket", () => {
    // The server keeps a ticket open PROGRESS_SECONDS = 150 after a sign of progress (tickets.py).
    expect(SILENCE_LIMIT_MS).toBeLessThan(150_000);
  });

  it("leaves no timer behind for a generation that answers in time", async () => {
    vi.useFakeTimers();
    try {
      const executor = executorFor(
        engineAnswering({ choices: [{ message: { content: '{"ok":true}' } }] }),
      );
      await expect(executor.execute(PAYLOAD, new AbortController().signal)).resolves.toMatchObject({
        content: '{"ok":true}',
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a GPU pipeline failure that a fresh engine repeats, without reloading on", async () => {
    const runtime: WebllmRuntime = {
      load: vi.fn(async () => engineDyingAfter(0, GPU_FAILURES[0][1])),
      isCached: vi.fn(async () => true),
      remove: vi.fn(async () => {}),
    };
    const executor = createWebllmExecutor(createModelStore(runtime, {}), { grammar: true });
    const result = await executor.execute(PAYLOAD, new AbortController().signal);
    expect(result).toMatchObject({ error: { code: "engine_unavailable" } });
    expect(runtime.load).toHaveBeenCalledTimes(2);
  });

  // T-408 r2 (F-408-1): web-llm compiles all kernels while it loads, so the GPUPipelineError of
  // the version stage came from the reload after an engine was dropped. The order of the logs:
  // engine dropped, the reload rejects on the GPU, a later load succeeds.
  function runtimeReloadingOnceOnTheGpu(first: WebllmEngine, failures = 1) {
    const fresh = engineAnswering({ choices: [{ message: { content: '{"fresh":true}' } }] });
    let loads = 0;
    const runtime: WebllmRuntime = {
      load: vi.fn(async () => {
        loads += 1;
        if (loads === 1) return first;
        if (loads <= 1 + failures) throw GPU_FAILURES[1][1]();
        return fresh;
      }),
      isCached: vi.fn(async () => true),
      remove: vi.fn(async () => {}),
    };
    return runtime;
  }

  it("loads once more when the reload after a dropped engine fails on the GPU", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const runtime = runtimeReloadingOnceOnTheGpu(engineDyingAfter(0));
    const executor = createWebllmExecutor(createModelStore(runtime, {}), {
      grammar: true,
      reloadPauseMs: 0,
    });
    await expect(executor.execute(PAYLOAD, new AbortController().signal)).resolves.toEqual({
      content: '{"fresh":true}',
      finishReason: "stop",
    });
    expect(runtime.load).toHaveBeenCalledTimes(3);
    // Why the engine went and why the load failed are in the console for the next run.
    const lines = warn.mock.calls.map((call) => call.join(" "));
    expect(
      lines.some((line) => line.includes("engine dropped") && line.includes("BindingError")),
    ).toBe(true);
    expect(
      lines.some((line) => line.includes("load failed") && line.includes("GPUPipelineError")),
    ).toBe(true);
  });

  it("loads once more when the next ticket's reload after a context overflow fails on the GPU", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const overflowing = engineAnswering(async () => {
      throw named("ContextWindowSizeExceededError", "Prompt tokens exceed context window size");
    });
    const runtime = runtimeReloadingOnceOnTheGpu(overflowing);
    const executor = createWebllmExecutor(createModelStore(runtime, {}), {
      grammar: true,
      reloadPauseMs: 0,
    });
    await expect(executor.execute(PAYLOAD, new AbortController().signal)).resolves.toMatchObject({
      error: { code: "context_too_large" },
    });
    await expect(executor.execute(PAYLOAD, new AbortController().signal)).resolves.toEqual({
      content: '{"fresh":true}',
      finishReason: "stop",
    });
    expect(runtime.load).toHaveBeenCalledTimes(3);
  });

  it("reports a load that fails on the GPU twice instead of loading on", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const runtime = runtimeReloadingOnceOnTheGpu(engineDyingAfter(0), Number.POSITIVE_INFINITY);
    const executor = createWebllmExecutor(createModelStore(runtime, {}), {
      grammar: true,
      reloadPauseMs: 0,
    });
    await expect(executor.execute(PAYLOAD, new AbortController().signal)).resolves.toMatchObject({
      error: { code: "engine_unavailable", detail: expect.stringContaining("GPUPipelineError") },
    });
    // The first load, the reload after the drop, and its one repetition.
    expect(runtime.load).toHaveBeenCalledTimes(3);
  });

  // T-411 (F-408-2): an abort that is already past fires no event any more, so it has to be read
  // from the signal. These run with the pause of the product, on a faked clock.
  it.each([
    ["the product's pause", undefined],
    ["no pause", 0],
  ])(
    "neither waits nor loads again after an abort during a load that fails (%s)",
    async (_, reloadPauseMs) => {
      vi.useFakeTimers();
      try {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const controller = new AbortController();
        const load = vi.fn<WebllmRuntime["load"]>(async () => {
          controller.abort();
          throw GPU_FAILURES[0][1]();
        });
        const runtime = { load, isCached: async () => true, remove: async () => {} };
        const executor = createWebllmExecutor(createModelStore(runtime, {}), {
          grammar: true,
          reloadPauseMs,
        });
        const outcome = vi.fn();
        executor.execute(PAYLOAD, controller.signal).then(outcome, outcome);
        // Microtasks only: not a millisecond passes.
        await vi.advanceTimersByTimeAsync(0);
        expect(outcome).toHaveBeenCalledExactlyOnceWith(controller.signal.reason);
        expect(vi.getTimerCount()).toBe(0);
        expect(load).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("ends the pause on an abort and does not load again", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const controller = new AbortController();
      const load = vi.fn<WebllmRuntime["load"]>().mockRejectedValue(GPU_FAILURES[0][1]());
      const runtime = { load, isCached: async () => true, remove: async () => {} };
      const executor = createWebllmExecutor(createModelStore(runtime, {}), { grammar: true });
      const outcome = vi.fn();
      executor.execute(PAYLOAD, controller.signal).then(outcome, outcome);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(outcome).not.toHaveBeenCalled();
      controller.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(outcome).toHaveBeenCalledExactlyOnceWith(controller.signal.reason);
      expect(vi.getTimerCount()).toBe(0);
      expect(load).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not load a fresh engine after an abort while the broken one is dropped", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const controller = new AbortController();
    const dying = engineDyingAfter(0);
    dying.unload = vi.fn(async () => controller.abort());
    const load = vi.fn<WebllmRuntime["load"]>(async () => dying);
    const runtime = { load, isCached: async () => true, remove: async () => {} };
    const executor = createWebllmExecutor(createModelStore(runtime, {}), { grammar: true });
    await expect(executor.execute(PAYLOAD, controller.signal)).rejects.toThrow("aborted");
    expect(dying.unload).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledTimes(1);
  });

  // T-433: after a driver reset the browser has no GPU for some seconds. The forms web-llm and
  // tvmjs give that while a load runs, with the name of the class folded in as the worker does.
  const GPU_GONE: [string, () => unknown][] = [
    [
      "no adapter (tvmjs)",
      () => new Error("Unable to find a compatible GPU. This issue might be because ..."),
    ],
    ["WebGPUNotAvailableError", () => named("WebGPUNotAvailableError", "x")],
    ["WebGPUNotFoundError", () => named("WebGPUNotFoundError", "x")],
    ["its name folded into the message", () => new Error("WebGPUNotFoundError: x")],
    ["ShaderF16SupportError", () => named("ShaderF16SupportError", "x")],
    ["FeatureSupportError", () => named("FeatureSupportError", "x")],
    [
      "lesser limits (tvmjs)",
      () =>
        new Error("Cannot initialize runtime because of requested maxBufferSize exceeds limit."),
    ],
    ["a device lost while loading", () => "Engine.unload() is called."],
    [
      "WebGPU's absence in words",
      () => new Error("WebGPU is not supported in your current environment, but it is necessary"),
    ],
    ["WebGPU not found in words", () => new Error("Cannot find WebGPU in the environment")],
    [
      "a missing extension in words",
      () => new Error("This model requires WebGPU extension shader-f16, which is not enabled"),
    ],
    [
      "a missing feature in words",
      () => new Error("This model requires feature subgroups, which is not yet supported"),
    ],
  ];
  /** A GPU watch over a scripted browser: `missing` until `backAt` ms have passed. */
  function watching(
    backAt: number,
    first = true,
    away: GpuState = "missing",
    onWaiting: (waiting: boolean, again: boolean) => void = () => {},
  ) {
    const since = performance.now();
    const state = vi.fn<() => Promise<GpuState>>(async () =>
      performance.now() - since >= backAt ? "ready" : away,
    );
    return { gpu: createGpuWatch({ state, hadAdapter: async () => first, onWaiting }), state };
  }

  type Run = {
    load: ReturnType<typeof vi.fn<WebllmRuntime["load"]>>;
    state: ReturnType<typeof vi.fn<() => Promise<GpuState>>>;
    store: ModelStore;
    outcome: ReturnType<typeof vi.fn>;
    controller: AbortController;
    execute: (signal?: AbortSignal) => Promise<unknown>;
  };

  /** One ticket on a faked clock; its first engine is lost after `generated` ms. */
  async function afterAReset(
    {
      backAt = 0,
      generated = 0,
      failures = [] as unknown[],
      away = "missing" as GpuState,
      limits = undefined as { answerBySeconds: number } | undefined,
    },
    check: (run: Run) => Promise<void>,
  ) {
    vi.useFakeTimers();
    try {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const fresh = engineAnswering({ choices: [{ message: { content: '{"fresh":true}' } }] });
      const load = vi.fn<WebllmRuntime["load"]>().mockResolvedValue(fresh);
      const lost = engineAnswering(async () => {
        if (generated) await new Promise((resolve) => setTimeout(resolve, generated));
        throw new Error("The device was lost.");
      });
      load.mockResolvedValueOnce(lost);
      for (const failure of failures) load.mockRejectedValueOnce(failure);
      const runtime = { load, isCached: async () => true, remove: async () => {} };
      const store = createModelStore(runtime, {});
      const { gpu, state } = watching(backAt, true, away, (waiting, again) =>
        store.setWaiting(waiting, again),
      );
      const executor = createWebllmExecutor(store, { grammar: true, gpu });
      const controller = new AbortController();
      const outcome = vi.fn();
      const execute = (signal = new AbortController().signal) =>
        executor.execute(PAYLOAD, signal, limits);
      execute(controller.signal).then(outcome, outcome);
      await vi.advanceTimersByTimeAsync(generated);
      await check({ load, state, store, outcome, controller, execute });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  }
  const FRESH = { content: '{"fresh":true}', finishReason: "stop" };

  it("does not load before the browser has a GPU again, and then answers", async () => {
    await afterAReset({ backAt: 120_000 }, async ({ load, outcome }) => {
      await vi.advanceTimersByTimeAsync(119_000);
      expect(load).toHaveBeenCalledTimes(1);
      expect(outcome).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(outcome).toHaveBeenCalledExactlyOnceWith(FRESH);
      expect(load).toHaveBeenCalledTimes(2);
    });
  });

  it("asks every three seconds at first and every five after that", async () => {
    await afterAReset({ backAt: 30_000 }, async ({ state, outcome }) => {
      await vi.advanceTimersByTimeAsync(14_999);
      expect(state).toHaveBeenCalledTimes(5);
      await vi.advanceTimersByTimeAsync(15_001);
      expect(state).toHaveBeenCalledTimes(9);
      expect(outcome).toHaveBeenCalledExactlyOnceWith(FRESH);
    });
  });

  it("gives up once the GPU has been away for the longest refusal, also for later tickets", async () => {
    await afterAReset({ backAt: Infinity }, async ({ load, outcome, execute }) => {
      await vi.advanceTimersByTimeAsync(124_999);
      expect(outcome).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(5_001);
      expect(outcome).toHaveBeenCalledExactlyOnceWith({
        error: { code: "engine_unavailable", detail: expect.stringContaining("GPU") },
      });
      // The time is used up together: the next ticket asks once and is answered.
      await expect(execute()).resolves.toMatchObject({ error: { code: "engine_unavailable" } });
      expect(load).toHaveBeenCalledTimes(1);
    });
  });

  it("answers a ticket that can no longer make it, and the next one goes on waiting", async () => {
    // Lost 100 s into the ticket: a load may begin until 150 s, the GPU is back 90 s later.
    await afterAReset(
      { backAt: 190_000, generated: 100_000 },
      async ({ load, outcome, execute }) => {
        await vi.advanceTimersByTimeAsync(50_000);
        expect(outcome).toHaveBeenCalledExactlyOnceWith({
          error: { code: "engine_unavailable", detail: expect.any(String) },
        });
        const next = execute();
        await vi.advanceTimersByTimeAsync(45_000);
        await expect(next).resolves.toEqual(FRESH);
        expect(load).toHaveBeenCalledTimes(2);
      },
    );
  });

  it("counts every absence on its own", async () => {
    // The GPU was back in between, so a second reset is waited out in full.
    const gone = [true];
    vi.useFakeTimers();
    try {
      const gpu = createGpuWatch({
        state: async () => (gone[0] ? "missing" : "ready"),
        hadAdapter: async () => true,
      });
      const signal = new AbortController().signal;
      for (let round = 0; round < 2; round += 1) {
        gone[0] = true;
        const back = gpu.back(signal, Number.POSITIVE_INFINITY);
        await vi.advanceTimersByTimeAsync(110_000);
        gone[0] = false;
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(back).resolves.toBe("returned");
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits in full after an engine ran, though nobody saw the GPU come back", async () => {
    // The first load fails and the wait runs out, so no engine was ever dropped. The next ticket
    // loads without asking, and only later its engine is really lost.
    vi.useFakeTimers();
    try {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      let here: GpuState = "missing";
      const fresh = engineAnswering({ choices: [{ message: { content: '{"fresh":true}' } }] });
      const load = vi.fn<WebllmRuntime["load"]>().mockResolvedValue(fresh);
      load.mockRejectedValueOnce(GPU_GONE[0][1]());
      load.mockResolvedValueOnce(engineDyingAfter(1, () => new Error("The device was lost.")));
      const gpu = createGpuWatch({ state: async () => here, hadAdapter: async () => true });
      const runtime = { load, isCached: async () => true, remove: async () => {} };
      const executor = createWebllmExecutor(createModelStore(runtime, {}), { grammar: true, gpu });
      const ticket = () => executor.execute(PAYLOAD, new AbortController().signal);
      const first = ticket();
      await vi.advanceTimersByTimeAsync(130_000);
      await expect(first).resolves.toMatchObject({ error: { code: "engine_unavailable" } });
      await expect(ticket()).resolves.toMatchObject({ content: '{"call":1}' });
      const lost = ticket();
      await vi.advanceTimersByTimeAsync(60_000);
      here = "ready";
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(lost).resolves.toEqual(FRESH);
      expect(load).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("tells the store while it waits, once for all tickets, and that it ended", async () => {
    vi.useFakeTimers();
    try {
      const told: boolean[] = [];
      const watch = createGpuWatch({
        state: async () => (performance.now() >= until ? "ready" : "missing"),
        hadAdapter: async () => true,
        onWaiting: (waiting) => told.push(waiting),
      });
      const until = performance.now() + 20_000;
      const signal = new AbortController().signal;
      const both = [watch.back(signal, Infinity), watch.back(signal, Infinity)];
      await vi.advanceTimersByTimeAsync(10_000);
      expect(told).toEqual([true]);
      await vi.advanceTimersByTimeAsync(20_000);
      await Promise.all(both);
      expect(told).toEqual([true, false]);
      // Nothing to wait for, nothing to tell.
      await watch.back(signal, Infinity);
      expect(told).toEqual([true, false]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks a later ticket's wait in the same absence, and a new absence not", async () => {
    vi.useFakeTimers();
    try {
      let here: GpuState = "missing";
      const told: [boolean, boolean][] = [];
      const gpu = createGpuWatch({
        state: async () => here,
        hadAdapter: async () => true,
        onWaiting: (waiting, again) => told.push([waiting, again]),
      });
      const signal = new AbortController().signal;
      for (let ticket = 0; ticket < 2; ticket += 1) {
        const back = gpu.back(signal, performance.now() + 20_000);
        await vi.advanceTimersByTimeAsync(20_000);
        await expect(back).resolves.toBe("gone");
      }
      expect(told.filter(([waiting]) => waiting)).toEqual([
        [true, false],
        [true, true],
      ]);
      here = "ready";
      await gpu.back(signal, Number.POSITIVE_INFINITY);
      here = "missing";
      const back = gpu.back(signal, Number.POSITIVE_INFINITY);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(told.at(-1)).toEqual([true, false]);
      here = "ready";
      await vi.advanceTimersByTimeAsync(3_000);
      await back;
    } finally {
      vi.useRealTimers();
    }
  });

  // T-576: a question about the GPU that the browser never answers must not hold the wait.
  it("ends the wait with its reason when the browser never answers about the GPU", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const lost = engineAnswering(async () => {
        throw new Error("The device was lost.");
      });
      const load = vi.fn<WebllmRuntime["load"]>().mockResolvedValueOnce(lost);
      const store = createModelStore(
        { load, isCached: async () => true, remove: async () => {} },
        {},
      );
      // The GPU is missing once; after that the browser never answers (the endless wait of T-576).
      const asked = vi
        .fn<() => Promise<GpuState>>(() => new Promise<GpuState>(() => {}))
        .mockResolvedValueOnce("missing");
      const gpu = createGpuWatch({
        state: asked,
        hadAdapter: () => new Promise<boolean>(() => {}),
        onWaiting: (waiting, again) => store.setWaiting(waiting, again),
      });
      const executor = createWebllmExecutor(store, { grammar: true, gpu });
      const outcome = vi.fn();
      executor.execute(PAYLOAD, new AbortController().signal).then(outcome, outcome);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(store.getState()).toEqual({ phase: "waiting", again: false });
      expect(outcome).not.toHaveBeenCalled();
      // The wait's bound, plus the two questions of its last round (GPU state, earlier adapter).
      await vi.advanceTimersByTimeAsync(GPU_RETURN_LIMIT_MS + 2 * ASK_LIMIT_MS - 30_000);
      expect(outcome).toHaveBeenCalledExactlyOnceWith({
        error: { code: "engine_unavailable", detail: GPU_NO_ANSWER },
      });
      expect(store.getState().phase).not.toBe("waiting");
      expect(asked.mock.calls.length).toBeGreaterThan(1);
      expect(load).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops an unanswered question about the GPU on an abort", async () => {
    const controller = new AbortController();
    const gpu = createGpuWatch({
      state: () => new Promise<GpuState>(() => {}),
      hadAdapter: async () => true,
    });
    const back = gpu.back(controller.signal, Number.POSITIVE_INFINITY);
    controller.abort();
    await expect(back).rejects.toBe(controller.signal.reason);
  });

  // F-576 round 1: every branch of the bounded wait.
  describe("the bounded GPU questions", () => {
    const never = <T>() => new Promise<T>(() => {});
    const answerAfter = <T>(ms: number, answer: T) =>
      new Promise<T>((resolve) => setTimeout(() => resolve(answer), ms));

    /** One ticket whose first engine is lost, or whose first load fails, on a faked clock. */
    async function afterALoss(
      gpu: { state: () => Promise<GpuState>; hadAdapter?: () => Promise<boolean> },
      check: (run: {
        outcome: ReturnType<typeof vi.fn>;
        load: ReturnType<typeof vi.fn<WebllmRuntime["load"]>>;
      }) => Promise<void>,
      { loadFails = false, limits = undefined as { answerBySeconds: number } | undefined } = {},
    ) {
      vi.useFakeTimers();
      try {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const fresh = engineAnswering({ choices: [{ message: { content: '{"fresh":true}' } }] });
        const load = vi.fn<WebllmRuntime["load"]>().mockResolvedValue(fresh);
        if (loadFails) load.mockRejectedValueOnce(new Error("Failed to fetch"));
        else
          load.mockResolvedValueOnce(
            engineAnswering(async () => {
              throw new Error("The device was lost.");
            }),
          );
        const store = createModelStore(
          { load, isCached: async () => true, remove: async () => {} },
          {},
        );
        const watch = createGpuWatch({
          state: gpu.state,
          hadAdapter: gpu.hadAdapter ?? (async () => true),
          onWaiting: (waiting, again) => store.setWaiting(waiting, again),
        });
        const executor = createWebllmExecutor(store, { grammar: true, gpu: watch });
        const outcome = vi.fn();
        executor.execute(PAYLOAD, new AbortController().signal, limits).then(outcome, outcome);
        await check({ outcome, load });
        expect(store.getState().phase).not.toBe("waiting");
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    }

    /** `back()` of a watch that never saw a GPU, on a faked clock: its result and when it came. */
    async function backOf(
      gpu: { state: () => Promise<GpuState>; hadAdapter: () => Promise<boolean> },
      latest = Number.POSITIVE_INFINITY,
    ) {
      const watch = createGpuWatch(gpu);
      const start = performance.now();
      let ended: { result: string; at: number } | undefined;
      watch.back(new AbortController().signal, start + latest).then((result) => {
        ended = { result, at: performance.now() - start };
      });
      await vi.advanceTimersByTimeAsync(GPU_RETURN_LIMIT_MS + 2 * ASK_LIMIT_MS);
      return ended;
    }

    async function onFakeTime(check: () => Promise<void>) {
      vi.useFakeTimers();
      try {
        await check();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    }

    it("takes an answer that comes after the limit, and loads (F-576-3)", async () => {
      const state = vi.fn(() => answerAfter<GpuState>(12_000, "ready"));
      await afterALoss({ state }, async ({ outcome, load }) => {
        await vi.advanceTimersByTimeAsync(14_000);
        expect(outcome).toHaveBeenCalledExactlyOnceWith({
          content: '{"fresh":true}',
          finishReason: "stop",
        });
        expect(load).toHaveBeenCalledTimes(2);
        // Round 2 at 13 s asked anew, but took the first question's answer, there since 12 s.
        expect(state).toHaveBeenCalledTimes(2);
        // The second question's own answer, at 25 s, is no longer read.
        await vi.advanceTimersByTimeAsync(12_000);
      });
    });

    it("bounds the earlier-adapter question as well, both questions of a round (F-576-2)", async () => {
      await onFakeTime(async () => {
        const ended = await backOf({ state: never, hadAdapter: never });
        expect(ended?.result).toBe("silent");
        expect(ended?.at).toBeGreaterThan(GPU_RETURN_LIMIT_MS);
        expect(ended?.at).toBeLessThanOrEqual(GPU_RETURN_LIMIT_MS + 2 * ASK_LIMIT_MS);
      });
    });

    it("names the silence when only the earlier-adapter question goes unanswered", async () => {
      await onFakeTime(async () => {
        const ended = await backOf({ state: async () => "missing", hadAdapter: never });
        expect(ended?.result).toBe("silent");
      });
    });

    it("gives up with the silence after a failed load, too", async () => {
      await afterALoss(
        { state: never },
        async ({ outcome, load }) => {
          await vi.advanceTimersByTimeAsync(GPU_RETURN_LIMIT_MS + 2 * ASK_LIMIT_MS);
          expect(outcome).toHaveBeenCalledExactlyOnceWith({
            error: { code: "engine_unavailable", detail: GPU_NO_ANSWER },
          });
          expect(load).toHaveBeenCalledTimes(1);
        },
        { loadFails: true },
      );
    });

    it("counts the absence from the question, so a slow first answer adds no time", async () => {
      await onFakeTime(async () => {
        let asked = 0;
        const state = () =>
          asked++ === 0
            ? answerAfter<GpuState>(9_000, "missing")
            : Promise.resolve<GpuState>("missing");
        const ended = await backOf({ state, hadAdapter: async () => true });
        expect(ended).toEqual({ result: "gone", at: GPU_RETURN_LIMIT_MS });
      });
    });

    it("names the GPU, not the silence, when a late question is answered after all", async () => {
      let asked = 0;
      const state = () =>
        asked++ === 0
          ? answerAfter<GpuState>(12_000, "missing")
          : Promise.resolve<GpuState>("missing");
      await afterALoss({ state }, async ({ outcome }) => {
        await vi.advanceTimersByTimeAsync(GPU_RETURN_LIMIT_MS + 2 * ASK_LIMIT_MS);
        expect(outcome).toHaveBeenCalledExactlyOnceWith({
          error: { code: "engine_unavailable", detail: GPU_NOT_BACK },
        });
      });
    });

    it("names the silence when the ticket's time ends the wait", async () => {
      // 200 s granted leave 50 s for the wait (see "takes the time to wait from the ticket").
      await afterALoss(
        { state: never },
        async ({ outcome }) => {
          await vi.advanceTimersByTimeAsync(49_000);
          expect(outcome).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(2 * ASK_LIMIT_MS);
          expect(outcome).toHaveBeenCalledExactlyOnceWith({
            error: { code: "engine_unavailable", detail: GPU_NO_ANSWER },
          });
        },
        { limits: { answerBySeconds: 200 } },
      );
    });

    it("leaves no timer behind for a question that throws at once", async () => {
      await onFakeTime(async () => {
        const watch = createGpuWatch({
          state: async () => "missing",
          hadAdapter: () => {
            throw new Error("no navigator.gpu");
          },
        });
        await expect(
          watch.back(new AbortController().signal, Number.POSITIVE_INFINITY),
        ).rejects.toThrow("no navigator.gpu");
      });
    });

    /** Answers by the time since the first question: one function per question, in turn. */
    function questions(...answers: ((since: number) => Promise<GpuState>)[]) {
      let start: number | undefined;
      let asked = 0;
      return vi.fn(() => {
        start ??= performance.now();
        const since = performance.now() - start;
        const answer = answers[Math.min(asked, answers.length - 1)];
        asked += 1;
        return answer(since);
      });
    }
    const backAt =
      (ms: number, delay = 0) =>
      (since: number) =>
        answerAfter<GpuState>(delay, since + delay >= ms ? "ready" : "missing");
    const FRESH_ANSWER = { content: '{"fresh":true}', finishReason: "stop" };

    it("is not held by a question that is lost for good (F-576-4)", async () => {
      // The first question never settles; the GPU is back 30 s into the wait.
      const state = questions(never, backAt(30_000));
      await afterALoss({ state }, async ({ outcome }) => {
        await vi.advanceTimersByTimeAsync(30_000);
        expect(outcome).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(2_000);
        expect(outcome).toHaveBeenCalledExactlyOnceWith(FRESH_ANSWER);
        expect(state.mock.calls.length).toBeGreaterThan(1);
      });
    });

    it("lets an old question's late answer change nothing once a newer one was answered", async () => {
      // The first answers "ready" at 20 s, after the second said "missing" at 14 s.
      const state = questions(
        () => answerAfter<GpuState>(20_000, "ready"),
        () => answerAfter<GpuState>(1_000, "missing"),
      );
      await afterALoss({ state }, async ({ outcome }) => {
        await vi.advanceTimersByTimeAsync(GPU_RETURN_LIMIT_MS + 2 * ASK_LIMIT_MS);
        expect(outcome).toHaveBeenCalledExactlyOnceWith({
          error: { code: "engine_unavailable", detail: GPU_NOT_BACK },
        });
      });
    });

    it("reads each answer once: a GPU back at 30 s, answering in 1 s, loads at 35 s", async () => {
      // Rounds ask at 0, 4, 8, 12, 16, 22, 28 and 34 s; the one at 34 s hears "ready" at 35 s.
      // An answer read again would end each round at once, and the load would come at 36 s.
      const state = questions(backAt(30_000, 1_000));
      await afterALoss({ state }, async ({ outcome }) => {
        await vi.advanceTimersByTimeAsync(34_999);
        expect(outcome).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(outcome).toHaveBeenCalledExactlyOnceWith(FRESH_ANSWER);
      });
    });

    it("takes the newest answer when several came in during a pause", async () => {
      // The first says "missing" at 12 s, in the pause; the second, at 13 s, "ready" at once.
      const state = questions(
        () => answerAfter<GpuState>(12_000, "missing"),
        async () => "ready",
      );
      await afterALoss({ state }, async ({ outcome }) => {
        await vi.advanceTimersByTimeAsync(14_000);
        expect(outcome).toHaveBeenCalledExactlyOnceWith(FRESH_ANSWER);
      });
    });

    // Rounds ask at 0, 13, 28 and 43 s, so the first question is the oldest of three from 28 s
    // and leaves the race at 43 s.
    it.each([
      [30_000, "still read as the oldest of three", FRESH_ANSWER],
      [
        45_000,
        "no longer read once a fourth was asked",
        { error: { code: "engine_unavailable", detail: GPU_NO_ANSWER } },
      ],
    ])(
      `keeps ${OPEN_QUESTIONS} unanswered questions in the race: an answer at %i ms is %s`,
      async (at, _, expected) => {
        const state = questions(() => answerAfter<GpuState>(at, "ready"), never);
        await afterALoss({ state }, async ({ outcome }) => {
          await vi.advanceTimersByTimeAsync(GPU_RETURN_LIMIT_MS + 2 * ASK_LIMIT_MS);
          expect(outcome).toHaveBeenCalledExactlyOnceWith(expected);
        });
      },
    );

    it("stops an unanswered earlier-adapter question on an abort (F-576s3-1)", async () => {
      await onFakeTime(async () => {
        const controller = new AbortController();
        const watch = createGpuWatch({ state: async () => "missing", hadAdapter: never });
        const back = watch.back(controller.signal, Number.POSITIVE_INFINITY);
        const ended = vi.fn();
        back.then(ended, ended);
        await vi.advanceTimersByTimeAsync(3_000);
        controller.abort();
        await vi.advanceTimersByTimeAsync(0);
        expect(ended).toHaveBeenCalledExactlyOnceWith(controller.signal.reason);
      });
    });
  });

  it("shows the wait in the store and ends it on an abort", async () => {
    await afterAReset({ backAt: Infinity }, async ({ store, controller, outcome }) => {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(store.getState()).toEqual({ phase: "waiting", again: false });
      controller.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(outcome).toHaveBeenCalledExactlyOnceWith(controller.signal.reason);
      expect(store.getState()).toEqual({ phase: "cached", quiet: true });
    });
  });

  it.each([
    [300, 150],
    // After a resume the server grants less (T-421): the time of the part that is left.
    [200, 50],
    [600, 130],
    [120, 0],
  ])(
    "takes the time to wait from the ticket: %i s granted, %i s waited",
    async (granted, waited) => {
      await afterAReset(
        { backAt: Infinity, limits: { answerBySeconds: granted } },
        async ({ outcome }) => {
          await vi.advanceTimersByTimeAsync(Math.max(0, Math.min(waited, 130) * 1000 - 5_001));
          if (waited) expect(outcome).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(10_000);
          expect(outcome).toHaveBeenCalledExactlyOnceWith({
            error: { code: "engine_unavailable", detail: "the GPU has not come back yet" },
          });
        },
      );
    },
  );

  it("never runs a queued ticket on an engine another one found broken", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let fail: (error: Error) => void = () => {};
    const broken = engineAnswering(
      () => new Promise<WebllmCompletion>((_, reject) => (fail = reject)),
    );
    const fresh = engineAnswering({ choices: [{ message: { content: '{"fresh":true}' } }] });
    const load = vi.fn<WebllmRuntime["load"]>().mockResolvedValue(fresh);
    load.mockResolvedValueOnce(broken);
    const runtime = { load, isCached: async () => true, remove: async () => {} };
    const executor = createWebllmExecutor(createModelStore(runtime, {}), { grammar: true });
    const signal = new AbortController().signal;
    const both = [executor.execute(PAYLOAD, signal), executor.execute(PAYLOAD, signal)];
    await vi.waitFor(() => expect(broken.chat.completions.create).toHaveBeenCalledTimes(1));
    fail(named("BindingError", "deleted object"));
    await expect(Promise.all(both)).resolves.toEqual([FRESH, FRESH]);
    expect(broken.chat.completions.create).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("starts no load after a pause that came back too late, and the next ticket loads at once", async () => {
    // A hidden page: the five seconds asked for take sixty.
    await afterAReset(
      { backAt: 30_000, limits: { answerBySeconds: 200 } },
      async ({ load, outcome, execute }) => {
        const timer = globalThis.setTimeout;
        const late = vi
          .spyOn(globalThis, "setTimeout")
          .mockImplementation(((run: () => void, ms?: number) =>
            timer(run, ms === 5_000 ? 60_000 : ms)) as never);
        await vi.advanceTimersByTimeAsync(80_000);
        late.mockRestore();
        expect(outcome).toHaveBeenCalledExactlyOnceWith({
          error: { code: "engine_unavailable", detail: "the GPU has not come back yet" },
        });
        expect(load).toHaveBeenCalledTimes(1);
        await expect(execute()).resolves.toEqual(FRESH);
      },
    );
  });

  it("stops waiting on an abort and neither asks nor loads again", async () => {
    await afterAReset({ backAt: Infinity }, async ({ load, state, outcome, controller }) => {
      await vi.advanceTimersByTimeAsync(20_000);
      const asked = state.mock.calls.length;
      controller.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(outcome).toHaveBeenCalledExactlyOnceWith(controller.signal.reason);
      await vi.advanceTimersByTimeAsync(200_000);
      expect(state).toHaveBeenCalledTimes(asked);
      expect(load).toHaveBeenCalledTimes(1);
    });
  });

  it("notices an abort while the browser is being asked", async () => {
    const controller = new AbortController();
    const gpu = createGpuWatch({
      state: async () => {
        controller.abort();
        return "ready";
      },
    });
    await expect(gpu.back(controller.signal, Number.POSITIVE_INFINITY)).rejects.toBe(
      controller.signal.reason,
    );
  });

  it("gives up at once on a software adapter", async () => {
    await afterAReset({ backAt: Infinity, away: "software" }, async ({ load, outcome }) => {
      expect(outcome).toHaveBeenCalledExactlyOnceWith({
        error: { code: "engine_unavailable", detail: expect.any(String) },
      });
      expect(load).toHaveBeenCalledTimes(1);
    });
  });

  it.each(GPU_GONE)("loads once more when the GPU is there again: %s", async (_, failure) => {
    await afterAReset({ failures: [failure()] }, async ({ load, outcome }) => {
      await vi.advanceTimersByTimeAsync(2_999);
      expect(load).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toHaveBeenCalledExactlyOnceWith(FRESH);
      expect(load).toHaveBeenCalledTimes(3);
    });
  });

  it("waits for a GPU lost during the second load, and loads only once it is back", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const fresh = engineAnswering({ choices: [{ message: { content: '{"fresh":true}' } }] });
      let here: GpuState = "ready";
      const load = vi.fn<WebllmRuntime["load"]>().mockResolvedValue(fresh);
      load.mockResolvedValueOnce(engineDyingAfter(0)).mockImplementationOnce(async () => {
        here = "missing";
        throw "Engine.unload() is called.";
      });
      const gpu = createGpuWatch({ state: async () => here, hadAdapter: async () => true });
      const runtime = { load, isCached: async () => true, remove: async () => {} };
      const executor = createWebllmExecutor(createModelStore(runtime, {}), { grammar: true, gpu });
      const answer = executor.execute(PAYLOAD, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(40_000);
      expect(load).toHaveBeenCalledTimes(2);
      here = "ready";
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(answer).resolves.toEqual(FRESH);
      expect(load).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not load on when a GPU lost during the second load stays away", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      let here: GpuState = "ready";
      const load = vi.fn<WebllmRuntime["load"]>().mockImplementation(async () => {
        here = "missing";
        throw "Engine.unload() is called.";
      });
      load.mockResolvedValueOnce(engineDyingAfter(0));
      const gpu = createGpuWatch({ state: async () => here, hadAdapter: async () => true });
      const runtime = { load, isCached: async () => true, remove: async () => {} };
      const executor = createWebllmExecutor(createModelStore(runtime, {}), { grammar: true, gpu });
      const answer = executor.execute(PAYLOAD, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(300_000);
      await expect(answer).resolves.toMatchObject({
        error: { code: "engine_unavailable", detail: "the GPU has not come back yet" },
      });
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a load that fails twice, however the GPU comes and goes", async () => {
    const gone = GPU_GONE[0][1];
    await afterAReset({ failures: [gone(), gone()] }, async ({ load, outcome }) => {
      await vi.advanceTimersByTimeAsync(300_000);
      expect(outcome).toHaveBeenCalledExactlyOnceWith({
        error: { code: "engine_unavailable", detail: expect.stringContaining("compatible GPU") },
      });
      expect(load).toHaveBeenCalledTimes(3);
    });
  });

  it("waits out a first load that loses the GPU this page had", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const fresh = engineAnswering({ choices: [{ message: { content: "{}" } }] });
      const load = vi.fn<WebllmRuntime["load"]>().mockResolvedValue(fresh);
      load.mockRejectedValueOnce(GPU_GONE[0][1]());
      const runtime = { load, isCached: async () => true, remove: async () => {} };
      const { gpu } = watching(60_000, true);
      const executor = createWebllmExecutor(createModelStore(runtime, {}), { grammar: true, gpu });
      const answer = executor.execute(PAYLOAD, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(answer).resolves.toMatchObject({ content: "{}" });
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(GPU_GONE)("reports at once where there never was a GPU: %s", async (_, failure) => {
    for (const away of ["missing", "none", "software"] as GpuState[]) {
      vi.useFakeTimers();
      try {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const load = vi.fn<WebllmRuntime["load"]>().mockRejectedValue(failure());
        const runtime = { load, isCached: async () => true, remove: async () => {} };
        const { gpu } = watching(Infinity, false, away);
        const executor = createWebllmExecutor(createModelStore(runtime, {}), {
          grammar: true,
          gpu,
        });
        const outcome = vi.fn();
        executor.execute(PAYLOAD, new AbortController().signal).then(outcome, outcome);
        await vi.advanceTimersByTimeAsync(0);
        expect(outcome).toHaveBeenCalledExactlyOnceWith({
          error: { code: "engine_unavailable", detail: expect.any(String) },
        });
        expect(load).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it("does not repeat a load that failed for another reason even after a drop", async () => {
    await afterAReset({ failures: [new Error("Failed to fetch")] }, async ({ load, outcome }) => {
      expect(outcome).toHaveBeenCalledExactlyOnceWith({
        error: { code: "engine_unavailable", detail: "Failed to fetch" },
      });
      expect(load).toHaveBeenCalledTimes(2);
    });
  });

  it("asks nothing while an engine is loaded", async () => {
    await afterAReset({}, async ({ state, outcome, execute }) => {
      expect(outcome).toHaveBeenCalledExactlyOnceWith(FRESH);
      const asked = state.mock.calls.length;
      await execute();
      expect(state).toHaveBeenCalledTimes(asked);
    });
  });

  it("does not repeat a load that failed for another reason than the GPU", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const load = vi.fn<WebllmRuntime["load"]>().mockRejectedValue(new Error("Failed to fetch"));
    const runtime: WebllmRuntime = {
      load,
      isCached: vi.fn(async () => true),
      remove: vi.fn(async () => {}),
    };
    const executor = createWebllmExecutor(createModelStore(runtime, {}), {
      grammar: true,
      reloadPauseMs: 0,
    });
    await expect(executor.execute(PAYLOAD, new AbortController().signal)).resolves.toMatchObject({
      error: { code: "engine_unavailable" },
    });
    expect(load).toHaveBeenCalledTimes(1);
  });

  // T-362: web-llm starts the grammar matcher for a call alongside its prefill and awaits it only
  // after the prefill. A prefill that throws (a prompt over the context window) leaves that
  // initialisation running; when it finishes it overwrites the matcher of whichever call runs
  // by then, and that call is held to the wrong schema. The fake engine keeps one matcher per
  // engine, as the pipeline does, and lets the orphan land in the middle of the next call.
  function engineWithOrphanedInit() {
    let matcher: string | undefined;
    let landOrphan: () => void = () => {};
    const engine = engineAnswering(async (request) => {
      const schema = request.response_format?.schema;
      const init = () => {
        matcher = schema;
      };
      if (request.messages.length > 1) {
        landOrphan = init;
        throw named("ContextWindowSizeExceededError", "9000 > 8192");
      }
      init();
      landOrphan();
      landOrphan = () => {};
      if (matcher !== schema) throw new Error("Grammar matcher rejected the newly sampled token.");
      return { choices: [{ message: { content: "{}" } }] };
    });
    return engine;
  }

  it("never lets a call that overflowed the context hand its grammar to the next call", async () => {
    const first = engineWithOrphanedInit();
    const second = engineWithOrphanedInit();
    const engines = [first, second];
    const runtime: WebllmRuntime = {
      load: vi.fn(async () => engines.shift() ?? second),
      isCached: vi.fn(async () => true),
      remove: vi.fn(async () => {}),
    };
    const executor = createWebllmExecutor(createModelStore(runtime, {}), { grammar: true });
    const withSchema = (name: string, messages: number) => ({
      ...PAYLOAD,
      messages: Array.from({ length: messages }, () => PAYLOAD.messages[0]),
      response_format: {
        type: "json_schema",
        json_schema: { name, schema: { type: "object", title: name } },
      },
    });
    const signal = new AbortController().signal;
    await expect(executor.execute(withSchema("long", 2), signal)).resolves.toEqual({
      error: { code: "context_too_large", detail: "9000 > 8192" },
    });
    await expect(executor.execute(withSchema("next", 1), signal)).resolves.toEqual({
      content: "{}",
      finishReason: "stop",
    });
    expect(first.unload).toHaveBeenCalledTimes(1);
  });
});

// T-585: a slow model keeps its ticket as long as it really writes.
describe("webllm progress", () => {
  const LOOK = 15_000;

  /** A generation that ends when told, over an engine whose text the test writes. */
  function writing() {
    let finish: () => void = () => {};
    const engine = engineAnswering(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ choices: [{ message: { content: "{}" } }] });
        }),
    );
    const text = { now: "the reply before" };
    engine.getMessage = vi.fn(async () => text.now);
    const onProgress = vi.fn();
    const reply = executorFor(engine).execute(
      PAYLOAD,
      new AbortController().signal,
      undefined,
      onProgress,
    );
    return { engine, text, onProgress, reply, finish: () => finish() };
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is reported whenever the text has grown, and not while it stands still", async () => {
    const { text, onProgress, reply, finish } = writing();
    await vi.advanceTimersByTimeAsync(LOOK);
    expect(onProgress).not.toHaveBeenCalled();
    text.now = '{"a';
    await vi.advanceTimersByTimeAsync(LOOK);
    expect(onProgress).toHaveBeenCalledTimes(1);
    // Several looks, but less than the silence that ends the call.
    await vi.advanceTimersByTimeAsync(6 * LOOK);
    expect(onProgress).toHaveBeenCalledTimes(1);
    text.now = '{"a":1';
    await vi.advanceTimersByTimeAsync(LOOK);
    expect(onProgress).toHaveBeenCalledTimes(2);
    finish();
    await expect(reply).resolves.toMatchObject({ content: "{}" });
  });

  it("keeps a slow generation going past the limit for a silent one (T-576)", async () => {
    const { engine, text, reply, finish } = writing();
    for (let at = 0; at < 480_000; at += LOOK) {
      text.now += "x";
      await vi.advanceTimersByTimeAsync(LOOK);
    }
    expect(engine.interruptGenerate).not.toHaveBeenCalled();
    finish();
    await expect(reply).resolves.toMatchObject({ content: "{}" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives up a generation that fell silent after it had written (T-576)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { text, reply } = writing();
    const outcome = vi.fn();
    reply.then(outcome, outcome);
    for (let at = LOOK; at <= 255_000; at += LOOK) {
      text.now += "x";
      await vi.advanceTimersByTimeAsync(LOOK);
    }
    await vi.advanceTimersByTimeAsync(SILENCE_LIMIT_MS - 1);
    expect(outcome).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toHaveBeenCalledExactlyOnceWith({
      error: { code: "engine_unavailable", detail: GPU_SILENT },
    });
  });

  it("does not shorten the time of a generation that wrote early (T-576)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { text, onProgress, reply } = writing();
    const outcome = vi.fn();
    reply.then(outcome, outcome);
    await vi.advanceTimersByTimeAsync(LOOK);
    text.now += "x";
    await vi.advanceTimersByTimeAsync(LOOK);
    expect(onProgress).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(ANSWERED_BY_MS - 2 * LOOK - 1);
    expect(outcome).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toHaveBeenCalledTimes(1);
  });

  it("is not asked for any more once the reply is there", async () => {
    const { engine, text, onProgress, reply, finish } = writing();
    await vi.advanceTimersByTimeAsync(LOOK);
    finish();
    await reply;
    text.now = "the next one";
    await vi.advanceTimersByTimeAsync(5 * LOOK);
    expect(engine.getMessage).toHaveBeenCalledTimes(1);
    expect(onProgress).not.toHaveBeenCalled();
  });

  it("costs the reply nothing when the engine cannot tell", async () => {
    const { engine, onProgress, reply, finish } = writing();
    engine.getMessage = vi.fn(() => Promise.reject(new Error("no message")));
    await vi.advanceTimersByTimeAsync(3 * LOOK);
    expect(engine.getMessage).toHaveBeenCalledTimes(3);
    finish();
    await expect(reply).resolves.toMatchObject({ content: "{}" });
    expect(onProgress).not.toHaveBeenCalled();
  });

  it("asks one question at a time", async () => {
    const { engine, reply, finish } = writing();
    engine.getMessage = vi.fn(() => new Promise<string>(() => {}));
    await vi.advanceTimersByTimeAsync(5 * LOOK);
    expect(engine.getMessage).toHaveBeenCalledTimes(1);
    finish();
    await expect(reply).resolves.toMatchObject({ content: "{}" });
  });

  it("is read from the engine in the worker", async () => {
    const engine = engineAnswering({});
    engine.getMessage = vi.fn(async () => "so far");
    const webllm = {
      prebuiltAppConfig: { model_list: [] },
      CreateWebWorkerMLCEngine: vi.fn(async () => engine),
      hasModelInCache: vi.fn(async () => true),
      deleteModelAllInfoInCache: vi.fn(async () => {}),
    } satisfies WebllmPackage;
    const worker = { terminate: vi.fn() } as unknown as Worker;
    const loaded = await createWebllmRuntime(webllm, () => worker).load(() => {});
    await expect(loaded.getMessage()).resolves.toBe("so far");
  });
});

describe("webllm model store", () => {
  it("asks for persistent storage and reports progress until ready", async () => {
    const engine = engineAnswering({});
    const runtime = runtimeWith(engine, false);
    const persist = vi.fn(async () => true);
    const store = createModelStore(runtime, { persist });
    const phases: string[] = [];
    store.subscribe(() => phases.push(store.getState().phase));
    await store.refresh();
    expect(store.getState()).toEqual({ phase: "absent" });
    await store.download();
    expect(persist).toHaveBeenCalledTimes(1);
    expect(phases).toEqual(["absent", "downloading", "downloading", "ready"]);
  });

  it("loads without waiting for the answer about persistent storage (T-585)", async () => {
    // Firefox leaves the question open until the author answers its prompt.
    const persist = vi.fn(() => new Promise<boolean>(() => {}));
    const runtime = {
      ...runtimeWith(engineAnswering({})),
      load: vi.fn(() => new Promise<never>(() => {})),
    };
    const store = createModelStore(runtime, { persist });
    void store.download();
    // Microtasks only: a test before may have left the clock stopped.
    for (let tick = 0; tick < 5; tick += 1) await Promise.resolve();
    expect(store.getState().phase).toBe("downloading");
    expect(runtime.load).toHaveBeenCalledTimes(1);
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["is refused", async () => false],
    ["rejects", () => Promise.reject(new Error("denied"))],
    [
      "throws",
      () => {
        throw new Error("denied");
      },
    ],
  ])("loads the model when persistent storage %s", async (_, answer: () => Promise<boolean>) => {
    const persist = vi.fn(answer);
    const store = createModelStore(runtimeWith(engineAnswering({})), { persist });
    await store.download();
    expect(store.getState()).toEqual({ phase: "ready" });
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it("removes the model: unloads the engine and deletes it from the cache", async () => {
    const engine = engineAnswering({});
    const runtime = runtimeWith(engine);
    const store = createModelStore(runtime, {});
    await store.download();
    await store.remove();
    expect(engine.unload).toHaveBeenCalled();
    expect(runtime.remove).toHaveBeenCalled();
    expect(store.getState()).toEqual({ phase: "absent" });
  });
});

describe("webgpu probe", () => {
  const gpu = (adapter: unknown) => ({ requestAdapter: async () => adapter as never });

  it("accepts a hardware adapter", async () => {
    await expect(
      probeWebGpu(gpu({ info: { vendor: "nvidia", architecture: "ampere" } })),
    ).resolves.toBe(true);
  });

  it.each([
    ["no WebGPU", undefined],
    ["no adapter", gpu(null)],
    ["a fallback adapter", gpu({ info: { vendor: "x", isFallbackAdapter: true } })],
    ["SwiftShader", gpu({ info: { vendor: "google", architecture: "swiftshader" } })],
    ["WARP", gpu({ info: { description: "Microsoft Basic Render Driver" } })],
    ["llvmpipe", gpu({ info: { description: "llvmpipe (LLVM 17)" } })],
  ])("refuses %s", async (_name, value) => {
    await expect(probeWebGpu(value)).resolves.toBe(false);
  });
});
