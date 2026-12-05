import { useEffect, useRef } from "react";
import { ApplicationGatewayError, NetworkFailure } from "../../platform";
import { useLatest } from "../../shared/hooks/useLatest";

/**
 * Tries a failed save again on its own once the connection may be back (T-427, plan 2.7): when
 * the browser says it is online, when the page is shown again, and 5, 15 and 30 s after the
 * failure, then every 60 s, as long as the page is visible. `navigator.onLine` alone says
 * nothing about the server -- a local server may be gone with the network still there.
 *
 * Only for failures the server did not decide: the connection, or a proxy or gateway without a
 * server behind it (502, 503, 504). Never for a session that ended, a conflict, an account over
 * its limit or any other refusal. A retry is the same save as the button's, against the version
 * the page knows; `flush` never runs two at once.
 */

const AFTER_MS = [5_000, 15_000, 30_000];
const THEN_EVERY_MS = 60_000;
const GATEWAY_STATUS = new Set([502, 503, 504]);

const ids = new WeakMap<object, number>();
let lastId = 0;
function idOf(failure: unknown): number {
  if (typeof failure !== "object" || failure === null) return 0;
  let id = ids.get(failure);
  if (id === undefined) {
    lastId += 1;
    id = lastId;
    ids.set(failure, id);
  }
  return id;
}

export function isRetryableFailure(reason: unknown): boolean {
  return (
    reason instanceof NetworkFailure ||
    (reason instanceof ApplicationGatewayError &&
      reason.status !== undefined &&
      GATEWAY_STATUS.has(reason.status))
  );
}

export interface RetryableSave {
  phase: string;
  failure: unknown;
  retry: () => void;
}

export function useSaveRetry<F extends string>(
  saves: Readonly<Record<F, RetryableSave>>,
  /** Whether the family may be tried again right now: not held, not being decided, … */
  mayRetry: (family: F) => boolean,
): void {
  const failing = (Object.keys(saves) as F[]).filter(
    (family) => saves[family].phase === "error" && isRetryableFailure(saves[family].failure),
  );
  // A new failure, also of a retry, starts the next wait.
  const key = failing.map((family) => `${family}:${idOf(saves[family].failure)}`).join(",");
  const latestRef = useLatest({ saves, mayRetry });
  const attempt = useRef(0);

  useEffect(() => {
    if (!key) {
      attempt.current = 0;
      return;
    }
    const families = key.split(",").map((entry) => entry.split(":")[0]) as F[];
    const tryAgain = () => {
      if (document.visibilityState !== "visible") return;
      const { saves: current, mayRetry: may } = latestRef.current;
      for (const family of families) if (may(family)) current[family].retry();
    };
    // Waits on, also where the page was hidden when its turn came.
    let timer: number | undefined;
    const schedule = () => {
      timer = window.setTimeout(() => {
        attempt.current += 1;
        tryAgain();
        schedule();
      }, AFTER_MS[attempt.current] ?? THEN_EVERY_MS);
    };
    schedule();
    const shown = () => {
      if (document.visibilityState === "visible") tryAgain();
    };
    window.addEventListener("online", tryAgain);
    document.addEventListener("visibilitychange", shown);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("online", tryAgain);
      document.removeEventListener("visibilitychange", shown);
    };
  }, [key]);
}
