import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createModelStore,
  LEFT_LIMIT_MS,
  lacksModel,
  REMOVE_LIMIT_MS,
  REMOVE_SILENT,
} from "./modelStore";
import { createWebllmExecutor } from "./webllmExecutor";
import { createWebllmRuntime } from "./webllmRuntime";
import type { WebllmCompletion, WebllmEngine, WebllmPackage, WebllmRuntime } from "./webllmTypes";

// Loading, dropping and removing the model at the same time (T-676). Every step is held by a
// promise of its own, so each order is chosen here and not by the clock.

function held<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (reason: unknown) => void = () => {};
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const settle = () => new Promise((resolve) => setTimeout(resolve));

function engineOf(unload: () => Promise<void> = async () => {}): WebllmEngine {
  return {
    chat: { completions: { create: vi.fn(async () => ({})) } },
    getMessage: async () => "",
    interruptGenerate: vi.fn(),
    unload: vi.fn(unload),
  };
}

function storeOver(runtime: Partial<WebllmRuntime>) {
  const whole = {
    load: vi.fn<WebllmRuntime["load"]>(async () => engineOf()),
    isCached: vi.fn(async () => true),
    remove: vi.fn(async () => {}),
    ...runtime,
  };
  return { runtime: whole, store: createModelStore(whole, {}) };
}

afterEach(() => vi.restoreAllMocks());

describe("removing the model (T-676)", () => {
  it("ends a load under way at once, and only then deletes", async () => {
    const order: string[] = [];
    const { store, runtime } = storeOver({
      load: vi.fn<WebllmRuntime["load"]>((_onProgress, signal) => {
        signal?.addEventListener("abort", () => order.push("load ended"));
        return new Promise(() => {});
      }),
      remove: vi.fn(async () => {
        order.push("deleted");
      }),
    });
    const phases: string[] = [];
    const download = store.download().catch((error: Error) => error.message);
    store.subscribe(() => phases.push(store.getState().phase));
    await store.remove();
    expect(order).toEqual(["load ended", "deleted"]);
    expect(await download).toBe("model not loaded");
    // The load that was ended is no failure to show.
    expect(phases).toEqual(["removing", "absent"]);
    expect(runtime.load).toHaveBeenCalledTimes(1);
  });

  it("ends the worker of the load", async () => {
    const worker = { terminate: vi.fn() };
    const webllm = {
      prebuiltAppConfig: { model_list: [] },
      CreateWebWorkerMLCEngine: vi.fn(() => new Promise<never>(() => {})),
      hasModelInCache: vi.fn(async () => true),
      deleteModelAllInfoInCache: vi.fn(async () => {
        expect(worker.terminate).toHaveBeenCalledTimes(1);
      }),
    } satisfies WebllmPackage;
    const store = createModelStore(
      createWebllmRuntime(webllm, () => worker as unknown as Worker),
      {},
    );
    void store.download().catch(() => {});
    await store.remove();
    expect(store.getState()).toEqual({ phase: "absent" });
  });

  it("starts no load before the removal has ended", async () => {
    let cached = true;
    const deleted = held<void>();
    const { store, runtime } = storeOver({
      isCached: vi.fn(async () => cached),
      remove: vi.fn(async () => {
        await deleted.promise;
        cached = false;
      }),
    });
    await store.engine();
    const removal = store.remove();
    await settle();
    expect(runtime.remove).toHaveBeenCalledTimes(1);
    // Shown while it runs, also to a panel that opens now and to a ticket that waits for the GPU.
    await store.refresh();
    store.setWaiting(true);
    store.setWaiting(false);
    expect(store.getState()).toEqual({ phase: "removing" });
    expect(lacksModel(store.getState())).toBe(true);
    const ticket = store.engine();
    // Asked again, it is the same removal.
    const again = store.remove();
    await settle();
    expect(runtime.load).toHaveBeenCalledTimes(1);

    deleted.resolve();
    await Promise.all([removal, again]);
    expect(runtime.remove).toHaveBeenCalledTimes(1);
    // A ticket never downloads.
    await expect(ticket).resolves.toBeNull();
    expect(runtime.load).toHaveBeenCalledTimes(1);
    expect(store.getState()).toEqual({ phase: "absent" });
  });

  it("lets a download asked for meanwhile begin after it, also when asked again", async () => {
    const deleted = held<void>();
    const { store, runtime } = storeOver({ remove: vi.fn(() => deleted.promise) });
    const phases: string[] = [];
    const removal = store.remove();
    store.subscribe(() => phases.push(store.getState().phase));
    const download = store.download();
    // The click is shown at once, before the load can begin.
    expect(store.getState()).toEqual({ phase: "downloading", progress: 0 });
    expect(store.remove()).toBe(removal);
    await settle();
    expect(runtime.load).not.toHaveBeenCalled();
    deleted.resolve();
    await removal;
    await download;
    expect(runtime.load).toHaveBeenCalledTimes(1);
    expect(store.getState()).toEqual({ phase: "ready" });
    expect(phases).not.toContain("absent");
  });

  it("ends as failed when it does not return, and frees the next load", async () => {
    vi.useFakeTimers();
    try {
      const { store, runtime } = storeOver({
        remove: vi.fn<WebllmRuntime["remove"]>(() => new Promise(() => {})),
      });
      void store.remove();
      await vi.advanceTimersByTimeAsync(REMOVE_LIMIT_MS - 1);
      expect(store.getState()).toEqual({ phase: "removing" });
      await vi.advanceTimersByTimeAsync(1);
      expect(store.getState()).toEqual({
        phase: "error",
        message: REMOVE_SILENT,
        failed: "removal",
        onDevice: true,
      });

      // Asked again it is a new removal, and a download that waits for it begins after the limit.
      void store.remove();
      void store.download();
      await vi.advanceTimersByTimeAsync(REMOVE_LIMIT_MS - 1);
      expect(runtime.remove).toHaveBeenCalledTimes(2);
      expect(runtime.load).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(runtime.load).toHaveBeenCalledTimes(1);
      expect(store.getState()).toEqual({ phase: "ready" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("says that the model is gone when a removal given up ends after all (F-676s4-1)", async () => {
    vi.useFakeTimers();
    try {
      const deleted = held<void>();
      const answer = held<boolean>();
      const isCached = vi.fn(() => answer.promise);
      const { store } = storeOver({ isCached, remove: vi.fn(() => deleted.promise) });
      void store.remove();
      await vi.advanceTimersByTimeAsync(REMOVE_LIMIT_MS + LEFT_LIMIT_MS);
      expect(store.getState()).toMatchObject({ phase: "error", message: REMOVE_SILENT });
      // Asked before the end, answered after it: no longer true.
      const asked = store.refresh();
      deleted.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(store.getState()).toEqual({ phase: "absent" });
      answer.resolve(true);
      await asked;
      expect(store.getState()).toEqual({ phase: "absent" });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["a download", "download", "ready"],
    ["another removal", "remove", "removing"],
  ] as const)("a late end takes nothing from %s begun since then", async (_, next, phase) => {
    vi.useFakeTimers();
    try {
      const deleted = held<void>();
      const remove = vi
        .fn<WebllmRuntime["remove"]>(() => new Promise(() => {}))
        .mockImplementationOnce(() => deleted.promise);
      const { store } = storeOver({ remove });
      void store.remove();
      await vi.advanceTimersByTimeAsync(REMOVE_LIMIT_MS);
      void store[next]();
      await vi.advanceTimersByTimeAsync(0);
      deleted.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(store.getState()).toEqual({ phase });
    } finally {
      vi.useRealTimers();
    }
  });

  it("says that the removal failed, not a load (F-676s4-3)", async () => {
    const remove = vi.fn(() => Promise.reject(new Error("Failed to fetch")));
    const { store } = storeOver({ remove });
    await store.remove();
    expect(store.getState()).toEqual({
      phase: "error",
      message: "Failed to fetch",
      failed: "removal",
      onDevice: true,
    });
  });

  it("goes from the failed removal to its outcome without a step between (F-676s6-1)", async () => {
    const answer = held<boolean>();
    const { store } = storeOver({
      isCached: vi.fn(() => answer.promise),
      remove: vi.fn(() => Promise.reject(new Error("busy"))),
    });
    const lacks: boolean[] = [];
    void store.remove();
    store.subscribe(() => lacks.push(lacksModel(store.getState())));
    await settle();
    expect(store.getState()).toEqual({ phase: "removing" });
    answer.resolve(true);
    await settle();
    expect(store.getState()).toMatchObject({ phase: "error", onDevice: true });
    expect(lacks).toEqual([false]);
  });

  it.each(["fails", "never answers"])(
    "counts the model as not there when the question after it %s",
    async (how) => {
      vi.useFakeTimers();
      try {
        const { store } = storeOver({
          isCached: vi.fn(() =>
            how === "fails" ? Promise.reject(new Error("offline")) : new Promise<never>(() => {}),
          ),
          remove: vi.fn(() => Promise.reject(new Error("busy"))),
        });
        void store.remove();
        await vi.advanceTimersByTimeAsync(LEFT_LIMIT_MS);
        const state = { phase: "error", message: "busy", failed: "removal" };
        expect(store.getState()).toEqual(state);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("says gone when the removal ends while the cache is asked what is left", async () => {
    vi.useFakeTimers();
    try {
      const deleted = held<void>();
      const answer = held<boolean>();
      const { store } = storeOver({
        isCached: vi.fn(() => answer.promise),
        remove: vi.fn(() => deleted.promise),
      });
      void store.remove();
      await vi.advanceTimersByTimeAsync(REMOVE_LIMIT_MS);
      deleted.resolve();
      answer.resolve(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(store.getState()).toEqual({ phase: "absent" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not let an old answer of the cache end a download's phase (F-676s3-3)", async () => {
    const answer = held<boolean>();
    const isCached = vi.fn(async () => false).mockImplementationOnce(() => answer.promise);
    const { store } = storeOver({
      isCached,
      load: vi.fn<WebllmRuntime["load"]>(() => new Promise(() => {})),
    });
    const asked = store.refresh();
    void store.download();
    answer.resolve(false);
    await asked;
    expect(store.getState()).toEqual({ phase: "downloading", progress: 0 });
  });

  it.each([
    ["the panel", "refresh"],
    ["a ticket", "engine"],
  ] as const)("is not undone by what the cache told %s before it", async (_, asks) => {
    const answer = held<boolean>();
    const isCached = vi.fn(async () => false).mockImplementationOnce(() => answer.promise);
    const { store, runtime } = storeOver({ isCached });
    const asked = store[asks]();
    await store.remove();
    answer.resolve(true);
    await asked;
    expect(runtime.load).not.toHaveBeenCalled();
    expect(store.getState()).toEqual({ phase: "absent" });
  });

  it("is not undone by a ticket that waits for the GPU after it", async () => {
    const { store } = storeOver({});
    await store.remove();
    store.setWaiting(true);
    store.setWaiting(false);
    expect(store.getState()).toEqual({ phase: "absent" });
  });

  it("answers a ticket queued behind another one without the removed engine", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let cached = true;
    const running = held<WebllmCompletion>();
    let gone = false;
    const engine = engineOf(async () => {
      gone = true;
      running.reject(new Error("ModelNotLoadedError: the worker of this engine was ended"));
    });
    engine.chat.completions.create = vi.fn(async () => {
      if (gone) throw new Error("ModelNotLoadedError: the worker of this engine was ended");
      return running.promise;
    });
    const { store, runtime } = storeOver({
      load: vi.fn(async () => engine),
      isCached: vi.fn(async () => cached),
      remove: vi.fn(async () => {
        cached = false;
      }),
    });
    const gpu = { worked: () => {}, back: async () => "ready" as const };
    const executor = createWebllmExecutor(store, { grammar: true, gpu });
    const signal = new AbortController().signal;
    const answers = Promise.all([executor.execute({}, signal), executor.execute({}, signal)]);
    await settle();
    await store.remove();
    const none = { error: { code: "engine_unavailable", detail: "model not loaded" } };
    expect(await answers).toEqual([none, none]);
    expect(runtime.load).toHaveBeenCalledTimes(1);
  });
});

describe("replacing an engine (T-676)", () => {
  it("unloads the old one before the new one loads", async () => {
    const unloaded = held<void>();
    const old = engineOf(() => unloaded.promise);
    const fresh = engineOf();
    const engines = [old, fresh];
    const { store, runtime } = storeOver({
      load: vi.fn(async () => engines.shift() as WebllmEngine),
    });
    await store.engine();
    const dropped = store.discard(old);
    await settle();
    const next = store.engine();
    const download = store.download();
    expect(store.getState()).toEqual({ phase: "downloading", progress: 0, onDevice: true });
    await settle();
    expect(old.unload).toHaveBeenCalledTimes(1);
    expect(runtime.load).toHaveBeenCalledTimes(1);
    unloaded.resolve();
    await Promise.all([dropped, download]);
    await expect(next).resolves.toBe(fresh);
    expect(runtime.load).toHaveBeenCalledTimes(2);
  });

  it("removes the model only after the dropped engine has unloaded", async () => {
    const unloaded = held<void>();
    const deleted = held<void>();
    const old = engineOf(() => unloaded.promise);
    const { store, runtime } = storeOver({
      load: vi.fn(async () => old),
      remove: vi.fn(() => deleted.promise),
    });
    await store.engine();
    void store.discard(old);
    await settle();
    const removal = store.remove();
    await settle();
    expect(runtime.remove).not.toHaveBeenCalled();
    unloaded.resolve();
    await settle();
    expect(runtime.remove).toHaveBeenCalledTimes(1);
    // The unload is over, the removal is not: a load still waits (F-676s3-1).
    const download = store.download();
    await settle();
    expect(runtime.load).toHaveBeenCalledTimes(1);
    deleted.resolve();
    await Promise.all([removal, download]);
    expect(runtime.load).toHaveBeenCalledTimes(2);
    expect(store.getState()).toEqual({ phase: "ready" });
  });
});

describe("lacksModel (T-288)", () => {
  const runtime = (cached: boolean) => ({
    load: vi.fn(async () => Promise.reject(new Error("no GPU"))),
    isCached: async () => cached,
    remove: async () => {},
  });

  it("is not while a model on this device loads, and is while one is downloaded", async () => {
    const held = (there: boolean) => ({
      load: vi.fn(() => new Promise<never>(() => {})),
      isCached: async () => there,
      remove: async () => {},
    });
    const loading = createModelStore(held(true), undefined);
    void loading.engine();
    await vi.waitFor(() => expect(loading.getState().phase).toBe("downloading"));
    expect(lacksModel(loading.getState())).toBe(false);
    const downloading = createModelStore(held(false), undefined);
    void downloading.download();
    await new Promise((done) => setTimeout(done));
    expect(lacksModel(downloading.getState())).toBe(true);
  });

  it("is no longer once another tab has brought the model", async () => {
    let there = false;
    const store = createModelStore({ ...runtime(false), isCached: async () => there }, undefined);
    await store.refresh();
    expect(lacksModel(store.getState())).toBe(true);
    there = true;
    await store.refresh();
    expect(lacksModel(store.getState())).toBe(false);
  });

  it.each([
    ["the next request", "engine"],
    ["the panel's question", "refresh"],
  ] as const)(
    "is so again once another tab has removed the model: %s (F-N23s9-1)",
    async (_, ask) => {
      let there = true;
      const store = createModelStore({ ...runtime(true), isCached: async () => there }, undefined);
      await store.refresh();
      expect(store.getState().phase).toBe("cached");
      there = false;
      await store[ask]();
      expect(store.getState()).toEqual({ phase: "absent" });
      expect(lacksModel(store.getState())).toBe(true);
    },
  );

  it("is so after a failed load, too, when the next request finds no model", async () => {
    let there = true;
    const store = createModelStore({ ...runtime(true), isCached: async () => there }, undefined);
    await expect(store.engine()).rejects.toThrow("no GPU");
    there = false;
    expect(await store.engine()).toBeNull();
    expect(store.getState()).toEqual({ phase: "error", message: "no GPU" });
    expect(lacksModel(store.getState())).toBe(true);
  });

  it("is not because the cache could not be asked about a model known to be there", async () => {
    let fails = false;
    const isCached = async () => (fails ? Promise.reject(new Error("no storage")) : true);
    const store = createModelStore({ ...runtime(true), isCached }, undefined);
    await store.refresh();
    fails = true;
    await store.refresh();
    expect(store.getState().phase).toBe("cached");
  });

  it.each([
    ["still there, so it can be asked", true, { onDevice: true }],
    ["not whole, and does not call it gone", false, {}],
  ] as const)(
    "knows by itself after a failed removal that the model is %s (F-676s5-1, -2)",
    async (_, there, here) => {
      const remove = async () => Promise.reject(new Error("busy"));
      const store = createModelStore({ ...runtime(there), remove }, undefined);
      await store.remove();
      const state = { phase: "error", message: "busy", failed: "removal", ...here };
      expect(store.getState()).toEqual(state);
      expect(lacksModel(store.getState())).toBe(!there);
      // The next focus of the window changes nothing about it.
      await store.refresh();
      expect(store.getState()).toEqual(state);
    },
  );

  it.each([
    ["cached", true],
    ["absent", false],
  ] as const)(
    "says %s once a question that failed is answered (F-676s5-4)",
    async (phase, there) => {
      let fails = true;
      const isCached = async () => (fails ? Promise.reject(new Error("offline")) : there);
      const store = createModelStore({ ...runtime(true), isCached }, undefined);
      await store.refresh();
      expect(store.getState()).toEqual({ phase: "error", message: "offline", failed: "question" });
      fails = false;
      await store.refresh();
      expect(store.getState().phase).toBe(phase);
      // From here on a question that fails takes nothing back.
      fails = true;
      await store.refresh();
      expect(store.getState().phase).toBe(phase);
    },
  );

  it("is so again once a model that failed to load is gone", async () => {
    let there = true;
    const store = createModelStore({ ...runtime(true), isCached: async () => there }, undefined);
    await expect(store.engine()).rejects.toThrow("no GPU");
    expect(lacksModel(store.getState())).toBe(false);
    there = false;
    await store.refresh();
    expect(store.getState()).toEqual({ phase: "error", message: "no GPU" });
    expect(lacksModel(store.getState())).toBe(true);
  });

  it("gives a second try the download's time once the model is gone", async () => {
    vi.useFakeTimers();
    let there = true;
    const store = createModelStore(
      {
        ...runtime(true),
        load: vi.fn(() => new Promise<never>(() => {})),
        isCached: async () => there,
      },
      undefined,
    );
    await store.refresh();
    there = false;
    const second = store.download().catch(() => {});
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(store.getState().phase).toBe("downloading");
    expect(lacksModel(store.getState())).toBe(true);
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    await second;
    vi.useRealTimers();
  });

  it("keeps the reason of a failure when the model is found", async () => {
    let there = false;
    const store = createModelStore({ ...runtime(false), isCached: async () => there }, undefined);
    await expect(store.download()).rejects.toThrow("no GPU");
    there = true;
    await store.refresh();
    expect(store.getState()).toEqual({ phase: "error", message: "no GPU", onDevice: true });
  });

  it("is not while a failed load of a model on this device is tried again", async () => {
    let loads = 0;
    const store = createModelStore(
      {
        ...runtime(true),
        load: vi.fn(() =>
          ++loads === 1 ? Promise.reject(new Error("no GPU")) : new Promise<never>(() => {}),
        ),
      },
      undefined,
    );
    await expect(store.engine()).rejects.toThrow("no GPU");
    void store.download();
    expect(store.getState()).toMatchObject({ phase: "downloading", onDevice: true });
    expect(lacksModel(store.getState())).toBe(false);
  });

  it("is not from the start of a second try for a model on this device", async () => {
    const store = createModelStore(
      { ...runtime(true), load: vi.fn(() => new Promise<never>(() => {})) },
      undefined,
    );
    await store.refresh();
    void store.download();
    expect(lacksModel(store.getState())).toBe(false);
  });

  it("is not where a load failed before the cache had answered", async () => {
    let answer: (there: boolean) => void = () => {};
    const store = createModelStore(
      {
        ...runtime(true),
        isCached: () => new Promise<boolean>((done) => (answer = done)),
      },
      undefined,
    );
    await expect(store.download()).rejects.toThrow("no GPU");
    answer(true);
    await vi.waitFor(() => expect(lacksModel(store.getState())).toBe(false));
  });

  it("is so where the download failed", async () => {
    const store = createModelStore(runtime(false), undefined);
    await expect(store.download()).rejects.toThrow("no GPU");
    expect(lacksModel(store.getState())).toBe(true);
  });

  it("is not where the load of a model on this device failed, so it can be asked again", async () => {
    const store = createModelStore(runtime(true), undefined);
    await expect(store.engine()).rejects.toThrow("no GPU");
    expect(store.getState()).toMatchObject({ phase: "error", onDevice: true });
    expect(lacksModel(store.getState())).toBe(false);
  });
});
