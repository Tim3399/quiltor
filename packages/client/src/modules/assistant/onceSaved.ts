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

/** Waits for `save`, but neither beyond SAVE_LIMIT_MS nor beyond an abort. */
export function onceSaved(save: () => Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new SaveStuck()), SAVE_LIMIT_MS);
    const stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    save()
      .then(resolve, reject)
      .finally(() => {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
      });
  });
}
