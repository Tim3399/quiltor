import { afterEach, describe, expect, it, vi } from "vitest";
import { createModelStore } from "./modelStore";
import { probeWebGpu } from "./webgpu";
import { createWebllmExecutor, webllmRequest } from "./webllmExecutor";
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
    const worker = {} as Worker;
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
  const PAUSE = 10_000;

  /** Runs one ticket on a faked clock whose first engine is lost; `loads` fail in order. */
  async function afterAReset(
    failures: (() => unknown)[],
    check: (run: {
      load: ReturnType<typeof vi.fn<WebllmRuntime["load"]>>;
      outcome: ReturnType<typeof vi.fn>;
      controller: AbortController;
      execute: () => Promise<unknown>;
    }) => Promise<void>,
  ) {
    vi.useFakeTimers();
    try {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const fresh = engineAnswering({ choices: [{ message: { content: '{"fresh":true}' } }] });
      const load = vi.fn<WebllmRuntime["load"]>().mockResolvedValue(fresh);
      load.mockResolvedValueOnce(engineDyingAfter(0, () => new Error("The device was lost.")));
      for (const failure of failures) load.mockRejectedValueOnce(failure());
      const runtime = { load, isCached: async () => true, remove: async () => {} };
      const executor = createWebllmExecutor(createModelStore(runtime, {}), {
        grammar: true,
        gpuReturnPauseMs: PAUSE,
      });
      const controller = new AbortController();
      const outcome = vi.fn();
      const execute = () => executor.execute(PAYLOAD, new AbortController().signal);
      executor.execute(PAYLOAD, controller.signal).then(outcome, outcome);
      await vi.advanceTimersByTimeAsync(0);
      await check({ load, outcome, controller, execute });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  }

  it.each(GPU_GONE)("waits for the GPU after a reset and answers: %s", async (_, failure) => {
    await afterAReset([failure], async ({ load, outcome }) => {
      await vi.advanceTimersByTimeAsync(PAUSE - 1);
      expect(load).toHaveBeenCalledTimes(2);
      expect(outcome).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toHaveBeenCalledExactlyOnceWith({
        content: '{"fresh":true}',
        finishReason: "stop",
      });
      expect(load).toHaveBeenCalledTimes(3);
    });
  });

  it("reports a GPU that stays away, and waits again for the next ticket", async () => {
    const gone = GPU_GONE[0][1];
    await afterAReset([gone, gone, gone], async ({ load, outcome, execute }) => {
      await vi.advanceTimersByTimeAsync(PAUSE);
      expect(outcome).toHaveBeenCalledExactlyOnceWith({
        error: { code: "engine_unavailable", detail: expect.stringContaining("compatible GPU") },
      });
      expect(load).toHaveBeenCalledTimes(3);
      const next = execute();
      await vi.advanceTimersByTimeAsync(PAUSE);
      await expect(next).resolves.toMatchObject({ content: '{"fresh":true}' });
      expect(load).toHaveBeenCalledTimes(5);
    });
  });

  it("reports a reset during the second load without loading on", async () => {
    await afterAReset([GPU_GONE[0][1], GPU_GONE[7][1]], async ({ load, outcome }) => {
      await vi.advanceTimersByTimeAsync(PAUSE * 10);
      expect(outcome).toHaveBeenCalledExactlyOnceWith({
        error: { code: "engine_unavailable", detail: "Engine.unload() is called." },
      });
      expect(load).toHaveBeenCalledTimes(3);
    });
  });

  it("ends the wait for the GPU on an abort and does not load again", async () => {
    await afterAReset([GPU_GONE[0][1]], async ({ load, outcome, controller }) => {
      await vi.advanceTimersByTimeAsync(1_000);
      controller.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(outcome).toHaveBeenCalledExactlyOnceWith(controller.signal.reason);
      expect(load).toHaveBeenCalledTimes(2);
    });
  });

  it.each(GPU_GONE)("reports at once where no engine ever worked: %s", async (_, failure) => {
    vi.useFakeTimers();
    try {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const load = vi.fn<WebllmRuntime["load"]>().mockRejectedValue(failure());
      const runtime = { load, isCached: async () => true, remove: async () => {} };
      const executor = createWebllmExecutor(createModelStore(runtime, {}), { grammar: true });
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
  });

  it("counts an engine dropped after a context overflow as one that worked", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const overflowing = engineAnswering(async () => {
        throw named("ContextWindowSizeExceededError", "9000 > 8192");
      });
      const fresh = engineAnswering({ choices: [{ message: { content: "{}" } }] });
      const load = vi.fn<WebllmRuntime["load"]>().mockResolvedValue(fresh);
      load.mockResolvedValueOnce(overflowing).mockRejectedValueOnce(GPU_GONE[0][1]());
      const runtime = { load, isCached: async () => true, remove: async () => {} };
      const executor = createWebllmExecutor(createModelStore(runtime, {}), {
        grammar: true,
        gpuReturnPauseMs: PAUSE,
      });
      const signal = new AbortController().signal;
      await executor.execute(PAYLOAD, signal);
      const next = executor.execute(PAYLOAD, signal);
      await vi.advanceTimersByTimeAsync(PAUSE);
      await expect(next).resolves.toMatchObject({ content: "{}" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not repeat a load that failed for another reason even after a drop", async () => {
    await afterAReset([() => new Error("Failed to fetch")], async ({ load, outcome }) => {
      expect(outcome).toHaveBeenCalledExactlyOnceWith({
        error: { code: "engine_unavailable", detail: "Failed to fetch" },
      });
      expect(load).toHaveBeenCalledTimes(2);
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
