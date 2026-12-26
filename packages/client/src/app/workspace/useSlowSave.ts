import { useEffect, useState } from "react";
import { ApplicationGatewayError, SAVE_TIMEOUT_CODE } from "../../platform";
import type { SavePhase } from "../../shared";

/**
 * How long a manuscript save may go without an answer before the author is told (D-F-R2-5).
 * Nothing is given up then; the save is given up after MANUSCRIPT_SAVE_TIMEOUT_MS
 * (platform/http/documents.ts).
 */
export const SAVE_SLOW_HINT_MS = 15_000;

/** A save the client gave up waiting for, without the server confirming its text. */
export function isSaveTimeout(reason: unknown): boolean {
  return reason instanceof ApplicationGatewayError && reason.code === SAVE_TIMEOUT_CODE;
}

/**
 * What the author is to be told about a slow manuscript save: "waiting" while one request is out
 * for SAVE_SLOW_HINT_MS without an answer, "given-up" once a save was given up and its arrival not
 * confirmed. The clock is that of the request (F-R2-5-4): saves one after the other, each answered
 * in time, are not slow together. An answer, or a new request, takes it back.
 *
 * @param request the request that is out now, a new value for each; null while none is.
 */
export function useSlowSave(
  request: number | null,
  phase: SavePhase,
  failure: unknown,
): "waiting" | "given-up" | null {
  const [slowFor, setSlowFor] = useState<number | null>(null);
  useEffect(() => {
    if (request === null) return;
    const timer = window.setTimeout(() => setSlowFor(request), SAVE_SLOW_HINT_MS);
    return () => window.clearTimeout(timer);
  }, [request]);
  if (request !== null && slowFor === request) return "waiting";
  if (phase === "error" && isSaveTimeout(failure)) return "given-up";
  return null;
}
