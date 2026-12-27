import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { ApplicationGatewayError, NetworkFailure } from "../../platform/application/errors";
import type { SavePhase } from "../../shared";
import { useLatest } from "../../shared/hooks/useLatest";

// The request id is what an operator searches the server log for; code says what failed.
function reportSaveFailure(reason: unknown): void {
  const gateway = reason instanceof ApplicationGatewayError ? reason : null;
  console.warn("save failed", {
    code: gateway?.code ?? "unknown",
    requestId: gateway?.requestId,
  });
}

/** The server request id of a failed save, when the failure carries one. */
function saveFailureRequestId(failure: unknown): string | undefined {
  return failure instanceof ApplicationGatewayError ? failure.requestId : undefined;
}

const DEFAULT_AUTOSAVE_DELAY_MS = 800;

/** The session ended while the page was open: the server answers every request with 401. */
export function isSessionEnded(reason: unknown): boolean {
  return (
    reason instanceof ApplicationGatewayError &&
    (reason.code === "auth.unauthenticated" || reason.category === "unauthorized")
  );
}

/** How often, and how many times, a save the server forbade is tried again. */
const FORBIDDEN_RETRY_MS = 3000;
const FORBIDDEN_RETRIES = 40;

/**
 * Refused for now: while a PDF is made, a desktop window in private mode holds the print
 * page's read-only session until the export's answer brings its own back (T-555).
 */
function isForbidden(reason: unknown): boolean {
  return reason instanceof ApplicationGatewayError && reason.code === "auth.forbidden";
}

/** The account is over its world limit (S268-9, F-268-18): the server refuses the save. */
function isWorldQuota(reason: unknown): boolean {
  return reason instanceof ApplicationGatewayError && reason.code === "world.quota";
}

/**
 * The world itself is missing: deleted on another device, in the trash, or an expired preview
 * (T-528). Told by the server's own code: a 404 of a proxy, or of a server without this route,
 * says nothing about the world.
 */
function isWorldMissing(reason: unknown): boolean {
  return reason instanceof ApplicationGatewayError && reason.code === "request.not_found";
}

/**
 * Whether a refused or unanswered save is one to keep a draft for (T-427): the session ended,
 * the account is over its limit, the world is missing, the connection is gone, or the server --
 * or a proxy without one behind it -- answers with an error of its own. Not a conflict: that has
 * its comparison.
 */
export function keepsDraft(reason: unknown): boolean {
  return (
    isSessionEnded(reason) ||
    isWorldQuota(reason) ||
    isWorldMissing(reason) ||
    reason instanceof NetworkFailure ||
    (reason instanceof ApplicationGatewayError && reason.category === "unavailable")
  );
}

/** Why this is a moment to keep the unsaved value on the device. */
export type UnsavedCause =
  | { kind: "failed"; reason: unknown }
  /** A save has been out for long, and what is typed meanwhile is nowhere else. */
  | { kind: "pending" }
  /** The page is going or hidden; nothing may be awaited any more. */
  | { kind: "leaving" };

const BUSY_RETRY_MS = 5000;
const BUSY_RETRY_MAX_MS = 60_000;
const BUSY_RETRIES = 10;
const isBusy = (reason: unknown) =>
  reason instanceof ApplicationGatewayError &&
  (reason.code === "server.busy" || reason.status === 503);

/** A save that has not answered by then may never do so: a hanging connection fails nothing. */
const KEEP_AFTER_PENDING_MS = 3000;

export interface AutosaveOptions<T> {
  /** `unsaved` is the newest value the server has not confirmed; it stays in memory and dirty. */
  onUnsaved?: (unsaved: T, cause: UnsavedCause) => void;
  /** Everything is saved: a draft kept on the device is no longer needed. */
  onSaved?: (saved: T) => void;
}

export function useAutosave<T>(
  value: T | null,
  save: (value: T) => Promise<unknown>,
  delay = DEFAULT_AUTOSAVE_DELAY_MS,
  options: AutosaveOptions<T> = {},
) {
  const { t } = useI18n();
  // Read only, inside the save drain: the newest callbacks without restarting it.
  const optionsRef = useLatest(options);
  // The last failure was the session ending; SaveStatus offers to sign in again.
  const [signInRequired, setSignInRequired] = useState(false);
  const [phase, setPhase] = useState<SavePhase>("idle");
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [failure, setFailure] = useState<unknown>(null);
  const timer = useRef<number | undefined>(undefined);
  const latest = useRef(value);
  const pending = useRef<Promise<void> | null>(null);
  const dirty = useRef(false);
  const initialized = useRef(false);
  const acceptedReplacement = useRef<T | null>(null);
  // Not useLatest, deliberately (T-17 F-17-2): `latest` has two writers. The render gives it
  // the current value; replace() gives it the server-confirmed `persisted`, and flush(),
  // resolve() and the timer compare against that before the next render. An assignment in an
  // insertion effect would overwrite the handler's value with the prop at the next commit
  // whenever the caller does not re-render with `persisted` at once -- a new window in the
  // save path for a purely formal gain. Covered by "resolves the persisted value right after a
  // replace…" and the test after it.
  // eslint-disable-next-line react-hooks/refs -- two writers (render and replace) by design, F-17-2; see above
  latest.current = value;

  const settled = useCallback(() => {
    setSignInRequired(false);
    if (latest.current) optionsRef.current.onSaved?.(latest.current);
  }, []);
  const overdue = useRef(false);
  const overdueTimer = useRef<number | undefined>(undefined);
  const changeTimer = useRef<number | undefined>(undefined);
  const reportUnsaved = useCallback((cause: UnsavedCause) => {
    if (latest.current && dirty.current) optionsRef.current.onUnsaved?.(latest.current, cause);
  }, []);
  const stopWaiting = useCallback(() => {
    clearTimeout(overdueTimer.current);
    clearTimeout(changeTimer.current);
    changeTimer.current = undefined;
    overdue.current = false;
  }, []);
  /** `run`, with the unsaved value reported once it takes too long, and after that its changes. */
  const watched = useCallback(
    async (run: () => Promise<unknown>) => {
      stopWaiting();
      overdueTimer.current = window.setTimeout(() => {
        overdue.current = true;
        reportUnsaved({ kind: "pending" });
      }, KEEP_AFTER_PENDING_MS);
      try {
        await run();
      } finally {
        stopWaiting();
      }
    },
    [reportUnsaved, stopWaiting],
  );
  useEffect(() => stopWaiting, [stopWaiting]);
  const failed = useCallback(
    (reason: unknown) => {
      reportSaveFailure(reason);
      setError(reason instanceof Error ? reason.message : t("saveFailed"));
      setFailure(reason);
      setPhase("error");
      setSignInRequired(isSessionEnded(reason));
      reportUnsaved({ kind: "failed", reason });
    },
    [t, reportUnsaved],
  );

  const flush = useCallback((): Promise<void> => {
    clearTimeout(timer.current);
    if (pending.current) return pending.current;
    if (!latest.current || !dirty.current) return Promise.resolve();
    // All explicit callers await the same drain, including edits made while a save is out.
    // Defer execution until the promise is registered, even if save throws synchronously.
    pending.current = Promise.resolve().then(async () => {
      try {
        while (latest.current && dirty.current) {
          const snapshot = latest.current;
          setPhase("saving");
          setError("");
          setFailure(null);
          await watched(() => save(snapshot));
          if (latest.current === snapshot) dirty.current = false;
        }
        setSavedAt(Date.now());
        setPhase("saved");
        settled();
      } catch (reason) {
        failed(reason);
        throw reason;
      } finally {
        pending.current = null;
      }
    });
    return pending.current;
  }, [save, settled, failed, watched]);
  // Read only, by the debounce timer, which must run the flush of the latest render.
  const flushRef = useLatest(flush);
  const forbiddenRetries = useRef(0);
  useEffect(() => {
    if (phase === "saved") forbiddenRetries.current = 0;
    if (!isForbidden(failure) || forbiddenRetries.current >= FORBIDDEN_RETRIES) return;
    const again = window.setTimeout(() => {
      forbiddenRetries.current += 1;
      void flushRef.current().catch(() => undefined);
    }, FORBIDDEN_RETRY_MS);
    return () => clearTimeout(again);
  }, [failure, phase]);

  // A busy server says "in a moment": the save is tried again by itself, further apart
  // each time.
  const busyRetries = useRef(0);
  useEffect(() => {
    if (phase === "saved") busyRetries.current = 0;
    if (!isBusy(failure) || busyRetries.current >= BUSY_RETRIES) return;
    const wait = Math.min(BUSY_RETRY_MAX_MS, BUSY_RETRY_MS * 2 ** busyRetries.current);
    const again = window.setTimeout(() => {
      busyRetries.current += 1;
      void flushRef.current().catch(() => undefined);
    }, wait);
    return () => clearTimeout(again);
  }, [failure, phase]);

  useEffect(() => {
    if (!value) return;
    if (acceptedReplacement.current === value) {
      acceptedReplacement.current = null;
      initialized.current = true;
      return;
    }
    if (!initialized.current) {
      initialized.current = true;
      return;
    }
    dirty.current = true;
    setPhase("dirty");
    if (overdue.current && changeTimer.current === undefined) {
      changeTimer.current = window.setTimeout(() => {
        changeTimer.current = undefined;
        reportUnsaved({ kind: "pending" });
      }, delay);
    }
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void flushRef.current().catch(() => undefined), delay);
    return () => clearTimeout(timer.current);
  }, [value, delay, reportUnsaved]);

  useEffect(() => {
    const leaving = () => reportUnsaved({ kind: "leaving" });
    const hidden = () => {
      if (document.visibilityState === "hidden") leaving();
    };
    window.addEventListener("pagehide", leaving);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("pagehide", leaving);
      document.removeEventListener("visibilitychange", hidden);
    };
  }, [reportUnsaved]);

  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (phase === "dirty" || phase === "saving" || phase === "error") event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [phase]);

  // UI retries report failure through SaveStatus; dependent operations use rejecting flush.
  const retry = useCallback(() => flush().catch(() => undefined), [flush]);
  const resolve = useCallback(
    (snapshot: T, saveExpected: (snapshot: T) => Promise<unknown>): Promise<void> => {
      clearTimeout(timer.current);
      if (pending.current) return pending.current;
      if (latest.current !== snapshot) return Promise.reject(new Error(t("recoveryDraftChanged")));
      pending.current = Promise.resolve().then(async () => {
        try {
          setPhase("saving");
          setError("");
          setFailure(null);
          await watched(() => saveExpected(snapshot));
          if (latest.current === snapshot) dirty.current = false;
          while (latest.current && dirty.current) {
            const next = latest.current;
            await watched(() => save(next));
            if (latest.current === next) dirty.current = false;
          }
          setSavedAt(Date.now());
          setPhase("saved");
          settled();
        } catch (reason) {
          failed(reason);
          throw reason;
        } finally {
          pending.current = null;
        }
      });
      return pending.current;
    },
    [save, settled, failed, watched, t],
  );
  const replace = useCallback((expected: T, persisted: T): boolean => {
    if (pending.current || latest.current !== expected) return false;
    clearTimeout(timer.current);
    latest.current = persisted;
    acceptedReplacement.current = persisted;
    dirty.current = false;
    setError("");
    setFailure(null);
    setSignInRequired(false);
    setSavedAt(Date.now());
    setPhase("saved");
    return true;
  }, []);
  // The next value is loaded, not edited: it must not count as a change to save.
  const accept = useCallback((loaded: T) => {
    acceptedReplacement.current = loaded;
  }, []);
  // Drop all save state when the documents leave. Refuses while a save is still out.
  // `onScreen` keeps the current value as the baseline: the documents stay visible, so the
  // next change is an edit that must reach `save` (and beforeunload), not a fresh load.
  const discard = useCallback(({ onScreen = false }: { onScreen?: boolean } = {}): boolean => {
    if (pending.current) return false;
    clearTimeout(timer.current);
    dirty.current = false;
    acceptedReplacement.current = null;
    if (!onScreen) initialized.current = false;
    setPhase("idle");
    setError("");
    setFailure(null);
    setSignInRequired(false);
    return true;
  }, []);
  const isDirty = useCallback(() => dirty.current, []);
  const errorId = saveFailureRequestId(failure);
  return {
    phase,
    error,
    errorId,
    failure,
    signInRequired,
    savedAt,
    flush,
    retry,
    resolve,
    replace,
    accept,
    discard,
    isDirty,
  };
}
