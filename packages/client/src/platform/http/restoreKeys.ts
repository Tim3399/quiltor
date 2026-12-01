import { isOutcomeUnknown, newRequestKey } from "./request";

/** As long as the server's answer to the first click may still be looked for. */
const KEPT_MS = 10 * 60 * 1000;

/**
 * The request keys of restores, one per target (T-446). The browser repeats a POST whose
 * connection died, with the same key, and the server runs it once. A second click runs on its
 * own, unless the outcome of the first is unknown: then it carries the first one's key and gets
 * its answer instead of replacing what was saved in between.
 */
export class RestoreKeys {
  private readonly kept = new Map<string, { key: string; until: number }>();

  async attempt<T>(target: string, send: (key: string) => Promise<T>): Promise<T> {
    const earlier = this.kept.get(target);
    const entry =
      earlier && Date.now() < earlier.until
        ? earlier
        : { key: newRequestKey(), until: Date.now() + KEPT_MS };
    this.kept.set(target, entry);
    try {
      const result = await send(entry.key);
      this.kept.delete(target);
      return result;
    } catch (reason) {
      if (!isOutcomeUnknown(reason)) this.kept.delete(target);
      throw reason;
    }
  }
}
