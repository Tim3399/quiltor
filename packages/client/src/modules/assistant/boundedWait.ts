// Waits for work that may never answer (T-576): whoever waits is let go, by an abort or a time
// limit, and what the work still gives after that is not read.

function race<T>(
  work: () => Promise<T>,
  signal: AbortSignal,
  limit?: { ms: number; late: T },
): Promise<T> {
  // An abort that is already past fires no event any more (T-411).
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const end = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    };
    const stop = () => {
      end();
      reject(signal.reason);
    };
    if (limit) {
      timer = setTimeout(() => {
        end();
        resolve(limit.late);
      }, limit.ms);
    }
    signal.addEventListener("abort", stop, { once: true });
    // The work starts at once, in the caller's own step; one that throws rejects like any other.
    new Promise<T>((begun) => begun(work())).then(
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
 * Starts `work` at once and gives what it gives, or `late` once `ms` have passed; rejects on an abort. Work that throws at once
 * rejects at once, and leaves no timer behind.
 */
export function within<T>(
  work: () => Promise<T>,
  ms: number,
  late: T,
  signal: AbortSignal,
): Promise<T> {
  return race(work, signal, { ms, late });
}

/** What `work` gives, however long it takes; rejects on an abort. */
export function untilAborted<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  return race(work, signal);
}
