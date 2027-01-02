import { holdPageLock, locks, pagesWithLock } from "../../shared/pageLocks";

export { newRandomId } from "../../shared/pageLocks";

/**
 * Which pages of Quiltor are open in this browser (T-427). A page holds a lock under its id for
 * as long as it lives; the browser lets go of it when the page is gone, however it went. The
 * draft of an open page is not offered to another one: its author is still working on it.
 *
 * Without the lock API (an insecure context) no page counts as open. A draft may then be offered
 * that is still being worked on; taking it over ends in the comparison in one of the two pages,
 * never in silent overwriting.
 */

const LOCK = "quiltor-draft:";

/** Whether this browser can say which pages are open; without it no page counts as open. */
export function canTellOpenPages(): boolean {
  return locks() !== undefined;
}

/**
 * Says that this page is open, until the returned function is called or the page is gone.
 * `onHeld` runs once the browser holds the lock for it, and never without the lock API.
 */
export function holdPage(page: string, onHeld?: () => void): () => void {
  return holdPageLock(LOCK, page, onHeld);
}

/**
 * Resolves once `page` is no longer open (T-484). The lock is asked for and let go of at once,
 * so it is never held against the page itself, or against one that wants it after. A browser
 * may let go of a page that was reloaded long after the new one is there; there is no time
 * limit, only `signal`, which ends the wait with an AbortError.
 */
export function whenClosed(page: string, signal: AbortSignal): Promise<void> {
  const manager = locks();
  if (!manager) return Promise.resolve();
  return manager.request(`${LOCK}${page}`, { signal }, () => undefined);
}

export function openPages(): Promise<ReadonlySet<string>> {
  return pagesWithLock(LOCK);
}
