import { sleep } from "../../shared/sleep";

export function abortError(): DOMException {
  return new DOMException("The operation was aborted.", "AbortError");
}

/** Waits `ms`; an abort ends the wait with an AbortError. */
export async function delay(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (!(await sleep(ms, signal ?? undefined))) throw abortError();
}
