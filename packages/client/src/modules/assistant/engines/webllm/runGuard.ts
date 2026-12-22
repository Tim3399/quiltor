import type { WebllmEngine, WebllmRuntime } from "./webllmTypes";

// Which loads and generations a page did not live to finish (T-585). On a device with too little
// memory the browser ends the tab while the model loads; the next page would take its open job up,
// load the model again and be ended again. So a page leaves a mark while it works, and the next one
// finds it and starts nothing by itself.
//
// The mark lies in the browser's storage, which all tabs share. Whether its page still works is
// told by a lock of the same name, which the browser lets go of however the page ended.

const PREFIX = "quiltor-webllm-run:";
const INDEX = "quiltor-webllm-runs";

type Preferences = {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
};

export interface RunGuard {
  /** Works while the mark stands; a page that ends meanwhile leaves it behind. */
  run<T>(work: () => Promise<T>): Promise<T>;
  /** Asks whether an earlier page ended at work, and nothing was started here since. */
  check(): Promise<boolean>;
  /** What `check` found last, as a store for the panel. */
  interrupted(): boolean;
  subscribe(listener: () => void): () => void;
}

export function createRunGuard(preferences: Preferences, page: string): RunGuard {
  let running = 0;
  let leaving = false;
  let found = false;
  let release: () => void = () => {};
  const listeners = new Set<() => void>();

  const read = (): string[] => {
    try {
      const pages: unknown = JSON.parse(preferences.get(INDEX) ?? "[]");
      return Array.isArray(pages) ? pages.filter((entry) => typeof entry === "string") : [];
    } catch {
      return [];
    }
  };
  const write = (pages: string[]) => {
    try {
      if (pages.length) preferences.set(INDEX, JSON.stringify(pages));
      else preferences.remove(INDEX);
    } catch {
      // Storage blocked or full: then the next page knows nothing of this one.
    }
  };
  const setFound = (next: boolean) => {
    if (found === next) return;
    found = next;
    for (const listener of listeners) listener();
  };

  /** The marked pages that are gone. Without locks no page counts as open. */
  const ended = async (): Promise<string[]> => {
    const pages = read().filter((entry) => entry !== page);
    if (!pages.length) return [];
    try {
      const { held = [] } = (await globalThis.navigator?.locks?.query()) ?? {};
      const open = new Set(held.map(({ name }) => name));
      return pages.filter((entry) => !open.has(PREFIX + entry));
    } catch {
      return pages;
    }
  };

  const hold = () => {
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    globalThis.navigator?.locks?.request(PREFIX + page, () => done).catch(() => undefined);
  };

  // A page on its way out keeps its mark whatever still ends in it: that end is the leaving's. Its
  // lock goes at once, because a browser may keep a left page's lock for a while.
  globalThis.addEventListener?.("pagehide", () => {
    leaving = true;
    release();
  });
  // Shown again as it was, the page works on or is done: nothing of it was lost.
  globalThis.addEventListener?.("pageshow", (event) => {
    if (!event.persisted) return;
    leaving = false;
    if (running > 0) hold();
    else write(read().filter((entry) => entry !== page));
  });

  return {
    async run(work) {
      running += 1;
      if (running === 1) {
        hold();
        write([...read().filter((entry) => entry !== page), page]);
        // The author, or a job that was not at work when its page ended, started this one: the
        // marks of pages that are gone have said what they had to.
        void ended().then((gone) => {
          if (gone.length) write(read().filter((entry) => !gone.includes(entry)));
        });
        setFound(false);
      }
      try {
        return await work();
      } finally {
        running -= 1;
        if (running === 0 && !leaving) {
          write(read().filter((entry) => entry !== page));
          release();
        }
      }
    },
    async check() {
      const gone = (await ended()).length > 0;
      setFound(gone && running === 0);
      return found;
    },
    interrupted: () => found,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** The runtime with every load, and every generation of the engine it loads, under the guard. */
export function guardedRuntime(runtime: WebllmRuntime, guard: RunGuard): WebllmRuntime {
  return {
    ...runtime,
    async load(onProgress) {
      const engine = await guard.run(() => runtime.load(onProgress));
      const create: WebllmEngine["chat"]["completions"]["create"] = (request) =>
        guard.run(() => engine.chat.completions.create(request));
      return {
        chat: { completions: { create } },
        interruptGenerate: () => engine.interruptGenerate(),
        unload: () => engine.unload(),
      };
    },
  };
}
