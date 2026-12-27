import { afterEach, describe, expect, it, vi } from "vitest";
import { createModelStore, lacksModel, REMOVE_LIMIT_MS, REMOVE_SILENT } from "./modelStore";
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
    expect(phases).toEqual(["absent"]);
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
      expect(store.getState()).toEqual({ phase: "unknown" });
      await vi.advanceTimersByTimeAsync(1);
      expect(store.getState()).toEqual({ phase: "error", message: REMOVE_SILENT });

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
    const old = engineOf(() => unloaded.promise);
    const { store, runtime } = storeOver({ load: vi.fn(async () => old) });
    await store.engine();
    void store.discard(old);
    await settle();
    const removal = store.remove();
    await settle();
    expect(runtime.remove).not.toHaveBeenCalled();
    unloaded.resolve();
    await removal;
    expect(store.getState()).toEqual({ phase: "absent" });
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
