import { gpuSeen } from "./gpuPage";
import { currentGpuState, GPU_RETURN_LIMIT_MS, type GpuState, QUICK_MS } from "./webgpu";

// After a driver reset Chromium may refuse this host a GPU for two minutes: requestAdapter gives
// null, and nothing tells that from a device without one -- except that this page had an adapter
// or an engine before (T-433, R-T-433). Asking again neither lifts nor extends the refusal.
//
// PLACEHOLDERS, derived from Chromium's source and not measured: phase 2 sets these two and the
// two in webgpu.ts.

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
/** The `detail` of an answer given up because the browser did not answer about its GPU (T-576). */
export const GPU_NO_ANSWER = "the browser did not answer about the GPU";
/** The `detail` of a generation the GPU gave no answer to within its limit (D-576F-4). */
export const GPU_SILENT = "the GPU did not answer the generation";

/**
 * How long one question about the GPU may take (T-576). requestAdapter has no deadline of its
 * own: a question that is never answered would hold the wait, and with it the ticket and the
 * relay loop behind it, without end. A round whose question is over this goes on as without a GPU;
 * the question stays open and the next round asks anew, so a late answer counts (F-576-3) and a
 * lost one blocks nothing (F-576-4). A wait whose last question went unanswered ends with that
 * reason. Placeholder, not measured: an answer took at most about one second on a Mac
 * (D-576-1). A wait thus ends at the latest GPU_RETURN_LIMIT_MS plus two questions (the GPU's
 * state and, on a page that never saw one, the earlier adapter) after it began.
 */
export const ASK_LIMIT_MS = 10_000;

/**
 * How many unanswered questions about the GPU's state one wait keeps in its race (F-576-4). A
 * round over ASK_LIMIT_MS adds one, so a wait of GPU_RETURN_LIMIT_MS would hold up to nine; the
 * oldest beyond this is dropped from the race, its answer no longer read. Questions answered
 * after one in the race was are dropped too.
 */
export const OPEN_QUESTIONS = 3;

/** Until when, on the clock of performance.now(), a ticket granted this long may start a load. */
export function latestLoad(answerBySeconds: number = DEFAULT_ANSWER_SECONDS): number {
  return performance.now() + answerBySeconds * 1000 - LOAD_AND_PART_MS;
}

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
 * The answer of `question`, or `late` once `ms` have passed; rejects on an abort (T-576). A
 * question that throws at once rejects at once, and leaves no timer behind.
 */
function within<T>(
  question: () => Promise<T>,
  ms: number,
  late: T,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const end = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    };
    const timer = setTimeout(() => {
      end();
      resolve(late);
    }, ms);
    const stop = () => {
      end();
      reject(signal.reason);
    };
    signal.addEventListener("abort", stop, { once: true });
    Promise.resolve()
      .then(question)
      .then(
        (answer) => {
          end();
          resolve(answer);
        },
        (error) => {
          end();
          reject(error);
        },
      );
  });
}

/**
 * `ready`: load now. `returned`: the same, after a wait. `gone`: there was a GPU and it did not
 * come back in time, or only a software one did. `silent`: the same, but the browser's last
 * question about the GPU was never answered. `never`: this page never had one, so the load itself
 * reports what is missing.
 */
type GpuReturn = "ready" | "returned" | "gone" | "silent" | "never";

export type GpuWatch = {
  /** An engine runs here: the GPU was seen, and an earlier absence is over. */
  worked(): void;
  /** Wait until the GPU is there, at most until this ticket's `latest` moment for a load. */
  back(signal: AbortSignal, latest: number): Promise<GpuReturn>;
};

export function createGpuWatch({
  state = () => currentGpuState(),
  hadAdapter = gpuSeen,
  onWaiting = () => {},
}: {
  state?: () => Promise<GpuState>;
  /** Whether this page ever found a hardware adapter, on loading or since (T-448). */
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
        // Whether the last question went unanswered: the reason the wait ends with.
        let silent = false;
        // The questions about the GPU's state without an answer yet, newest first. Each round asks
        // anew and takes the first answer of any of them: a late one counts (F-576-3), and a lost
        // one does not hold the answers of the questions after it (F-576-4).
        let open: Promise<GpuState>[] = [];
        const ask = async (): Promise<GpuState> => {
          const question = state();
          open = [question, ...open].slice(0, OPEN_QUESTIONS);
          const race = Promise.race(open);
          const found = await within<GpuState | null>(() => race, ASK_LIMIT_MS, null, signal);
          if (found !== null) open = [];
          silent = found === null;
          return found ?? "missing";
        };
        const away = (): GpuReturn => (silent ? "silent" : "gone");
        for (;;) {
          signal.throwIfAborted();
          // The absence counts from the question, so an unanswered one adds no time to the bound.
          const asked = performance.now();
          const found = await ask();
          signal.throwIfAborted();
          if (found === "ready") {
            seen = true;
            over();
            if (!waited) return "ready";
            // A hidden page's timers run late, up to a minute: the GPU is back, but this ticket's
            // time for a load is over (F-433-1). The next one loads at once.
            return performance.now() > latest ? "gone" : "returned";
          }
          // An unanswered question counts as a page that had a GPU: the wait, which is bounded,
          // decides, not a load that could only fail. It is the last question then, and its
          // silence the reason.
          if (!seen) {
            const had = await within<boolean | null>(hadAdapter, ASK_LIMIT_MS, null, signal);
            if (had === false) return "never";
            if (had === null) silent = true;
          }
          if (found !== "missing") return found === "software" ? "gone" : "never";
          const now = performance.now();
          goneSince ??= asked;
          const since = now - goneSince;
          const wait = since < QUICK_MS ? QUICK_POLL_MS : POLL_MS;
          if (since + wait > GPU_RETURN_LIMIT_MS) return away();
          if (now + wait > latest) return away();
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
