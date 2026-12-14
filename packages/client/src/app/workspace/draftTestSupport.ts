import { quiltorClient } from "../../platform";
import { type DocumentFamily, listDrafts, type PageDraft } from "./draftStore";

/** Drafts as the tests of the app put them down and look for them. */

type Owner = { sub: string; worldId: string };

const INDEX = "quiltor.draft.v1:index:";

/** A draft as it was kept up to 3.26.2; the app itself writes none any more. */
export function seedV1Draft(
  owner: Owner,
  family: DocumentFamily,
  value: unknown,
  baseRevision: number | undefined,
): void {
  const { preferences } = quiltorClient.platform;
  const key = `quiltor.draft.v1:${encodeURIComponent(owner.sub)}:${encodeURIComponent(owner.worldId)}:${family}`;
  const index = `${INDEX}${encodeURIComponent(owner.sub)}`;
  preferences.set(key, JSON.stringify({ family, savedAt: Date.now(), baseRevision, value }));
  const keys = JSON.parse(preferences.get(index) ?? "[]") as string[];
  preferences.set(index, JSON.stringify([...new Set([...keys, key])]));
}

/**
 * The lock API of a browser in which other pages are open, as `openPages` and `whenClosed` see
 * it: asking for the lock of an open page waits until that page is closed (`close`), or until
 * the signal aborts with an AbortError. The page's own lock (`holdPage`) is granted at once.
 */
export function fakeLocks(...open: string[]) {
  const held = new Set(open);
  const waiting = new Set<{ page: string; done: () => void }>();
  const asked: string[] = [];
  const request = (
    name: string,
    options: { signal?: AbortSignal } | (() => unknown),
    callback?: () => unknown,
  ) => {
    if (typeof options === "function") return Promise.resolve(options());
    const page = name.slice("quiltor-draft:".length);
    asked.push(page);
    if (!held.has(page)) return Promise.resolve(callback?.());
    return new Promise((resolve, reject) => {
      const entry = { page, done: () => resolve(callback?.()) };
      waiting.add(entry);
      options.signal?.addEventListener("abort", () => {
        waiting.delete(entry);
        reject(new DOMException("The request was aborted.", "AbortError"));
      });
    });
  };
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: {
      request,
      query: () =>
        Promise.resolve({ held: [...held].map((page) => ({ name: `quiltor-draft:${page}` })) }),
    },
  });
  return {
    asked,
    /** Requests still waiting for a page to be closed. */
    waiting: () => waiting.size,
    open: (page: string) => void held.add(page),
    close(page: string) {
      held.delete(page);
      for (const entry of [...waiting].filter((waiter) => waiter.page === page)) {
        waiting.delete(entry);
        entry.done();
      }
    },
  };
}

/** Every key of a draft, whoever kept it. */
export function draftKeys(): string[] {
  return quiltorClient.platform.preferences
    .keys()
    .filter(
      (key) =>
        key.startsWith("quiltor.draft.") && !key.includes(":index:") && !key.includes(":shown:"),
    );
}

/** The newest draft of this account, world and family, whichever page kept it. */
export function keptDraft(owner: Owner, family: DocumentFamily): PageDraft | null {
  return (
    listDrafts({ kind: "user", sub: owner.sub }).find(
      (found) => found.worldId === owner.worldId && found.family === family,
    )?.draft ?? null
  );
}
