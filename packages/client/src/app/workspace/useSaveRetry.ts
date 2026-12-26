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
  // A save that failed again waits on; one that was saved or edited in between begins anew. A
  // retry passes through "saving" on its way to failing again: that keeps the count (F-427-13).
  const key = failing.join(",");
  const settled =
    !key && !(Object.keys(saves) as F[]).some((family) => saves[family].phase === "saving");
  const latestRef = useLatest({ saves, mayRetry });
  const attempt = useRef(0);

  useEffect(() => {
    if (settled) attempt.current = 0;
  }, [settled]);

  useEffect(() => {
    if (!key) return;
    const families = key.split(",") as F[];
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
    window.addEventListener("online", tryAgain);
    // Shown again; being hidden tries nothing.
    document.addEventListener("visibilitychange", tryAgain);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("online", tryAgain);
      document.removeEventListener("visibilitychange", tryAgain);
    };
  }, [key]);
}
