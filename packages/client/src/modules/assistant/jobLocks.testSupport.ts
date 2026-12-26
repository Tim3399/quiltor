import { vi } from "vitest";

/**
 * The part of the Web Locks API the relay loop uses, for jsdom, which has none: one holder per
 * name, the others wait in order, and a signal ends the waiting. `asked` and `held` name what
 * was asked for and what is held right now. Call `vi.unstubAllGlobals()` afterwards.
 */
export function stubJobLocks() {
  const queues = new Map<string, (() => void)[]>();
  const held = new Set<string>();
  const asked: string[] = [];

  const release = (name: string) => {
    held.delete(name);
    queues.get(name)?.shift()?.();
  };

  async function request<T>(
    name: string,
    { signal }: { signal?: AbortSignal },
    work: () => Promise<T>,
  ): Promise<T> {
    asked.push(name);
    signal?.throwIfAborted();
    if (held.has(name)) {
      await new Promise<void>((resolve, reject) => {
        const queue = queues.get(name) ?? [];
        queues.set(name, queue);
        const abort = () => {
          queue.splice(queue.indexOf(turn), 1);
          reject(signal?.reason);
        };
        const turn = () => {
          signal?.removeEventListener("abort", abort);
          resolve();
        };
        queue.push(turn);
        signal?.addEventListener("abort", abort, { once: true });
      });
    }
    held.add(name);
    try {
      return await work();
    } finally {
      release(name);
    }
  }

  vi.stubGlobal("navigator", Object.create(navigator, { locks: { value: { request } } }));
  return {
    asked,
    held,
    waiting: (jobId: string) => queues.get(`quiltor-relay:${jobId}`)?.length ?? 0,
    /** Holds a job's lock as another tab would, until the returned function is called. */
    async holdElsewhere(jobId: string): Promise<() => void> {
      let letGo: () => void = () => {};
      const until = new Promise<void>((resolve) => {
        letGo = resolve;
      });
      void request(`quiltor-relay:${jobId}`, {}, () => until);
      await Promise.resolve();
      asked.length = 0;
      return letGo;
    },
  };
}
