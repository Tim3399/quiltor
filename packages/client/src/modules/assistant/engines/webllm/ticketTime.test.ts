import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGpuWatch, GPU_SILENT } from "./gpuReturn";
import {
  createModelStore,
  DOWNLOAD_SILENCE_MS,
  DOWNLOAD_SILENT,
  LOAD_SILENCE_MS,
  LOAD_SILENT,
} from "./modelStore";
import {
  ANSWER_NOT_DONE,
  createWebllmExecutor,
  LOAD_NOT_DONE,
  SILENCE_LIMIT_MS,
  STOP_LIMIT_MS,
} from "./webllmExecutor";
import { createWebllmRuntime } from "./webllmRuntime";
import type { WebllmCompletion, WebllmEngine, WebllmPackage, WebllmRuntime } from "./webllmTypes";

// T-576 (F-576-5, F-576s6-1, F-576s6-2): one time budget per ticket, from its pick-up, for the
// load, the turn and the generation; and nothing that may hang holds the tickets after it.

const PAYLOAD = { messages: [{ role: "user", content: "Wo wohnt Ada?" }] };
const reply = (content: string): WebllmCompletion => ({ choices: [{ message: { content } }] });
const FRESH = { content: "fresh", finishReason: "stop" };
const SILENT = { error: { code: "engine_unavailable", detail: GPU_SILENT } };
const NOT_DONE = { error: { code: "engine_unavailable", detail: ANSWER_NOT_DONE } };
const never = () => new Promise<never>(() => {});
const later = <T>(ms: number, value: T) =>
  new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

function engineThat(create: () => Promise<WebllmCompletion>): WebllmEngine {
  return {
    chat: { completions: { create: vi.fn(create) } },
    getMessage: vi.fn(async () => ""),
    interruptGenerate: vi.fn(),
    unload: vi.fn(async () => {}),
  };
}
const freshEngine = () => engineThat(async () => reply("fresh"));

/** A load of `ms` that says every 30 s that it goes on. */
const loadTaking = (ms: number, engine: WebllmEngine) =>
  vi.fn<WebllmRuntime["load"]>(async (onProgress) => {
    const signs = setInterval(() => onProgress({ progress: 0.5, text: "" }), 30_000);
    try {
      return await later(ms, engine);
    } finally {
      clearInterval(signs);
    }
  });

function executorOver(load: WebllmRuntime["load"], cached = true) {
  const store = createModelStore(
    { load, isCached: async () => cached, remove: async () => {} },
    {},
  );
  const gpu = createGpuWatch({ state: async () => "ready", hadAdapter: async () => true });
  return { store, executor: createWebllmExecutor(store, { grammar: true, gpu }) };
}

/** The ticket's answer, and when it came. */
function watched(work: Promise<unknown>) {
  const seen: { answer?: unknown; at?: number } = {};
  const from = performance.now();
  const settle = (answer: unknown) => {
    seen.answer = answer;
    seen.at = performance.now() - from;
  };
  work.then(settle, settle);
  return seen;
}

const live = () => new AbortController().signal;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the time of a ticket (F-576-5)", () => {
  it.each([
    ["the server's default", 300, 100_000, 270_000],
    ["an operator's 900 s", 900, 100_000, 870_000],
    ["an operator's 3600 s", 3600, 100_000, 3_570_000],
    ["an operator's 240 s", 240, 60_000, 210_000],
  ])(
    "holds the load too, and names the GPU before the server ends it: %s",
    async (_name, answerBySeconds, loading, answered) => {
      const { executor } = executorOver(loadTaking(loading, engineThat(never)));
      const ticket = watched(executor.execute(PAYLOAD, live(), { answerBySeconds }));
      await vi.advanceTimersByTimeAsync(answered - 1);
      expect(ticket.answer).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(ticket).toEqual({ answer: SILENT, at: answered });
    },
  );

  it("lets a slow first text come where the operator gave it the time", async () => {
    const engine = engineThat(() => later(600_000, reply("late")));
    const { executor } = executorOver(loadTaking(60_000, engine));
    const ticket = watched(executor.execute(PAYLOAD, live(), { answerBySeconds: 900 }));
    await vi.advanceTimersByTimeAsync(660_000);
    expect(ticket.answer).toEqual({ content: "late", finishReason: "stop" });
  });

  it("counts from the ticket's pick-up", async () => {
    const { executor } = executorOver(loadTaking(0, engineThat(never)));
    const limits = { answerBySeconds: 300, takenAt: performance.now() };
    await vi.advanceTimersByTimeAsync(50_000);
    const ticket = watched(executor.execute(PAYLOAD, live(), limits));
    await vi.advanceTimersByTimeAsync(300_000);
    expect(ticket.at).toBe(220_000);
  });

  it("does not cut a generation that writes, however little time the load left it", async () => {
    let text = "";
    const engine = engineThat(() => later(200_000, reply("whole")));
    engine.getMessage = vi.fn(async () => {
      text += "x";
      return text;
    });
    const onProgress = vi.fn();
    const { executor } = executorOver(loadTaking(258_000, engine));
    const ticket = watched(executor.execute(PAYLOAD, live(), { answerBySeconds: 300 }, onProgress));
    await vi.advanceTimersByTimeAsync(458_000);
    expect(ticket.answer).toEqual({ content: "whole", finishReason: "stop" });
    expect(onProgress).toHaveBeenCalled();
  });

  it("answers while the model still loads, and the load goes on for the next ticket", async () => {
    const load = loadTaking(400_000, freshEngine());
    const { executor } = executorOver(load);
    const ticket = watched(executor.execute(PAYLOAD, live(), { answerBySeconds: 300 }));
    await vi.advanceTimersByTimeAsync(270_000);
    expect(ticket).toEqual({
      answer: { error: { code: "engine_unavailable", detail: LOAD_NOT_DONE } },
      at: 270_000,
    });
    const next = watched(executor.execute(PAYLOAD, live(), { answerBySeconds: 300 }));
    await vi.advanceTimersByTimeAsync(130_000);
    expect(next.answer).toEqual(FRESH);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("keeps an engine whose generation only ran out of the ticket's time", async () => {
    let calls = 0;
    const engine = engineThat(() => {
      calls += 1;
      return calls === 1 ? later(60_000, reply("too late")) : Promise.resolve(reply("fresh"));
    });
    const load = loadTaking(240_000, engine);
    const { executor } = executorOver(load);
    const ticket = watched(executor.execute(PAYLOAD, live(), { answerBySeconds: 300 }));
    await vi.advanceTimersByTimeAsync(270_000);
    expect(ticket.answer).toEqual(NOT_DONE);
    // It is still at work; the next ticket waits for it and then runs on the same engine.
    const next = watched(executor.execute(PAYLOAD, live(), { answerBySeconds: 300 }));
    await vi.advanceTimersByTimeAsync(29_000);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(next.answer).toEqual(FRESH);
    expect(engine.unload).not.toHaveBeenCalled();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("gives that engine up once it was silent for long enough after all", async () => {
    const hanging = engineThat(never);
    const load = loadTaking(240_000, hanging);
    const { executor } = executorOver(load);
    const ticket = watched(executor.execute(PAYLOAD, live(), { answerBySeconds: 300 }));
    await vi.advanceTimersByTimeAsync(270_000);
    expect(ticket.answer).toEqual(NOT_DONE);
    expect(hanging.unload).not.toHaveBeenCalled();
    load.mockImplementation(async () => freshEngine());
    const next = watched(executor.execute(PAYLOAD, live(), { answerBySeconds: 300 }));
    await vi.advanceTimersByTimeAsync(240_000 + SILENCE_LIMIT_MS - 270_000);
    expect(hanging.unload).toHaveBeenCalledTimes(1);
    expect(next.answer).toEqual(FRESH);
  });
});

describe("a model load that never answers (F-576s6-1)", () => {
  it("ends within the ticket's time, and the next ticket starts a new one", async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const load = vi.fn<WebllmRuntime["load"]>((_onProgress, signal) => {
      signals.push(signal);
      return never();
    });
    const { executor, store } = executorOver(load);
    const ticket = watched(executor.execute(PAYLOAD, live(), { answerBySeconds: 300 }));
    await vi.advanceTimersByTimeAsync(270_000);
    expect(ticket.answer).toEqual({ error: { code: "engine_unavailable", detail: LOAD_SILENT } });
    expect(ticket.at).toBeLessThan(270_000);
    // Tried once more, and both given up.
    expect(signals.map((signal) => signal?.aborted)).toEqual([true, true]);
    // The model lies on the device, so it may be asked again (T-288).
    expect(store.getState()).toEqual({ phase: "error", message: LOAD_SILENT, onDevice: true });

    load.mockImplementation(async () => freshEngine());
    const next = watched(executor.execute(PAYLOAD, live(), { answerBySeconds: 300 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(next.answer).toEqual(FRESH);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("is told by its silence: a slow load that goes on is left alone", async () => {
    const { store } = executorOver(loadTaking(20 * 60_000, freshEngine()));
    const loaded = watched(store.engine());
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(loaded.at).toBe(20 * 60_000);
    expect(store.getState().phase).toBe("ready");
  });

  it("leaves a download its time for one piece, and the GPU after the last one its limit", async () => {
    let tell: (progress: number) => void = () => {};
    const { store } = executorOver((onProgress) => {
      tell = (progress) => onProgress({ progress, text: "" });
      return never();
    }, false);
    const loaded = watched(store.download());
    await vi.advanceTimersByTimeAsync(10 * LOAD_SILENCE_MS);
    expect(store.getState().phase).toBe("downloading");
    tell(1);
    await vi.advanceTimersByTimeAsync(LOAD_SILENCE_MS - 1);
    expect(loaded.answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(loaded.answer).toEqual(new Error(LOAD_SILENT));
    // A sign of the load that was given up changes nothing any more.
    tell(0.5);
    expect(store.getState().phase).toBe("error");
  });

  it.each([
    ["gave no sign at all", []],
    ["stopped between two pieces", [0.1, 0.2]],
  ])("ends a download that %s", async (_, pieces) => {
    let tell: (progress: number) => void = () => {};
    const { store } = executorOver((onProgress) => {
      tell = (progress) => onProgress({ progress, text: "" });
      return never();
    }, false);
    const loaded = watched(store.download());
    for (const piece of pieces) {
      await vi.advanceTimersByTimeAsync(DOWNLOAD_SILENCE_MS - 1);
      tell(piece);
    }
    await vi.advanceTimersByTimeAsync(DOWNLOAD_SILENCE_MS - 1);
    expect(loaded.answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(loaded.answer).toEqual(new Error(DOWNLOAD_SILENT));
    expect(store.getState()).toEqual({ phase: "error", message: DOWNLOAD_SILENT });
  });

  it("ends the load's worker, so nothing goes on behind it", async () => {
    const worker = { terminate: vi.fn() };
    const webllm = {
      prebuiltAppConfig: { model_list: [] },
      CreateWebWorkerMLCEngine: vi.fn(never),
      hasModelInCache: vi.fn(async () => true),
      deleteModelAllInfoInCache: vi.fn(async () => {}),
    } satisfies WebllmPackage;
    const runtime = createWebllmRuntime(webllm, () => worker as unknown as Worker);
    const loaded = watched(createModelStore(runtime, {}).engine());
    await vi.advanceTimersByTimeAsync(LOAD_SILENCE_MS - 1);
    expect(worker.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(loaded.answer).toEqual(new Error(LOAD_SILENT));
  });

  it("holds no cancelled ticket", async () => {
    const load = loadTaking(60_000, freshEngine());
    const { executor } = executorOver(load);
    const controller = new AbortController();
    const ticket = watched(executor.execute(PAYLOAD, controller.signal));
    await vi.advanceTimersByTimeAsync(10_000);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(ticket).toEqual({ answer: controller.signal.reason, at: 10_000 });
    // The load is every ticket's: the next one takes it up.
    const next = watched(executor.execute(PAYLOAD, live()));
    await vi.advanceTimersByTimeAsync(50_000);
    expect(next.answer).toEqual(FRESH);
    expect(load).toHaveBeenCalledTimes(1);
  });
});

describe("a cancelled generation that hangs (F-576s6-2)", () => {
  function hangingThenFresh() {
    const hanging = engineThat(never);
    const load = vi
      .fn<WebllmRuntime["load"]>(async () => freshEngine())
      .mockResolvedValueOnce(hanging);
    return { hanging, load, ...executorOver(load) };
  }

  it("is given up in the retry's own time, and the retry runs on a fresh engine", async () => {
    const { hanging, load, executor } = hangingThenFresh();
    const controller = new AbortController();
    const cancelled = watched(executor.execute(PAYLOAD, controller.signal));
    await vi.advanceTimersByTimeAsync(20_000);
    controller.abort();
    const retry = watched(executor.execute(PAYLOAD, live()));
    await vi.advanceTimersByTimeAsync(STOP_LIMIT_MS - 1);
    expect([cancelled.answer, retry.answer]).toEqual([undefined, undefined]);
    await vi.advanceTimersByTimeAsync(1);
    expect(cancelled.answer).toBe(controller.signal.reason);
    await vi.advanceTimersByTimeAsync(SILENCE_LIMIT_MS - 1);
    expect(retry.answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(retry.answer).toEqual(FRESH);
    expect(hanging.chat.completions.create).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("keeps an engine that only takes long to stop: the retry does not load again", async () => {
    let calls = 0;
    let stopped: (answer: WebllmCompletion) => void = () => {};
    const engine = engineThat(() => {
      calls += 1;
      return calls === 1
        ? new Promise<WebllmCompletion>((resolve) => {
            stopped = resolve;
          })
        : Promise.resolve(reply("fresh"));
    });
    engine.interruptGenerate = vi.fn(() => void setTimeout(() => stopped(reply("")), 20_000));
    const load = loadTaking(0, engine);
    const { executor } = executorOver(load);
    const controller = new AbortController();
    const cancelled = watched(executor.execute(PAYLOAD, controller.signal));
    await vi.advanceTimersByTimeAsync(150_000);
    controller.abort();
    const retry = watched(executor.execute(PAYLOAD, live()));
    await vi.advanceTimersByTimeAsync(19_999);
    expect(cancelled.at).toBe(150_000 + STOP_LIMIT_MS);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(retry).toEqual({ answer: FRESH, at: 20_000 });
    expect(engine.unload).not.toHaveBeenCalled();
    expect(load).toHaveBeenCalledTimes(1);
    // The second interrupt, at the end of the wait, has its timer too.
    await vi.advanceTimersByTimeAsync(STOP_LIMIT_MS);
  });

  it("gives up an engine that fails while it stops (F-576s8-2)", async () => {
    const { hanging, load, executor } = hangingThenFresh();
    let fail: (error: Error) => void = () => {};
    hanging.chat.completions.create = vi.fn(
      () =>
        new Promise<WebllmCompletion>((_, reject) => {
          fail = reject;
        }),
    );
    const controller = new AbortController();
    const cancelled = watched(executor.execute(PAYLOAD, controller.signal));
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort();
    const retry = watched(executor.execute(PAYLOAD, live()));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(cancelled.at).toBe(1_000 + STOP_LIMIT_MS);
    expect(hanging.unload).not.toHaveBeenCalled();
    fail(new Error("The device was lost."));
    await vi.advanceTimersByTimeAsync(0);
    expect(hanging.unload).toHaveBeenCalledTimes(1);
    expect(retry.answer).toEqual(FRESH);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("gets no more time from what it still writes", async () => {
    const { hanging, executor } = hangingThenFresh();
    let text = "";
    hanging.getMessage = vi.fn(async () => {
      text += "x";
      return text;
    });
    const controller = new AbortController();
    const cancelled = watched(executor.execute(PAYLOAD, controller.signal, undefined, () => {}));
    // The next look at the text comes at 30 s, after the cancel.
    await vi.advanceTimersByTimeAsync(28_000);
    controller.abort();
    await vi.advanceTimersByTimeAsync(STOP_LIMIT_MS);
    expect(cancelled.at).toBe(28_000 + STOP_LIMIT_MS);
    await vi.advanceTimersByTimeAsync(SILENCE_LIMIT_MS);
    expect(hanging.unload).toHaveBeenCalledTimes(1);
  });

  it("tells a ticket whose time ends before its turn that it was the time", async () => {
    const { executor } = hangingThenFresh();
    const first = watched(executor.execute(PAYLOAD, live()));
    const queued = watched(executor.execute(PAYLOAD, live(), { answerBySeconds: 100 }));
    await vi.advanceTimersByTimeAsync(80_000);
    expect(queued).toEqual({ answer: NOT_DONE, at: 80_000 });
    await vi.advanceTimersByTimeAsync(190_000);
    expect(first.answer).toEqual(SILENT);
  });

  it("lets a ticket that waits for its turn go at once", async () => {
    const { executor } = hangingThenFresh();
    const first = watched(executor.execute(PAYLOAD, live()));
    await vi.advanceTimersByTimeAsync(1_000);
    const controller = new AbortController();
    const queued = watched(executor.execute(PAYLOAD, controller.signal));
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(queued.answer).toBe(controller.signal.reason);
    await vi.advanceTimersByTimeAsync(270_000);
    expect(first.answer).toEqual(SILENT);
  });
});

describe("the second engine of a ticket (F-576s4-3)", () => {
  it("reports its progress like the first", async () => {
    const lost = engineThat(async () => {
      throw new Error("The device was lost.");
    });
    const slow = engineThat(() => later(40_000, reply("fresh")));
    let text = "";
    slow.getMessage = vi.fn(async () => {
      text += "x";
      return text;
    });
    const load = vi
      .fn<WebllmRuntime["load"]>()
      .mockResolvedValueOnce(lost)
      .mockResolvedValueOnce(slow);
    const onProgress = vi.fn();
    const { executor } = executorOver(load);
    const ticket = watched(executor.execute(PAYLOAD, live(), undefined, onProgress));
    await vi.advanceTimersByTimeAsync(40_000);
    expect(ticket.answer).toEqual(FRESH);
    expect(onProgress).toHaveBeenCalledTimes(1);
  });
});
