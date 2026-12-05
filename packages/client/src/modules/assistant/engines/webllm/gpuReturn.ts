import { browserWebGpu, currentGpuState, type GpuState } from "./webgpu";

// After a driver reset Chromium may refuse this host a GPU for two minutes: requestAdapter gives
// null, and nothing tells that from a device without one -- except that this page had an adapter
// or an engine before (T-433, R-T-433). Asking again neither lifts nor extends the refusal.
//
// PLACEHOLDERS, derived from Chromium's source and not measured: phase 2 sets all four.

/** Chromium forgets a reset after 120 s; with a reserve, longer than that is not the refusal. */
const GPU_RETURN_LIMIT_MS = 130_000;
/**
 * How far into a ticket a load may still begin. The server waits 300 s for an answer
 * (ANSWER_SECONDS), and the load and the whole part must fit into what is left. A ticket that
 * cannot make it is answered at once instead: the server gives the part one more ticket with 300 s
 * of its own, and that one goes on waiting. A ticket held beyond its time would leave the next
 * one lying, which ends the job (client_unavailable).
 */
const LATEST_LOAD_MS = 150_000;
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
  /** Wait until the GPU is there, at most as long as this ticket allows. */
  back(signal: AbortSignal, ticketStartedAt: number): Promise<GpuReturn>;
};

export function createGpuWatch({
  state = () => currentGpuState(),
  hadAdapter = () => browserWebGpu(),
}: {
  state?: () => Promise<GpuState>;
  /** Whether this page found an adapter when it first asked. */
  hadAdapter?: () => Promise<boolean>;
} = {}): GpuWatch {
  let seen = false;
  // Since when the GPU is away; kept over the tickets of one absence, so they wait once together.
  let goneSince: number | null = null;
  return {
    worked() {
      seen = true;
      // An engine runs, so the GPU is there, whether or not anyone asked (T-433).
      goneSince = null;
    },
    async back(signal, ticketStartedAt) {
      let waited = false;
      for (;;) {
        signal.throwIfAborted();
        const found = await state();
        signal.throwIfAborted();
        if (found === "ready") {
          seen = true;
          goneSince = null;
          return waited ? "returned" : "ready";
        }
        if (!seen && !(await hadAdapter())) return "never";
        if (found !== "missing") return found === "software" ? "gone" : "never";
        const now = performance.now();
        goneSince ??= now;
        const away = now - goneSince;
        const wait = away < QUICK_MS ? QUICK_POLL_MS : POLL_MS;
        if (away + wait > GPU_RETURN_LIMIT_MS) return "gone";
        if (now + wait - ticketStartedAt > LATEST_LOAD_MS) return "gone";
        await pause(wait, signal);
        waited = true;
      }
    },
  };
}
