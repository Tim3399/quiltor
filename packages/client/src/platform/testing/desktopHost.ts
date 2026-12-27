/** What the page wrote to the port: the key it holds and the request. */
export interface Written {
  key: string;
  request: { id: string; operation: string; payload: Record<string, unknown> };
}

// Rises over a whole test file, as the client keeps the highest number it has seen.
let number = 0;

/** Sends a message to the page as the desktop host does (`port.py`, `event_script`); says whether
 * a request in the page still waited for it. */
export function tellPage(message: unknown): boolean {
  const detail = JSON.stringify(message);
  return !window.dispatchEvent(new CustomEvent("quiltor:native", { cancelable: true, detail }));
}

export function nextGreeting(): { number: number; key: string } {
  number += 1;
  return { number, key: `key-${number}` };
}

/** Puts a port into the page that hands every write to `receive`; `kept` is the page's own copy. */
export function installPort(receive: (written: Written) => void): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  const state = new Proxy(kept, {
    set(target, name, value) {
      const pageOnly = String(name).startsWith("__pywebviewHaltUpdate__");
      target[String(name).replace("__pywebviewHaltUpdate__", "")] = value;
      if (!pageOnly) receive(value as Written);
      return true;
    },
  });
  window.pywebview = { state };
  return kept;
}

/** The desktop window's host for a gateway's test: checks the key and answers with `invoke`. */
export function installDesktopHost(invoke: (request: never) => unknown): void {
  const greeting = nextGreeting();
  installPort(({ key, request }) => {
    const { id } = request;
    if (key !== greeting.key) {
      tellPage({ kind: "refused", id, answer: null, greeting });
      return;
    }
    tellPage({ kind: "accepted", id });
    void Promise.resolve(invoke(request as never)).then((answer) =>
      tellPage({ kind: "answer", id, answer }),
    );
  });
}

/** A window whose bridge has broken off: nothing can be handed to it. */
export function installBrokenHost(): void {
  installPort(() => {
    throw new Error("C:/private/traceback.py:42");
  });
}
