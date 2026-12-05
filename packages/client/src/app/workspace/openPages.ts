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

/** `randomUUID` exists on secure origins only, `getRandomValues` always. */
export function newPageId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

function locks(): LockManager | undefined {
  return globalThis.navigator?.locks;
}

/** Says that this page is open, until the returned function is called or the page is gone. */
export function holdPage(page: string): () => void {
  let release: () => void = () => undefined;
  const gone = new Promise<void>((resolve) => {
    release = resolve;
  });
  locks()
    ?.request(`${LOCK}${page}`, () => gone)
    .catch(() => undefined);
  return release;
}

export async function openPages(): Promise<ReadonlySet<string>> {
  try {
    const { held = [] } = (await locks()?.query()) ?? {};
    return new Set(
      held
        .map(({ name }) => name ?? "")
        .filter((name) => name.startsWith(LOCK))
        .map((name) => name.slice(LOCK.length)),
    );
  } catch {
    return new Set();
  }
}
