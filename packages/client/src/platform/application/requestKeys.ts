import { ApplicationGatewayError, NetworkFailure } from "./errors";

/** The key of one create or import request: a repeat of it, after a lost answer, carries the same one (T-431). */
export function newRequestKey(): string {
  const id = globalThis.crypto?.randomUUID?.();
  if (id) return id;
  const bytes = new Uint8Array(16);
  globalThis.crypto?.getRandomValues?.(bytes);
  if (!bytes.some(Boolean)) {
    for (let index = 0; index < bytes.length; index++) bytes[index] = Math.random() * 256;
  }
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Whether the server may have done what was asked although the call failed: the connection was
 * lost, the answer came from something in between (a 5xx without a code of the server), or it
 * could not be read. A failure the server names itself is a known outcome (T-446, T-447).
 */
export function isOutcomeUnknown(reason: unknown): boolean {
  if (reason instanceof NetworkFailure) return true;
  return (
    reason instanceof ApplicationGatewayError &&
    (reason.code === "unavailable" || reason.code === "invalid_response")
  );
}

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
