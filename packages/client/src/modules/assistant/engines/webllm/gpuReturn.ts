import { browserWebGpu, currentGpuState, type GpuState } from "./webgpu";

// After a driver reset Chromium may refuse this host a GPU for two minutes: requestAdapter gives
// null, and nothing tells that from a device without one -- except that this page had an adapter
// or an engine before (T-433, R-T-433). Asking again neither lifts nor extends the refusal.
//
// PLACEHOLDERS, derived from Chromium's source and not measured: phase 2 sets all four.

/** Chromium forgets a reset after 120 s; with a reserve, longer than that is not the refusal. */
const GPU_RETURN_LIMIT_MS = 130_000;
/** What the server grants an answer when a ticket does not say (ANSWER_SECONDS). */
const DEFAULT_ANSWER_SECONDS = 300;
/**
 * What a load and the whole part need of a ticket's time: no load begins later. A ticket that
 * cannot make it is answered at once instead: the server gives the part one more ticket with 300 s
 * of its own, and that one goes on waiting. A ticket held beyond its time would leave the next
 * one lying, which ends the job (client_unavailable).
 */
const LOAD_AND_PART_MS = 150_000;
/** The `detail` of an answer given up for the GPU; the conversation has words for it. */
export const GPU_NOT_BACK = "the GPU has not come back yet";

/** Until when, on the clock of performance.now(), a ticket granted this long may start a load. */
export function latestLoad(answerBySeconds: number = DEFAULT_ANSWER_SECONDS): number {
  return performance.now() + answerBySeconds * 1000 - LOAD_AND_PART_MS;
}

/** Where only the device was lost the GPU is back within seconds. */
const QUICK_MS = 15_000;
const QUICK_POLL_MS = 3_000;
const POLL_MS = 5_000;

export function pause(ms: number, signal: AbortSignal): Promise<void> {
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

/**
 * `ready`: load now. `returned`: the same, after a wait. `gone`: there was a GPU and it did not
 * come back in time, or only a software one did. `never`: this page never had one, so the load
 * itself reports what is missing.
 */
type GpuReturn = "ready" | "returned" | "gone" | "never";

export type GpuWatch = {
  /** An engine runs here: the GPU was seen, and an earlier absence is over. */
  worked(): void;
  /** Wait until the GPU is there, at most until this ticket's `latest` moment for a load. */
  back(signal: AbortSignal, latest: number): Promise<GpuReturn>;
};

export function createGpuWatch({
  state = () => currentGpuState(),
  hadAdapter = () => browserWebGpu(),
  onWaiting = () => {},
}: {
  state?: () => Promise<GpuState>;
  /** Whether this page found an adapter when it first asked. */
  hadAdapter?: () => Promise<boolean>;
  /**
   * Called with true when the first ticket begins to wait and false when the last one ends.
   * `again`: this absence was told before, by an earlier ticket; at the end, it is not over.
   */
  onWaiting?: (waiting: boolean, again: boolean) => void;
} = {}): GpuWatch {
  let seen = false;
  // Since when the GPU is away; kept over the tickets of one absence, so they wait once together.
  let goneSince: number | null = null;
  let waiters = 0;
  let told = false;
  const over = () => {
    goneSince = null;
    told = false;
  };
  return {
    worked() {
      seen = true;
      // An engine runs, so the GPU is there, whether or not anyone asked (T-433).
      over();
    },
    async back(signal, latest) {
      let waited = false;
      try {
        return await poll();
      } finally {
        if (waited) {
          waiters -= 1;
          if (waiters === 0) onWaiting(false, told);
        }
      }

      async function poll(): Promise<GpuReturn> {
        for (;;) {
          signal.throwIfAborted();
          const found = await state();
          signal.throwIfAborted();
          if (found === "ready") {
            seen = true;
            over();
            if (!waited) return "ready";
            // A hidden page's timers run late, up to a minute: the GPU is back, but this ticket's
            // time for a load is over (F-433-1). The next one loads at once.
            return performance.now() > latest ? "gone" : "returned";
          }
          if (!seen && !(await hadAdapter())) return "never";
          if (found !== "missing") return found === "software" ? "gone" : "never";
          const now = performance.now();
          goneSince ??= now;
          const away = now - goneSince;
          const wait = away < QUICK_MS ? QUICK_POLL_MS : POLL_MS;
          if (away + wait > GPU_RETURN_LIMIT_MS) return "gone";
          if (now + wait > latest) return "gone";
          if (!waited) {
            waited = true;
            waiters += 1;
            if (waiters === 1) onWaiting(true, told);
            told = true;
          }
          await pause(wait, signal);
        }
      }
    },
  };
}
