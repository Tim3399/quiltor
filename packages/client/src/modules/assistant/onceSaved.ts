import { limitWaiting } from "../../platform";
import { untilAborted } from "./boundedWait";

/**
 * How long a request waits for the last changes to be saved (T-585, N11). Under the 60 s after which
 * the manuscript save gives itself up, so the request says so first.
 */
export const SAVE_LIMIT_MS = 45_000;

/** The changes were not saved in time, so nothing was asked. */
export class SaveStuck extends Error {
  constructor() {
    super("The changes were not saved in time.");
    this.name = "SaveStuck";
  }
}

/**
 * Waits for `save`, but neither beyond SAVE_LIMIT_MS nor beyond an abort. The limit stands still
 * while this window makes a PDF: the save is waiting for the export then (T-555).
 */
export async function onceSaved(save: () => Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw signal.reason;
  const given = new AbortController();
  const leave = () => given.abort(signal.reason);
  signal.addEventListener("abort", leave, { once: true });
  const stop = limitWaiting(SAVE_LIMIT_MS, () => given.abort(new SaveStuck()));
  try {
    await untilAborted(save, given.signal);
  } finally {
    stop();
    signal.removeEventListener("abort", leave);
  }
}
