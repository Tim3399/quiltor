import { within } from "./boundedWait";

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

const STUCK = Symbol("stuck");

/** Waits for `save`, but neither beyond SAVE_LIMIT_MS nor beyond an abort. */
export async function onceSaved(save: () => Promise<void>, signal: AbortSignal): Promise<void> {
  const saved = await within<unknown>(save, SAVE_LIMIT_MS, STUCK, signal);
  if (saved === STUCK) throw new SaveStuck();
}
