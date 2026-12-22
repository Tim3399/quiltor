import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRunGuard, guardedRuntime } from "./runGuard";
import type { WebllmEngine } from "./webllmTypes";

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

describe("a page that ended while the model worked (T-585)", () => {
  it("is found by the next page when it was left at work", async () => {
    void createRunGuard(preferences, "a").run(never);
    leave();
    await settle();
    const next = createRunGuard(preferences, "b");
    expect(await next.check()).toBe(true);
    expect(next.interrupted()).toBe(true);
  });

  it("is found when it crashed, which fires no event and only frees the lock", async () => {
    void createRunGuard(preferences, "a").run(never);
    held.clear();
    expect(await createRunGuard(preferences, "b").check()).toBe(true);
  });

  it("is not found while it still works in another tab", async () => {
    void createRunGuard(preferences, "a").run(never);
    expect(await createRunGuard(preferences, "b").check()).toBe(false);
  });

  it.each([
    ["finished", async () => "done"],
    ["failed", () => Promise.reject(new Error("load"))],
  ])("leaves nothing when the work %s before the page was left", async (_, work) => {
    await createRunGuard(preferences, "a")
      .run<unknown>(work)
      .catch(() => {});
    leave();
    await settle();
    expect(stored.size).toBe(0);
    expect(await createRunGuard(preferences, "b").check()).toBe(false);
  });

  it("keeps the mark when leaving itself ends the work", async () => {
    let stop: (reason: Error) => void = () => {};
    const work = createRunGuard(preferences, "a")
      .run(() => new Promise((_, reject) => (stop = reject)))
      .catch(() => {});
    leave();
    stop(new Error("aborted"));
    await work;
    await settle();
    expect(await createRunGuard(preferences, "b").check()).toBe(true);
  });

  it("does not count a page that was shown again and finished", async () => {
    let finish: () => void = () => {};
    const work = createRunGuard(preferences, "a").run(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    leave(true);
    finish();
    await work;
    showAgain();
    expect(await createRunGuard(preferences, "b").check()).toBe(false);
  });

  it("is forgotten once the author starts the model again", async () => {
    void createRunGuard(preferences, "a").run(never);
    leave();
    await settle();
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
  });
});
