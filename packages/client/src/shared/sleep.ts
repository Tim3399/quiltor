/**
 * Waits `ms`, or less when `signal` aborts: says whether the whole time has passed. What an abort
 * means is the caller's: some go on, some throw. One that came first fires no event any more, so
 * it is asked for before the wait (T-411).
 */
export function sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const end = (passed: boolean) => {
      globalThis.clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      resolve(passed);
    };
    const abort = () => end(false);
    const timer = globalThis.setTimeout(() => end(true), ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}
