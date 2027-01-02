import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGpuWatch } from "./gpuReturn";
import { createModelStore, LOAD_SILENCE_MS } from "./modelStore";
import { createResumeExecutor, RUN_INTERRUPTED } from "./resumeExecutor";
import { createRunGuard, guardedRuntime } from "./runGuard";
import { createWebllmExecutor } from "./webllmExecutor";
import { createWebllmRuntime } from "./webllmRuntime";
import type { WebllmEngine, WebllmPackage } from "./webllmTypes";

let stored: Map<string, string>;
let held: Set<string>;
const preferences = {
  get: (key: string) => stored.get(key) ?? null,
  set: (key: string, value: string) => void stored.set(key, value),
  remove: (key: string) => void stored.delete(key),
};
const never = () => new Promise<never>(() => {});
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const leave = (persisted = false) =>
  globalThis.dispatchEvent(Object.assign(new Event("pagehide"), { persisted }));
const showAgain = () =>
  globalThis.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));

beforeEach(() => {
  stored = new Map();
  held = new Set();
  const locks = {
    query: async () => ({ held: [...held].map((name) => ({ name })) }),
    async request(name: string, work: () => Promise<void>) {
      held.add(name);
      await work();
      held.delete(name);
    },
  };
  vi.stubGlobal("navigator", { locks });
});
afterEach(() => vi.unstubAllGlobals());

/** What a killed page leaves: no event, and the browser lets go of its locks. */
const kill = () => held.clear();

describe("a page that was killed while the model worked (T-585)", () => {
  it("is found by the next page", async () => {
    void createRunGuard(preferences, "a").run(never);
    kill();
    const next = createRunGuard(preferences, "b");
    expect(await next.check()).toBe(true);
    expect(next.interrupted()).toBe(true);
  });

  it("is not found while it still works in another tab", async () => {
    void createRunGuard(preferences, "a").run(never);
    expect(await createRunGuard(preferences, "b").check()).toBe(false);
  });

  it("is not found when it was left in the ordinary way, by a reload or a closed tab", async () => {
    void createRunGuard(preferences, "a").run(never);
    leave();
    await settle();
    expect(stored.size).toBe(0);
    expect(await createRunGuard(preferences, "b").check()).toBe(false);
  });

  it("marks nothing that starts while the page is being left", async () => {
    const guard = createRunGuard(preferences, "a");
    leave();
    void guard.run(never);
    expect(stored.size).toBe(0);
  });

  it.each([
    ["finished", async () => "done"],
    ["failed", () => Promise.reject(new Error("load"))],
  ])("leaves nothing when the work %s before", async (_, work) => {
    await createRunGuard(preferences, "a")
      .run<unknown>(work)
      .catch(() => {});
    kill();
    expect(stored.size).toBe(0);
    expect(await createRunGuard(preferences, "b").check()).toBe(false);
  });

  it("is found when it was shown again and killed only then", async () => {
    void createRunGuard(preferences, "a").run(never);
    leave(true);
    await settle();
    showAgain();
    expect(await createRunGuard(preferences, "b").check()).toBe(false);
    kill();
    expect(await createRunGuard(preferences, "b").check()).toBe(true);
  });

  it("is forgotten once the author starts the model again", async () => {
    void createRunGuard(preferences, "a").run(never);
    kill();
    const next = createRunGuard(preferences, "b");
    await next.check();
    const told = vi.fn();
    next.subscribe(told);
    await next.run(async () => "loaded");
    await settle();
    expect(next.interrupted()).toBe(false);
    expect(told).toHaveBeenCalledTimes(1);
    expect(await next.check()).toBe(false);
    expect(stored.size).toBe(0);
  });

  it("works on where the storage is blocked", async () => {
    const blocked = () => {
      throw new Error("blocked");
    };
    const guard = createRunGuard({ get: blocked, set: blocked, remove: blocked }, "a");
    expect(await guard.run(async () => "loaded")).toBe("loaded");
    expect(await guard.check()).toBe(false);
  });

  it("covers the load and every generation of the engine", async () => {
    const create = vi.fn(never);
    const engine = {
      chat: { completions: { create } },
      getMessage: async () => "so far",
      interruptGenerate: vi.fn(),
      unload: vi.fn(async () => {}),
    } as unknown as WebllmEngine;
    const running: boolean[] = [];
    const guard = createRunGuard(preferences, "a");
    const runtime = guardedRuntime(
      {
        load: async () => {
          running.push(stored.size > 0);
          return engine;
        },
        isCached: async () => true,
        remove: async () => {},
      },
      guard,
    );
    const loaded = await runtime.load(() => {});
    expect(running).toEqual([true]);
    expect(stored.size).toBe(0);
    void loaded.chat.completions.create({ messages: [], stream: false });
    expect(create).toHaveBeenCalledTimes(1);
    expect(stored.size).toBe(1);
    expect(await loaded.getMessage()).toBe("so far");
  });
});

describe("work that was given up is no work any more (F-585-3, F-576s6-1)", () => {
  const PAYLOAD = { messages: [] };

  /** The page's own parts, over a package whose engine or load hangs. */
  function page(load: () => Promise<WebllmEngine>) {
    const worker = { terminate: vi.fn() };
    const webllm = {
      prebuiltAppConfig: { model_list: [] },
      CreateWebWorkerMLCEngine: vi.fn(load),
      hasModelInCache: vi.fn(async () => true),
      deleteModelAllInfoInCache: vi.fn(async () => {}),
    } satisfies WebllmPackage;
    const runtime = guardedRuntime(
      createWebllmRuntime(webllm, () => worker as unknown as Worker),
      createRunGuard(preferences, "a"),
    );
    const store = createModelStore(runtime, {});
    const gpu = createGpuWatch({ state: async () => "ready", hadAdapter: async () => true });
    return { store, executor: createWebllmExecutor(store, { grammar: true, gpu }) };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("a generation the GPU left without an answer", async () => {
    const hanging = {
      chat: { completions: { create: vi.fn(never) } },
      getMessage: async () => "",
      interruptGenerate: vi.fn(),
      unload: never,
    } as unknown as WebllmEngine;
    const { executor } = page(async () => hanging);
    const answered = vi.fn();
    void executor.execute(PAYLOAD, new AbortController().signal).then(answered);
    await vi.advanceTimersByTimeAsync(269_999);
    expect(stored.size).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(answered).toHaveBeenCalledTimes(1);
    // The engine's worker ends within its unload limit, and the mark with it.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(stored.size).toBe(0);
    kill();
    expect(await createRunGuard(preferences, "b").check()).toBe(false);
  });

  it("a load that never answered", async () => {
    const { store } = page(never);
    const failed = vi.fn();
    void store.engine().catch(failed);
    await vi.advanceTimersByTimeAsync(LOAD_SILENCE_MS - 1);
    expect(stored.size).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(stored.size).toBe(0);
  });
});

describe("the open job after the page is there again (T-585, T-421)", () => {
  const DONE = { content: "{}", finishReason: "stop" as const };
  const engine = {
    chat: { completions: { create: vi.fn(never) } },
    interruptGenerate: vi.fn(),
    unload: vi.fn(async () => {}),
  } as unknown as WebllmEngine;

  /** A page at work, up to the point where it goes. */
  async function pageDuring(work: "load" | "generation") {
    const runtime = guardedRuntime(
      {
        load: work === "load" ? never : async () => engine,
        isCached: async () => true,
        remove: async () => {},
      },
      createRunGuard(preferences, "a"),
    );
    const loading = runtime.load(() => {});
    if (work === "load") return;
    const { chat } = await loading;
    void chat.completions.create({ messages: [], stream: false });
  }

  async function resumed() {
    const execute = vi.fn(async () => DONE);
    const guard = createRunGuard(preferences, "b");
    const executor = createResumeExecutor({ execute }, guard, async () => "ready");
    return { execute, answer: await executor.execute({}, new AbortController().signal) };
  }

  it.each(["load", "generation"] as const)("goes on after a reload during the %s", async (work) => {
    await pageDuring(work);
    leave();
    await settle();
    const { execute, answer } = await resumed();
    expect(answer).toEqual(DONE);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it.each(["load", "generation"] as const)("ends after a kill during the %s", async (work) => {
    await pageDuring(work);
    kill();
    const { execute, answer } = await resumed();
    expect(answer).toEqual({ error: { code: "engine_unavailable", detail: RUN_INTERRUPTED } });
    expect(execute).not.toHaveBeenCalled();
  });
});
