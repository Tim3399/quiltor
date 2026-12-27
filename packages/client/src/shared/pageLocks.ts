/**
 * Which pages of this browser are open, told by a lock each page holds under its id (T-427,
 * T-585). The browser lets go of the lock when the page is gone, however it went. `prefix` keeps
 * the uses apart. Without the lock API (an insecure context) no page counts as open.
 */

/** `randomUUID` exists on secure origins only, `getRandomValues` always. */
export function newRandomId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export function locks(): LockManager | undefined {
  return globalThis.navigator?.locks;
}

/**
 * Says that this page is open, until the returned function is called or the page is gone.
 * `onHeld` runs once the browser holds the lock for it, and never without the lock API.
 */
export function holdPageLock(prefix: string, page: string, onHeld?: () => void): () => void {
  let release: () => void = () => undefined;
  const gone = new Promise<void>((resolve) => {
    release = resolve;
  });
  locks()
    ?.request(`${prefix}${page}`, () => {
      onHeld?.();
      return gone;
    })
    .catch(() => undefined);
  return release;
}

export async function pagesWithLock(prefix: string): Promise<ReadonlySet<string>> {
  try {
    const { held = [] } = (await locks()?.query()) ?? {};
    return new Set(
      held
        .map(({ name }) => name ?? "")
        .filter((name) => name.startsWith(prefix))
        .map((name) => name.slice(prefix.length)),
    );
  } catch {
    return new Set();
  }
}
