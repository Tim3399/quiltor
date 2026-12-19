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
 * Whether the author is to be told that Quiltor answers slowly: a save is out for
 * SAVE_SLOW_HINT_MS without an answer, or it was given up and its arrival not confirmed. An
 * answer, or a new attempt, takes it back.
 */
export function useSlowSave(phase: SavePhase, failure: unknown): boolean {
  const saving = phase === "saving";
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!saving) return;
    const timer = window.setTimeout(() => setSlow(true), SAVE_SLOW_HINT_MS);
    return () => {
      window.clearTimeout(timer);
      setSlow(false);
    };
  }, [saving]);
  return (saving && slow) || (phase === "error" && isSaveTimeout(failure));
}
