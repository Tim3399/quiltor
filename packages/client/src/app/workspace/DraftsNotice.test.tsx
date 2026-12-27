import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import type { WorldInfo } from "../../modules/story-world";
import { quiltorClient, type WorldLookUp } from "../../platform";
import { DraftsNotice } from "./DraftsNotice";
import {
  DRAFT_LIFETIME_MS,
  type DraftHolder,
  keepPageDraft,
  listDrafts,
  markSeen,
  readSeen,
} from "./draftStore";
import { fakeLocks } from "./draftTestSupport";

// T-528: the start page names unsaved text that will not stay.

const ADA: DraftHolder = { kind: "user", sub: "ada" };
const DAY = 24 * 60 * 60 * 1000;
const young = () => Date.now() - DAY;
const soon = () => Date.now() - DRAFT_LIFETIME_MS + 3 * DAY;
const expired = () => Date.now() - DRAFT_LIFETIME_MS - DAY;
const world = (id: string, over: Partial<WorldInfo> = {}): WorldInfo => ({
  id,
  title: id,
  backupUrl: "",
  updated: "",
  ...over,
});

let trash: () => Promise<{ ok: boolean; worlds: (WorldInfo & { deletedAt: string })[] }>;
let answers: Record<string, WorldLookUp>;
let visibility: DocumentVisibilityState;

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("quiltor-interface-language", "de");
  trash = () => Promise.resolve({ ok: true, worlds: [] });
  answers = {};
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });
  const { worlds } = quiltorClient.application;
  vi.spyOn(worlds, "listTrash").mockImplementation(() => trash());
  vi.spyOn(worlds, "lookUp").mockImplementation((id) => Promise.resolve(answers[id] ?? "unclear"));
});
afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, "visibilityState");
  Reflect.deleteProperty(navigator, "locks");
  localStorage.clear();
});

function draft(worldId: string, savedAt: number, page = `page-${worldId}`, title = worldId) {
  keepPageDraft(
    { holder: ADA, worldId, family: "manuscript", page },
    { value: { chapters: [] }, baseRevision: 1, savedAt, worldTitle: title },
    { isAlive: () => false },
  );
  return listDrafts(ADA).find((found) => found.page === page)?.key ?? "";
}

function show(worlds: WorldInfo[] = [], page = "this-visit") {
  return render(
    <I18nProvider>
      <DraftsNotice holder={ADA} page={page} worlds={worlds} />
    </I18nProvider>,
  );
}

/**
 * Locks as a browser keeps them: granted in a later task, held until the callback settles. With
 * `state.holdAnswers` the answers about the open pages wait in `state.pending`.
 */
function browserLocks(state = { holdAnswers: false, pending: [] as (() => void)[] }) {
  const held = new Set<string>();
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: {
      request: (name: string, options: unknown, callback?: () => unknown) => {
        const run = (typeof options === "function" ? options : callback) as () => unknown;
        return new Promise<void>((done) => setTimeout(done, 0)).then(async () => {
          held.add(name);
          try {
            return await run();
          } finally {
            held.delete(name);
          }
        });
      },
      query: () => {
        const snapshot = { held: [...held].map((name) => ({ name })) };
        if (!state.holdAnswers) return Promise.resolve(snapshot);
        return new Promise((resolve) => state.pending.push(() => resolve(snapshot)));
      },
    },
  });
  return held;
}

const notice = () => screen.findByRole("status");
const settle = () => act(() => new Promise<void>((done) => setTimeout(done, 30)));

describe("the notice on the start page", () => {
  it("names a draft whose world the server says is gone, at any age", async () => {
    draft("fehlt", young());
    answers = { fehlt: "gone" };
    show();
    expect(await notice()).toHaveTextContent(
      "Ein Entwurf gehört zu einer Welt, die gerade nicht da ist.",
    );
    expect(quiltorClient.application.worlds.lookUp).toHaveBeenCalledWith("fehlt");
  });

  it("names the real day an already expired draft reached its end, not today", async () => {
    browserLocks();
    const savedAt = expired();
    draft("fehlt", savedAt);
    answers = { fehlt: "gone" };
    show();
    const end = new Date(savedAt + DRAFT_LIFETIME_MS).toLocaleDateString("de", {
      dateStyle: "long",
    });
    const today = new Date().toLocaleDateString("de", { dateStyle: "long" });
    expect(await notice()).toHaveTextContent(`Am ${end} wird er aus diesem Browser gelöscht.`);
    expect(end).not.toBe(today);
  });

  it.each<[string, WorldLookUp]>([
    ["is still there unlisted", "there"],
    ["cannot be told", "unclear"],
  ])("says nothing when the world %s", async (_name, answer) => {
    draft("fehlt", expired());
    answers = { fehlt: answer };
    show();
    await settle();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("asks nobody and says nothing when the trash cannot be read", async () => {
    draft("fehlt", expired());
    answers = { fehlt: "gone" };
    trash = () => Promise.reject(new Error("offline"));
    show();
    await settle();
    expect(screen.queryByRole("status")).toBeNull();
    expect(quiltorClient.application.worlds.lookUp).not.toHaveBeenCalled();
  });

  it("names a listed world's draft only in its last seven days", async () => {
    draft("da", young());
    const view = show([world("da")]);
    await settle();
    expect(screen.queryByRole("status")).toBeNull();
    view.unmount();
    draft("da", soon(), "other", "Hafen");
    show([world("da")]);
    expect(await notice()).toHaveTextContent("Ein Entwurf zu „Hafen“ wird am");
    expect(quiltorClient.application.worlds.lookUp).not.toHaveBeenCalled();
  });

  it("has its own sentence for a draft already past its lifetime", async () => {
    draft("da", expired(), "alt", "Hafen");
    show([world("da")]);
    expect(await notice()).toHaveTextContent(
      "Ein Entwurf zu „Hafen“ ist älter als 30 Tage. Öffne die Welt",
    );
  });

  it("sends a draft of a world in the trash to the trash first", async () => {
    draft("korb", soon(), "alt", "Moor");
    trash = () =>
      Promise.resolve({ ok: true, worlds: [{ ...world("korb"), deletedAt: "2026-12-01" }] });
    show();
    expect(await notice()).toHaveTextContent("Die Welt liegt im Papierkorb.");
    expect(quiltorClient.application.worlds.lookUp).not.toHaveBeenCalled();
  });

  it("adds a sentence for each kind of world among several drafts", async () => {
    draft("da", soon());
    draft("korb", soon());
    draft("fehlt", young());
    answers = { fehlt: "gone" };
    trash = () =>
      Promise.resolve({ ok: true, worlds: [{ ...world("korb"), deletedAt: "2026-12-01" }] });
    show([world("da")]);
    const text = (await notice()).textContent ?? "";
    expect(text).toContain("3 Entwürfe liegen noch in diesem Browser.");
    expect(text).toContain("Liegt sie im Papierkorb, stell sie vorher wieder her.");
    expect(text).toContain("Ist sie nicht mehr da, lade den Entwurf herunter.");
  });

  it("says in the list that some worlds are not there, when one of several is gone (T-528)", async () => {
    browserLocks();
    draft("da", soon());
    draft("korb", soon());
    const oldest = expired();
    draft("fehlt", oldest);
    answers = { fehlt: "gone" };
    trash = () =>
      Promise.resolve({ ok: true, worlds: [{ ...world("korb"), deletedAt: "2026-12-01" }] });
    show([world("da")]);
    await notice();
    fireEvent.click(screen.getByRole("button", { name: "Entwürfe ansehen" }));
    const end = new Date(oldest + DRAFT_LIFETIME_MS).toLocaleDateString("de", {
      dateStyle: "long",
    });
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(
      `Einige Welten zu diesen Entwürfen sind gerade nicht da. Lade herunter, was du behalten möchtest. Der älteste Entwurf wird am ${end} aus diesem Browser gelöscht.`,
    );
    expect(dialog).not.toHaveTextContent("um Platz zu schaffen");
  });

  it("names no day for a gone world's draft without the lock API (D-T-528-9)", async () => {
    draft("fehlt", expired());
    answers = { fehlt: "gone" };
    show();
    const text = await notice();
    expect(text).toHaveTextContent(
      "Ein Entwurf gehört zu einer Welt, die gerade nicht da ist. Lade ihn herunter, um ihn zu behalten.",
    );
    expect(text).not.toHaveTextContent("gelöscht");
    fireEvent.click(screen.getByRole("button", { name: "Entwürfe ansehen" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(
      "Die Welt zu diesem Entwurf ist gerade nicht da. Lade ihn herunter, um ihn zu behalten.",
    );
    expect(dialog).not.toHaveTextContent("gelöscht");
  });

  it("names no day for several drafts whose worlds are all gone, without the lock API (F-528-9)", async () => {
    draft("fehlt", expired());
    draft("weg", young());
    answers = { fehlt: "gone", weg: "gone" };
    show();
    const text = await notice();
    expect(text).toHaveTextContent(
      "2 Entwürfe gehören zu Welten, die gerade nicht da sind. Lade sie herunter, um sie zu behalten.",
    );
    expect(text).not.toHaveTextContent("gelöscht");
    fireEvent.click(screen.getByRole("button", { name: "Entwürfe ansehen" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(
      "Die Welten zu diesen Entwürfen sind gerade nicht da. Lade herunter, was du behalten möchtest.",
    );
    expect(dialog).not.toHaveTextContent("gelöscht");
  });

  it("names the day for a gone world's draft with the lock API (D-T-528-9)", async () => {
    browserLocks();
    draft("fehlt", expired());
    answers = { fehlt: "gone" };
    show();
    expect(await notice()).toHaveTextContent("wird er aus diesem Browser gelöscht.");
  });

  it("takes the day from drafts whose world is there, in a mixed list without the lock API (D-T-528-9)", async () => {
    const listed = soon();
    draft("da", listed);
    draft("fehlt", expired());
    answers = { fehlt: "gone" };
    show([world("da")]);
    const end = new Date(listed + DRAFT_LIFETIME_MS).toLocaleDateString("de", {
      dateStyle: "long",
    });
    expect(await notice()).toHaveTextContent(`Der älteste wird am ${end} gelöscht.`);
    fireEvent.click(screen.getByRole("button", { name: "Entwürfe ansehen" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(
      "Einige Welten zu diesen Entwürfen sind gerade nicht da. Lade herunter, was du behalten möchtest.",
    );
    expect(dialog).not.toHaveTextContent("Der älteste Entwurf wird");
  });

  it("takes the day from all drafts in a mixed list with the lock API (D-T-528-9)", async () => {
    browserLocks();
    draft("da", soon());
    const oldest = expired();
    draft("fehlt", oldest);
    answers = { fehlt: "gone" };
    show([world("da")]);
    const end = new Date(oldest + DRAFT_LIFETIME_MS).toLocaleDateString("de", {
      dateStyle: "long",
    });
    expect(await notice()).toHaveTextContent(`Der älteste wird am ${end} gelöscht.`);
  });

  it("keeps the list's words about space when every world is still there", async () => {
    draft("da", soon());
    draft("korb", soon());
    trash = () =>
      Promise.resolve({ ok: true, worlds: [{ ...world("korb"), deletedAt: "2026-12-01" }] });
    show([world("da")]);
    await notice();
    fireEvent.click(screen.getByRole("button", { name: "Entwürfe ansehen" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("um Platz zu schaffen");
    expect(dialog).not.toHaveTextContent("Einige Welten");
  });

  it.each([
    ["damaged", { damaged: true as const }],
    ["held by another program", { held: true as const }],
  ])("says nothing about a world that is %s", async (_name, over) => {
    draft("da", expired());
    show([world("da", over)]);
    await settle();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("leaves out the drafts of pages still open", async () => {
    fakeLocks("lebt");
    draft("fehlt", young(), "lebt");
    answers = { fehlt: "gone" };
    show();
    await settle();
    expect(screen.queryByRole("status")).toBeNull();
  });
});

describe("a draft the notice has shown", () => {
  it("counts as shown only once the page is on the screen", async () => {
    const key = draft("fehlt", expired());
    answers = { fehlt: "gone" };
    visibility = "hidden";
    show();
    await notice();
    // The mark waits in an effect that may run after the notice is in the document.
    await settle();
    expect(key in readSeen(ADA)).toBe(false);
    visibility = "visible";
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(key in readSeen(ADA)).toBe(true);
  });

  it("of a gone world goes in the next visit, not in the same one (D-650)", async () => {
    browserLocks();
    const key = draft("fehlt", expired());
    answers = { fehlt: "gone" };
    markSeen(ADA, [key], "this-visit", "notice");
    const same = show([], "this-visit");
    await notice();
    expect(listDrafts(ADA)).toHaveLength(1);
    same.unmount();
    show([], "next-visit");
    await waitFor(() => expect(listDrafts(ADA)).toHaveLength(0));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("holds its page open while it names drafts, for the other tabs (F-528-1)", async () => {
    const held: string[] = [];
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: (name: string, options: unknown, callback?: () => unknown) => {
          if (typeof options === "function") held.push(name);
          return Promise.resolve(typeof options === "function" ? undefined : callback?.());
        },
        query: () => Promise.resolve({ held: [] }),
      },
    });
    draft("fehlt", young());
    answers = { fehlt: "gone" };
    show([], "this-visit");
    await notice();
    // The lock is asked for by an effect after the notice is drawn: on a slow machine the
    // notice can be found before that effect has run (T-687).
    await waitFor(() => expect(held).toContain("quiltor-draft:this-visit"));
  });

  // The Critic's probe of F-528-4, as a fixed test.
  it("stays when two tabs load the start page together and one is answered later (F-528-4)", async () => {
    const held = browserLocks();
    const key = draft("fehlt", expired(), "page-old");
    const waiting: ((answer: WorldLookUp) => void)[] = [];
    let immediate = false;
    vi.mocked(quiltorClient.application.worlds.lookUp).mockImplementation(() =>
      immediate
        ? Promise.resolve<WorldLookUp>("gone")
        : new Promise<WorldLookUp>((resolve) => waiting.push(resolve)),
    );
    show([], "tab-2");
    await settle();
    expect(waiting.length).toBeGreaterThan(0);
    immediate = true;
    show([], "tab-1");
    await notice();
    await settle();
    expect(key in readSeen(ADA)).toBe(true);
    expect(held.has("quiltor-draft:tab-1")).toBe(true);
    await act(async () => {
      for (const answer of waiting) answer("gone");
      await new Promise<void>((done) => setTimeout(done, 40));
    });
    expect(listDrafts(ADA)).toHaveLength(1);
  });

  it("marks what it names only once the browser holds its page's lock (F-528-4)", async () => {
    let grant: () => void = () => undefined;
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: (_name: string, options: unknown, callback?: () => unknown) => {
          const run = (typeof options === "function" ? options : callback) as () => unknown;
          return new Promise<void>((granted) => {
            grant = granted;
          }).then(run);
        },
        query: () => Promise.resolve({ held: [] }),
      },
    });
    const key = draft("fehlt", expired());
    answers = { fehlt: "gone" };
    show([], "tab-1");
    await notice();
    await settle();
    expect(key in readSeen(ADA)).toBe(false);
    await act(async () => {
      grant();
      await new Promise<void>((done) => setTimeout(done, 0));
    });
    expect(key in readSeen(ADA)).toBe(true);
  });

  // The Critic's probe ORDER of F-528-7, as a fixed test.
  it("stays when a tab marks it while another tab's question about the open pages is under way (F-528-7)", async () => {
    const state = { holdAnswers: false, pending: [] as (() => void)[] };
    const held = browserLocks(state);
    const key = draft("fehlt", expired(), "page-old");
    const waiting: ((answer: WorldLookUp) => void)[] = [];
    let immediate = false;
    vi.mocked(quiltorClient.application.worlds.lookUp).mockImplementation(() =>
      immediate
        ? Promise.resolve<WorldLookUp>("gone")
        : new Promise<WorldLookUp>((resolve) => waiting.push(resolve)),
    );
    show([], "tab-2");
    await settle();
    expect(waiting.length).toBeGreaterThan(0);
    state.holdAnswers = true;
    await act(async () => {
      for (const answer of waiting) answer("gone");
      await new Promise<void>((done) => setTimeout(done, 40));
    });
    expect(state.pending).toHaveLength(1);
    state.holdAnswers = false;
    immediate = true;
    show([], "tab-1");
    await settle();
    await settle();
    expect(key in readSeen(ADA)).toBe(true);
    expect(held.has("quiltor-draft:tab-1")).toBe(true);
    await act(async () => {
      for (const answer of state.pending) answer();
      await new Promise<void>((done) => setTimeout(done, 40));
    });
    expect(listDrafts(ADA)).toHaveLength(1);
  });

  it("marks what it names at once when its page's lock is held already, by the page's own drafts (F-528-7)", async () => {
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        // Held by the page's own drafts: the notice's request for the same lock waits.
        request: () => new Promise(() => undefined),
        query: () => Promise.resolve({ held: [{ name: "quiltor-draft:tab-1" }] }),
      },
    });
    const key = draft("fehlt", expired());
    answers = { fehlt: "gone" };
    show([], "tab-1");
    await notice();
    await settle();
    expect(key in readSeen(ADA)).toBe(true);
  });

  it("lets its lock go in the pagehide event itself (F-528-8)", async () => {
    const held = browserLocks();
    draft("fehlt", expired());
    answers = { fehlt: "gone" };
    show([], "tab-1");
    await notice();
    await settle();
    expect(held.has("quiltor-draft:tab-1")).toBe(true);
    // No render in between: only what the handler did itself has happened.
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
    expect(held.has("quiltor-draft:tab-1")).toBe(false);
    await settle();
  });

  it("asks for its lock anew when pagehide and pageshow come in one task (F-528-8)", async () => {
    const held = browserLocks();
    draft("fehlt", expired());
    answers = { fehlt: "gone" };
    show([], "tab-1");
    await notice();
    await settle();
    act(() => {
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: false }));
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }));
    });
    await settle();
    expect(held.has("quiltor-draft:tab-1")).toBe(true);
  });

  it("stays in a browser that cannot say which pages are open (F-528-5)", async () => {
    const key = draft("fehlt", expired());
    answers = { fehlt: "gone" };
    markSeen(ADA, [key], "earlier", "notice");
    show([], "next-visit");
    await notice();
    await settle();
    expect(listDrafts(ADA)).toHaveLength(1);
  });

  it("lets its page go when the page is hidden for the back-forward cache, and looks again when it is back (F-528-6)", async () => {
    const held = browserLocks();
    const key = draft("fehlt", expired());
    answers = { fehlt: "gone" };
    show([], "tab-1");
    await notice();
    await settle();
    expect(held.has("quiltor-draft:tab-1")).toBe(true);
    act(() => {
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    });
    await settle();
    expect(held.has("quiltor-draft:tab-1")).toBe(false);
    const asked = vi.mocked(quiltorClient.application.worlds.lookUp).mock.calls.length;
    act(() => {
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    await settle();
    expect(vi.mocked(quiltorClient.application.worlds.lookUp).mock.calls.length).toBeGreaterThan(
      asked,
    );
    expect(held.has("quiltor-draft:tab-1")).toBe(true);
    expect(key in readSeen(ADA)).toBe(true);
  });

  it("of a world that is not gone stays, expired and shown", async () => {
    const key = draft("da", expired());
    markSeen(ADA, [key], "earlier", "notice");
    show([world("da")], "next-visit");
    await notice();
    expect(listDrafts(ADA)).toHaveLength(1);
  });
});
