import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApplicationGatewayError, NetworkFailure, quiltorClient } from "../../platform";
import {
  DRAFT_LIFETIME_MS,
  type DraftHolder,
  type FoundDraft,
  keepPageDraft,
  listDrafts,
  readSeen,
  type SaveMark,
} from "./draftStore";
import { draftKeys, fakeLocks } from "./draftTestSupport";
import { type DraftOffer, type ServerVersions, useDrafts } from "./useDrafts";

// T-427: when a draft is kept, which version it names, and whose draft is offered.

const ADA: DraftHolder = { kind: "user", sub: "ada" };
const text = (body: string) => ({ chapters: [{ id: "c1", title: "Eins", body, note: "" }] });
const lost = () => new NetworkFailure("Text", new TypeError("Failed to fetch"));
const failed = (reason: unknown = lost()) => ({ kind: "failed", reason }) as const;
const ended = () =>
  new ApplicationGatewayError("Text", "auth.unauthenticated", { category: "unauthorized" });
const LEAVING = { kind: "leaving" } as const;
const MARK: SaveMark = { writer: "writer-1", seq: 1 };
const later = () => act(() => new Promise<void>((done) => setTimeout(done, 20)));

let revision: number | undefined;
let mark: SaveMark | undefined;

beforeEach(() => {
  localStorage.clear();
  revision = 4;
  mark = undefined;
  const { manuscript } = quiltorClient.application;
  vi.spyOn(manuscript, "revision").mockImplementation(() => revision);
  vi.spyOn(manuscript, "saveMark").mockImplementation(() => mark);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, "locks");
  localStorage.clear();
});

function use(over: Partial<Parameters<typeof useDrafts>[0]> = {}) {
  const versions = new Map<string, unknown>([["manuscript", text("Anfang")]]);
  const serverVersion: ServerVersions = {
    get: (family) => versions.get(family),
    set: (family, value) => void versions.set(family, value),
  };
  const held = { current: false };
  const props = {
    holder: ADA,
    worldId: "world-a",
    worldTitle: "Hafen",
    appVersion: "3.26.3",
    ready: true,
    isHeld: () => held.current,
    unsaved: { manuscript: false, figures: false, storyboards: false },
    serverVersion,
    onConfirmed: vi.fn(),
    ...over,
  };
  const hook = renderHook((current: typeof props) => useDrafts(current), { initialProps: props });
  const keep = (value: unknown, cause: Parameters<typeof unsaved>[1] = failed()) =>
    unsaved(value, cause);
  function unsaved(
    value: unknown,
    cause: ReturnType<typeof failed> | typeof LEAVING | { kind: "pending" },
  ) {
    act(() => hook.result.current.options.manuscript.onUnsaved(value, cause));
  }
  return { ...hook, props, held, keep, versions, drafts: () => hook.result.current };
}

/** This page's own draft, kept as the page itself keeps it. */
function keepOwn(hook: ReturnType<typeof use>, page: string) {
  keepPageDraft(
    { holder: ADA, worldId: "world-a", family: "manuscript", page },
    { value: text("eigen"), baseRevision: 4, savedAt: Date.now() },
    { isAlive: () => false },
  );
  return hook;
}

/** Puts down a draft as an earlier page did. */
function earlier(
  page: string,
  value: unknown,
  over: { savedAt?: number; baseRevision?: number; saves?: SaveMark[]; worldId?: string } = {},
): FoundDraft {
  const { worldId = "world-a", ...draft } = over;
  keepPageDraft(
    { holder: ADA, worldId, family: "manuscript", page },
    { value, baseRevision: 4, savedAt: Date.now() - 1000, ...draft },
    { isAlive: () => false },
  );
  return listDrafts(ADA).find((found) => found.page === page) as FoundDraft;
}
const own = (page: string) => listDrafts(ADA).find((found) => found.page === page)?.draft;

/** The device holds nothing more than this many characters. */
function limitTo(characters: number) {
  const setItem = localStorage.setItem.bind(localStorage);
  vi.spyOn(localStorage, "setItem").mockImplementation((key: string, value: string) => {
    const others = draftKeys()
      .filter((other) => other !== key)
      .reduce((sum, other) => sum + (localStorage.getItem(other)?.length ?? 0), 0);
    if (others + value.length > characters) throw new DOMException("", "QuotaExceededError");
    setItem(key, value);
  });
}

describe("keeping", () => {
  it("keeps nothing where the device forgets its store with the window (T-458)", () => {
    earlier("other-page", text("früher"));
    const before = draftKeys();
    const { keep, drafts } = use({ keeps: false });
    keep(text("neu"));
    expect(drafts().states).toEqual({ manuscript: "not-kept" });
    expect(draftKeys()).toEqual(before);
    act(() => drafts().keepForLeaving([["manuscript", text("neu")]]));
    expect(draftKeys()).toEqual(before);
  });

  it("keeps what failed with its version, its marks and the app, under this page's id", () => {
    mark = MARK;
    const { keep, drafts } = use();
    keep(text("neu"));
    expect(own(drafts().page)).toMatchObject({
      value: text("neu"),
      baseRevision: 4,
      saves: [MARK],
      appVersion: "3.26.3",
    });
    expect(drafts().states).toEqual({ manuscript: "kept" });
  });

  it.each([
    ["a file or folder the system refuses", "storage.read_only", "unavailable", true],
    ["a file another program holds open", "storage.locked", "unavailable", true],
    ["the world of another account", "request.forbidden", "forbidden", false],
  ] as const)("after a save refused for %s (%s, %s): %s", (_name, code, category, keeps) => {
    // The HTTP adapter's own test says which category an answer of the server gets.
    const reason = new ApplicationGatewayError("Text", code, { category });
    const { keep, drafts } = use();
    keep(text("neu"), failed(reason));
    expect(own(drafts().page)?.value).toEqual(keeps ? text("neu") : undefined);
  });

  it("keeps nothing for a conflict, which has its comparison", () => {
    const { keep } = use();
    keep(
      text("neu"),
      failed(
        new ApplicationGatewayError("Text", "document.revision_conflict", { category: "conflict" }),
      ),
    );
    expect(draftKeys()).toEqual([]);
  });

  it("keeps nothing while the holder is unknown, and does not claim it", () => {
    const { keep, drafts } = use({ holder: null as never });
    keep(text("neu"));
    expect(draftKeys()).toEqual([]);
    expect(drafts().states).toEqual({ manuscript: "not-kept" });
  });

  it("says so when there is no room, and leaves the earlier state where it was", () => {
    const { keep, drafts } = use();
    keep(text("neu"));
    limitTo(300);
    keep(text("neu".repeat(200)), LEAVING);
    expect(drafts().states).toEqual({ manuscript: "no-space" });
    expect(own(drafts().page)?.value).toEqual(text("neu"));
  });

  it("tells a blocked store from a full one, when leaving too (F-427-5)", () => {
    vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("", "SecurityError");
    });
    const { keep, drafts } = use();
    keep(text("neu"));
    expect(drafts().states).toEqual({ manuscript: "not-kept" });
    expect(drafts().keepForLeaving([["manuscript", text("neu")]])).toBeNull();
  });

  it("takes a store for full that has no room for even one character more", () => {
    localStorage.setItem("voll", "x");
    vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("", "QuotaExceededError");
    });
    const { keep, drafts } = use();
    keep(text("neu"));
    expect(drafts().states).toEqual({ manuscript: "no-space" });
  });

  it("does not take the session's copy of a refused write for a kept draft (F-427-5)", () => {
    vi.spyOn(localStorage, "setItem").mockImplementation(() => undefined);
    const { drafts } = use();
    let kept: string[] | null = [];
    act(() => {
      kept = drafts().keepForLeaving([["manuscript", text("neu")]]);
    });
    expect(kept).toBeNull();
  });
});

describe("the version a draft was written on", () => {
  it("is the one its save left with, though a newer one loaded before it failed (B)", async () => {
    const { keep, drafts } = use();
    const save = drafts().send("manuscript", () => Promise.reject(lost()));
    revision = 5;
    await save.catch(() => undefined);
    keep(text("neu"));
    expect(own(drafts().page)?.baseRevision).toBe(4);
  });

  it("is that one while the save is still out, too", () => {
    const { keep, drafts } = use();
    void drafts().send("manuscript", () => new Promise(() => undefined));
    revision = 5;
    keep(text("neu"), LEAVING);
    expect(own(drafts().page)?.baseRevision).toBe(4);
  });

  it.each([
    ["failed", async (lose: () => void) => lose(), failed()],
    ["is still out", async () => undefined, LEAVING],
  ])(
    "goes with the mark of that very save, though the line changed while it %s (F-427-7)",
    async (_how, end, cause) => {
      const { keep, drafts, held } = use();
      let lose: () => void = () => undefined;
      const save = drafts().send("manuscript", () => {
        mark = MARK;
        return new Promise<never>((_resolve, reject) => {
          lose = () => reject(lost());
        });
      });
      // A takeover is answered meanwhile: its line is the page's now, and the family is held.
      revision = 5;
      mark = { writer: "takeover", seq: 1 };
      held.current = true;
      await end(lose);
      if (cause !== LEAVING) await save.catch(() => undefined);
      keep(text("neu"), cause);
      expect(own(drafts().page)).toMatchObject({ baseRevision: 4, saves: [MARK] });
    },
  );

  it("names no mark of a takeover where the page itself had sent none", async () => {
    const { keep, drafts } = use();
    const save = drafts().send("manuscript", () => Promise.reject(lost()));
    revision = 5;
    mark = { writer: "takeover", seq: 1 };
    await save.catch(() => undefined);
    keep(text("neu"));
    expect(own(drafts().page)?.baseRevision).toBe(4);
    expect(own(drafts().page)).not.toHaveProperty("saves");
  });

  it("is that of the moment the value was reported, not of the later one it is written at", async () => {
    vi.useFakeTimers();
    limitTo(10);
    const { keep, drafts } = use();
    keep(text("eins"));
    mark = MARK;
    keep(text("zwei"), { kind: "pending" });
    vi.mocked(localStorage.setItem).mockRestore();
    revision = 9;
    mark = { writer: "writer-9", seq: 9 };
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(own(drafts().page)).toMatchObject({
      value: text("zwei"),
      baseRevision: 4,
      saves: [MARK],
    });
  });

  it("is today's when the page goes after an earlier save has long been confirmed", async () => {
    const { keep, drafts } = use();
    await drafts().send("manuscript", () => Promise.resolve());
    revision = 5;
    keep(text("neu"), LEAVING);
    expect(own(drafts().page)?.baseRevision).toBe(5);
  });

  it("is today's when a later save failed before it was sent", async () => {
    const { keep, drafts } = use();
    await drafts()
      .send("manuscript", () => Promise.reject(lost()))
      .catch(() => undefined);
    revision = 5;
    drafts().begin("manuscript");
    keep(text("neu"));
    expect(own(drafts().page)?.baseRevision).toBe(5);
  });

  it("is unknown while a newer one waits for the author, and no mark is named", () => {
    mark = MARK;
    const { keep, drafts, held } = use();
    held.current = true;
    keep(text("neu"), LEAVING);
    expect(own(drafts().page)).toMatchObject({ value: text("neu") });
    expect(own(drafts().page)).not.toHaveProperty("baseRevision");
    expect(own(drafts().page)).not.toHaveProperty("saves");
  });

  it("is unknown when the author's own decision about a conflict failed (C)", async () => {
    mark = MARK;
    const { keep, drafts } = use();
    await drafts()
      .send("manuscript", () => Promise.reject(ended()), true)
      .catch(() => undefined);
    keep(text("neu"), failed(ended()));
    expect(own(drafts().page)).not.toHaveProperty("baseRevision");
    expect(own(drafts().page)).not.toHaveProperty("saves");
  });

  it("stays what it was where such a decision failed over the very text of the draft (C)", async () => {
    const { keep, drafts } = use();
    keep(text("neu"));
    revision = 5;
    await drafts()
      .send("manuscript", () => Promise.reject(ended()), true)
      .catch(() => undefined);
    keep(text("neu"), failed(ended()));
    expect(own(drafts().page)?.baseRevision).toBe(4);
    expect(drafts().states).toEqual({ manuscript: "kept" });
  });

  it("makes no second draft of an offered one that waits for the author", () => {
    const { keep, drafts, held } = use();
    const found = earlier("alt", text("Entwurf"));
    act(() => drafts().goOnWith(found));
    held.current = true;
    keep(text("Entwurf"), LEAVING);
    expect(draftKeys()).toEqual([found.key]);
    expect(drafts().states).toEqual({ manuscript: "kept" });
    keep(text("Entwurf und weiter"), LEAVING);
    expect(draftKeys()).toHaveLength(2);
  });

  it("makes its own draft once the offered one is gone, whoever removed it", () => {
    const { keep, drafts, held } = use();
    const found = earlier("alt", text("Entwurf"));
    act(() => drafts().goOnWith(found));
    held.current = true;
    localStorage.removeItem(found.key);
    keep(text("Entwurf"), LEAVING);
    expect(own(drafts().page)?.value).toEqual(text("Entwurf"));
  });

  it("has its mark taken in the same step as the value", () => {
    mark = MARK;
    const { keep, drafts } = use();
    keep(text("neu"));
    mark = { writer: "writer-1", seq: 2 };
    expect(own(drafts().page)?.saves).toEqual([MARK]);
  });
});

describe("a confirmed save", () => {
  it("removes this page's draft and nobody else's", () => {
    earlier("alt", text("Entwurf"));
    const { keep, drafts, props } = use();
    keep(text("neu"));
    act(() => drafts().options.manuscript.onSaved(text("neu")));
    expect(listDrafts(ADA).map((found) => found.page)).toEqual(["alt"]);
    expect(drafts().states.manuscript).toBeUndefined();
    expect(props.onConfirmed).toHaveBeenCalledOnce();
  });

  it("takes the draft along that this page went on with", () => {
    const found = earlier("alt", text("Entwurf"));
    const { drafts } = use();
    act(() => drafts().goOnWith(found));
    act(() => drafts().options.manuscript.onSaved(text("weiter")));
    expect(draftKeys()).toEqual([]);
  });

  it("takes along what was kept for leaving (D-361)", () => {
    const { drafts, held } = use();
    const found = earlier("alt", text("Entwurf"));
    act(() => drafts().goOnWith(found));
    held.current = true;
    let kept: string[] | null = null;
    act(() => {
      kept = drafts().keepForLeaving([["manuscript", text("Entwurf")]]);
    });
    expect(kept).toEqual([found.key]);
    act(() => drafts().options.manuscript.onSaved(text("weiter")));
    expect(draftKeys()).toEqual([]);
  });

  it("takes along a draft of another page that stood in for one that did not fit (D-361)", () => {
    const { drafts } = use();
    const found = earlier("alt", text("Entwurf"));
    limitTo(200);
    return waitFor(() => expect(drafts().offer).not.toBeNull()).then(() => {
      let kept: string[] | null = null;
      act(() => {
        kept = drafts().keepForLeaving([["manuscript", text("Entwurf")]]);
      });
      expect(kept).toEqual([found.key]);
      act(() => drafts().options.manuscript.onSaved(text("weiter")));
      expect(draftKeys()).toEqual([]);
    });
  });

  it("reaches into no other world", () => {
    const found = earlier("alt", text("Entwurf"), { worldId: "world-b" });
    const { drafts } = use();
    act(() => drafts().goOnWith(found));
    act(() => drafts().options.manuscript.onSaved(text("neu")));
    expect(draftKeys()).toEqual([found.key]);
  });
});

describe("after the session was ended and the page stayed (D-359)", () => {
  it("keeps what is typed on, whatever the refusal is", () => {
    const { keep, drafts } = use();
    act(() => void drafts().keepForLeaving([["manuscript", text("neu")]]));
    keep(text("neu und weiter"), failed(new Error("Speichern hat nicht geklappt.")));
    expect(own(drafts().page)?.value).toEqual(text("neu und weiter"));
  });

  it("is the only case in which such a refusal keeps anything", () => {
    const { keep } = use();
    keep(text("neu"), failed(new Error("Speichern hat nicht geklappt.")));
    expect(draftKeys()).toEqual([]);
  });
});

describe("the offer", () => {
  const offered = (hook: ReturnType<typeof use>) => hook.drafts().offer?.found.page;

  it("names the drafts of other pages, the newest first, one after the other", async () => {
    earlier("alt", text("eins"), { savedAt: Date.now() - 2000 });
    earlier("neu", text("zwei"), { savedAt: Date.now() - 1000 });
    const hook = use();
    await waitFor(() => expect(offered(hook)).toBe("neu"));
    act(() => hook.drafts().postpone(hook.drafts().offer as DraftOffer));
    await waitFor(() => expect(offered(hook)).toBe("alt"));
    act(() => hook.drafts().discard(hook.drafts().offer?.found as FoundDraft));
    await later();
    expect(hook.drafts().offer).toBeNull();
    expect(listDrafts(ADA).map((found) => found.page)).toEqual(["neu"]);
  });

  it("offers a postponed draft again after a newer state was loaded (T-447)", async () => {
    earlier("alt", text("eins"));
    const hook = use();
    await waitFor(() => expect(offered(hook)).toBe("alt"));
    act(() => hook.drafts().postpone(hook.drafts().offer as DraftOffer));
    await later();
    expect(hook.drafts().offer).toBeNull();
    act(() => hook.drafts().offerAgain());
    await waitFor(() => expect(offered(hook)).toBe("alt"));
  });

  it("leaves out the draft of a page that is still open", async () => {
    fakeLocks("lebt");
    earlier("lebt", text("eins"), { savedAt: Date.now() - 500 });
    earlier("zu", text("zwei"));
    const hook = use();
    await waitFor(() => expect(offered(hook)).toBe("zu"));
  });

  it("looks again at a page the browser lets go of late, however late (T-484)", async () => {
    vi.useFakeTimers();
    const locks = fakeLocks("gerade neu geladen");
    earlier("gerade neu geladen", text("eins"));
    const hook = use();
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(offered(hook)).toBeUndefined();
    act(() => locks.close("gerade neu geladen"));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(offered(hook)).toBe("gerade neu geladen");
  });

  it("offers nothing of a second tab while it stays open, and its draft once it is closed", async () => {
    const locks = fakeLocks("zweiter Tab");
    earlier("zweiter Tab", text("eins"));
    const hook = use();
    await later();
    expect(offered(hook)).toBeUndefined();
    expect(locks.waiting()).toBe(1);
    act(() => locks.close("zweiter Tab"));
    await waitFor(() => expect(offered(hook)).toBe("zweiter Tab"));
    expect(locks.waiting()).toBe(0);
  });

  it("offers the first of several open pages that is closed, and waits on for the rest (F-484-1)", async () => {
    const locks = fakeLocks("b", "c");
    earlier("b", text("eins"), { savedAt: Date.now() - 500 });
    earlier("c", text("zwei"), { savedAt: Date.now() - 1500 });
    const hook = use();
    await later();
    expect(offered(hook)).toBeUndefined();
    expect(locks.waiting()).toBe(2);
    act(() => locks.close("b"));
    await waitFor(() => expect(offered(hook)).toBe("b"));
    // The other page is still asked for, and nothing is offered for it while it is open.
    expect(locks.asked).toEqual(["b", "c"]);
    expect(locks.waiting()).toBe(1);
  });

  it("offers the last of several open pages too, when it is the one closed first (F-484-1)", async () => {
    const locks = fakeLocks("b", "c");
    // b holds what the server has: nothing to offer once it is closed.
    earlier("b", text("Anfang"), { savedAt: Date.now() - 500 });
    earlier("c", text("zwei"), { savedAt: Date.now() - 1500 });
    const hook = use();
    await later();
    act(() => locks.close("c"));
    await waitFor(() => expect(offered(hook)).toBe("c"));
    expect(locks.waiting()).toBe(1);
  });

  it("looks once when a page closes whose draft the server has, and waits on for the other (F-484-1)", async () => {
    const locks = fakeLocks("b", "c");
    earlier("b", text("Anfang"), { savedAt: Date.now() - 500 });
    earlier("c", text("zwei"), { savedAt: Date.now() - 1500 });
    const hook = use();
    await later();
    act(() => locks.close("b"));
    await later();
    expect(offered(hook)).toBeUndefined();
    expect(locks.asked).toEqual(["b", "c", "c"]);
    expect(locks.waiting()).toBe(2);
    act(() => locks.close("c"));
    await waitFor(() => expect(offered(hook)).toBe("c"));
    await later();
    expect(locks.asked).toEqual(["b", "c", "c"]);
    expect(locks.waiting()).toBe(0);
  });

  it("asks for the lock of other pages only, never for its own", async () => {
    const locks = fakeLocks();
    const hook = use();
    const own = hook.drafts().page;
    locks.open(own);
    locks.open("andere");
    earlier("andere", text("eins"));
    keepOwn(hook, own);
    // Opening the world again makes the page look once more.
    hook.rerender({ ...hook.props, ready: false });
    hook.rerender({ ...hook.props, ready: true });
    await later();
    expect(locks.asked).toContain("andere");
    expect(locks.asked).not.toContain(own);
  });

  it("stops waiting for other pages when the page is left, and waits again when it is back (F-484-2)", async () => {
    const locks = fakeLocks("zweiter Tab");
    earlier("zweiter Tab", text("eins"));
    const hook = use();
    await later();
    expect(locks.waiting()).toBe(1);
    act(() => {
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    });
    expect(locks.waiting()).toBe(0);
    act(() => {
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    await later();
    expect(locks.waiting()).toBe(1);
    act(() => locks.close("zweiter Tab"));
    await waitFor(() => expect(offered(hook)).toBe("zweiter Tab"));
  });

  it("leaves no wait behind and sets nothing once it is gone", async () => {
    const locks = fakeLocks("zweiter Tab");
    earlier("zweiter Tab", text("eins"));
    const errors = vi.spyOn(console, "error");
    const hook = use();
    await later();
    expect(locks.waiting()).toBe(1);
    hook.unmount();
    expect(locks.waiting()).toBe(0);
    locks.close("zweiter Tab");
    await later();
    expect(errors).not.toHaveBeenCalled();
  });

  it("stops waiting for the old world when another one is opened", async () => {
    const locks = fakeLocks("zweiter Tab");
    earlier("zweiter Tab", text("eins"));
    const hook = use();
    await later();
    expect(locks.waiting()).toBe(1);
    hook.rerender({ ...hook.props, worldId: "world-b" });
    await later();
    expect(locks.waiting()).toBe(0);
  });

  it("takes every page for closed where the browser cannot say", async () => {
    Reflect.deleteProperty(navigator, "locks");
    earlier("lebt", text("eins"));
    const hook = use();
    await waitFor(() => expect(offered(hook)).toBe("lebt"));
  });

  it("is silently dropped when the server has that text", async () => {
    earlier("alt", text("Anfang"));
    const hook = use();
    await waitFor(() => expect(draftKeys()).toEqual([]));
    expect(hook.drafts().offer).toBeNull();
  });

  it("is silently dropped though the server's text comes in another order", async () => {
    earlier("alt", text("Anfang"));
    const reversed = (value: object): object =>
      Array.isArray(value)
        ? value.map(reversed)
        : Object.fromEntries(
            Object.entries(value)
              .reverse()
              .map(([key, inner]) => [key, typeof inner === "object" ? reversed(inner) : inner]),
          );
    const hook = use();
    hook.versions.set("manuscript", reversed(text("Anfang")));
    await waitFor(() => expect(draftKeys()).toEqual([]));
    expect(hook.drafts().offer).toBeNull();
  });

  it("is made for no other world, no other account and no unknown person", async () => {
    earlier("alt", text("eins"));
    const hooks = [
      use({ worldId: "world-b" }),
      use({ holder: { kind: "user", sub: "ben" } }),
      use({ holder: { kind: "local" } }),
      use({ holder: null as never }),
      use({ ready: false }),
    ];
    await later();
    expect(hooks.map((hook) => hook.drafts().offer)).toEqual([null, null, null, null, null]);
    expect(draftKeys()).toHaveLength(1);
  });

  it("waits for this page's own unsaved work in that family", async () => {
    earlier("alt", text("eins"));
    const hook = use({ unsaved: { manuscript: true, figures: false, storyboards: false } });
    await later();
    expect(hook.drafts().offer).toBeNull();
    hook.rerender({
      ...hook.props,
      unsaved: { manuscript: false, figures: false, storyboards: false },
    });
    await waitFor(() => expect(offered(hook)).toBe("alt"));
  });

  const expired = () => Date.now() - DRAFT_LIFETIME_MS - 1000;

  it("offers what is older than thirty days one last time: closing it answers it (T-528)", async () => {
    earlier("alt", text("eins"), { savedAt: expired() });
    const foreign = `quiltor.draft.v2:user:ben:world-a:manuscript:alt`;
    localStorage.setItem(
      foreign,
      JSON.stringify({ family: "manuscript", savedAt: 1, value: text("x") }),
    );
    const hook = use();
    await waitFor(() => expect(offered(hook)).toBe("alt"));
    act(() => hook.drafts().postpone(hook.drafts().offer as DraftOffer));
    await later();
    expect(draftKeys()).toEqual([foreign]);
    expect(hook.drafts().offer).toBeNull();
  });

  it("keeps a draft that expired only after it was offered: the offer did not say so (F-528-2)", async () => {
    earlier("alt", text("eins"), { savedAt: Date.now() - DRAFT_LIFETIME_MS + 300 });
    const hook = use();
    await waitFor(() => expect(offered(hook)).toBe("alt"));
    expect(hook.drafts().offer?.expired).toBe(false);
    await act(() => new Promise<void>((done) => setTimeout(done, 400)));
    act(() => hook.drafts().postpone(hook.drafts().offer as DraftOffer));
    await later();
    expect(listDrafts(ADA).map((found) => found.page)).toEqual(["alt"]);
  });

  it("keeps an expired draft closed while its taking over is not answered", async () => {
    earlier("alt", text("eins"), { savedAt: expired() });
    const hook = use();
    await waitFor(() => expect(offered(hook)).toBe("alt"));
    act(() => hook.drafts().postpone(hook.drafts().offer as DraftOffer, false));
    await later();
    expect(listDrafts(ADA).map((found) => found.page)).toEqual(["alt"]);
  });

  it("offers an expired draft again when the page goes before it is answered", async () => {
    earlier("alt", text("eins"), { savedAt: expired() });
    const first = use();
    await waitFor(() => expect(offered(first)).toBe("alt"));
    first.unmount();
    const second = use();
    await waitFor(() => expect(offered(second)).toBe("alt"));
  });

  it("counts an offer as made only when it was on the screen (T-528)", async () => {
    const found = earlier("alt", text("eins"), { savedAt: expired() });
    const hook = use();
    await waitFor(() => expect(offered(hook)).toBe("alt"));
    expect(found.key in readSeen(ADA)).toBe(false);
    act(() => hook.drafts().offered(found));
    expect(found.key in readSeen(ADA)).toBe(true);
  });

  it("says when the draft is in a shape this version cannot send", async () => {
    earlier("alt", { chapters: "kaputt" });
    const hook = use();
    await waitFor(() => expect(hook.drafts().offer?.unreadable).toBe(true));
  });

  it("does not call a readable draft unreadable", async () => {
    earlier("alt", text("eins"));
    const hook = use();
    await waitFor(() => expect(hook.drafts().offer?.unreadable).toBe(false));
  });
});

describe("a draft that has been sent to be taken over", () => {
  it("names that save under its own key and time, also where it is sent twice", async () => {
    const before = earlier("alt", text("eins"), { saves: [MARK] });
    const { drafts } = use();
    await waitFor(() => expect(drafts().offer).not.toBeNull());
    mark = { writer: "writer-2", seq: 1 };
    act(() => drafts().takenOver(drafts().offer?.found as FoundDraft, mark as SaveMark));
    expect(draftKeys()).toEqual([before.key]);
    expect(own("alt")).toEqual({ ...before.draft, saves: [MARK, mark] });
    const first = mark;
    mark = { writer: "writer-2", seq: 2 };
    act(() => drafts().takenOver(drafts().offer?.found as FoundDraft, mark as SaveMark));
    expect(own("alt")?.saves).toEqual([MARK, first, mark]);
  });

  it("goes on though the device refuses to write it again", () => {
    const before = earlier("alt", text("eins"));
    const { drafts } = use();
    vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("", "QuotaExceededError");
    });
    act(() => drafts().takenOver(before, MARK));
    expect(own("alt")).toEqual(before.draft);
  });
});

describe("what keeping costs", () => {
  const big = (end: string) => text("x".repeat(2_500_001) + end);
  const size = (page: string) => JSON.stringify(own(page)?.value).slice(-30);

  it("keeps a very large one at most every five seconds, and always when the page goes", async () => {
    vi.useFakeTimers();
    const { keep, drafts } = use();
    const { page } = drafts();
    keep(big("eins"));
    expect(size(page)).toContain("eins");
    await act(() => vi.advanceTimersByTimeAsync(1000));
    keep(big("zwei"));
    expect(size(page)).toContain("eins");
    keep(big("drei"), LEAVING);
    expect(size(page)).toContain("drei");
    keep(big("vier"));
    await act(() => vi.advanceTimersByTimeAsync(4999));
    expect(size(page)).toContain("drei");
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(size(page)).toContain("vier");
  });

  it("tries one that did not fit at the same pace, reading the store once a try (F-427-6)", async () => {
    vi.useFakeTimers();
    const { key } = earlier("alt", text("Entwurf"));
    vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("", "QuotaExceededError");
    });
    const get = vi.spyOn(localStorage, "getItem");
    const reads = () => get.mock.calls.filter(([read]) => read === key).length;
    const set = vi.spyOn(localStorage, "setItem");
    const { keep } = use();
    await act(() => vi.advanceTimersByTimeAsync(0));
    get.mockClear();
    keep(text("eins"));
    expect(reads()).toBe(1);
    set.mockClear();
    keep(text("zwei"));
    keep(text("drei"));
    expect(set).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(set).toHaveBeenCalled();
  });

  it("keeps a usual one at once, every time", () => {
    const { keep, drafts } = use();
    keep(text("eins"));
    keep(text("zwei"));
    expect(own(drafts().page)?.value).toEqual(text("zwei"));
  });
});

describe("room made elsewhere", () => {
  it("is used at once", () => {
    limitTo(10);
    const { keep, drafts } = use();
    keep(text("neu"));
    expect(drafts().states).toEqual({ manuscript: "no-space" });
    vi.mocked(localStorage.setItem).mockRestore();
    act(() => drafts().retry([["manuscript", text("neu")]]));
    expect(drafts().states).toEqual({ manuscript: "kept" });
    expect(own(drafts().page)?.value).toEqual(text("neu"));
  });

  it("may be found in older drafts of this person, not in the own one or a foreign one", async () => {
    const { keep, drafts } = use();
    keep(text("neu"));
    const foreign = { family: "manuscript", savedAt: Date.now(), value: text("fremd") };
    localStorage.setItem("quiltor.draft.v2:user:ben:world-a:manuscript:x", JSON.stringify(foreign));
    limitTo(500);
    keep(text("neu".repeat(200)), LEAVING);
    expect(drafts().states).toEqual({ manuscript: "no-space" });
    expect(drafts().othersKept).toBe(false);
    vi.mocked(localStorage.setItem).mockRestore();
    localStorage.setItem(
      "quiltor.draft.v2:user:ada:world-b:manuscript:x",
      JSON.stringify(foreign).slice(0, 20),
    );
    limitTo(500);
    act(() => void drafts().retry([["manuscript", text("neu".repeat(200))]]));
    expect(drafts().othersKept).toBe(true);
  });

  it("is never made by a draft of an open page, which is as unsaved as this one", async () => {
    fakeLocks("lebt");
    earlier("lebt", text("Anfang"));
    const hook = use();
    await later();
    limitTo(JSON.stringify(own("lebt")).length + 20);
    hook.keep(text("neu"));
    expect(hook.drafts().states).toEqual({ manuscript: "no-space" });
    expect(own("lebt")).toBeDefined();
  });
});

describe("the lock that says that this page is open", () => {
  it("is asked for before the draft lies there (F-427-9)", () => {
    const order: string[] = [];
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: () => {
          order.push("lock");
          return Promise.resolve();
        },
        query: () => Promise.resolve({ held: [] }),
      },
    });
    const { keep } = use();
    const setItem = localStorage.setItem.bind(localStorage);
    vi.spyOn(localStorage, "setItem").mockImplementation((key: string, value: string) => {
      order.push("draft");
      setItem(key, value);
    });
    keep(text("neu"));
    expect(order.slice(0, 2)).toEqual(["lock", "draft"]);
  });

  it("is asked for again after it was let go of, and kept while any family needs it", async () => {
    const request = vi.fn((_name: string, run: () => Promise<void>) => run());
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: { request, query: () => Promise.resolve({ held: [] }) },
    });
    const { keep, drafts } = use();
    const released = vi.fn();
    keep(text("neu"));
    void (request.mock.results[0].value as Promise<void>).then(released);
    act(() => drafts().options.figures.onUnsaved({ nodes: [], edges: [] }, LEAVING));
    act(() => drafts().options.manuscript.onSaved(text("neu")));
    await later();
    expect(released).not.toHaveBeenCalled();
    act(() => drafts().options.figures.onSaved({ nodes: [], edges: [] }));
    await waitFor(() => expect(released).toHaveBeenCalled());
    keep(text("weiter"));
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("is let go of with the page", () => {
    const request = vi.fn((_name: string, run: () => Promise<void>) => run());
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: { request, query: () => Promise.resolve({ held: [] }) },
    });
    const { keep, unmount } = use();
    keep(text("neu"));
    const released = vi.fn();
    void (request.mock.results[0].value as Promise<void>).then(released);
    unmount();
    return waitFor(() => expect(released).toHaveBeenCalled());
  });

  it("is held only while the page has work put down (bfcache, T-430)", () => {
    const request = vi.fn((_name: string, run: () => Promise<void>) => run());
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: { request, query: () => Promise.resolve({ held: [] }) },
    });
    const { keep, drafts } = use();
    expect(request).not.toHaveBeenCalled();
    keep(text("neu"));
    expect(request).toHaveBeenCalledExactlyOnceWith(
      `quiltor-draft:${drafts().page}`,
      expect.any(Function),
    );
    const released = vi.fn();
    void (request.mock.results[0].value as Promise<void>).then(released);
    act(() => drafts().options.manuscript.onSaved(text("neu")));
    return waitFor(() => expect(released).toHaveBeenCalled());
  });
});

describe("the lock of a page that is left (T-484)", () => {
  function locked() {
    const released: string[] = [];
    const request = vi.fn((name: string, run: () => Promise<void>) =>
      run().then(() => void released.push(name)),
    );
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: { request, query: () => Promise.resolve({ held: [] }) },
    });
    return { request, released };
  }
  const pageEvent = (type: "pagehide" | "pageshow", persisted: boolean) =>
    act(() => {
      window.dispatchEvent(new PageTransitionEvent(type, { persisted }));
    });

  it("is let go of at once when the page is left, and not asked for again on the way out", async () => {
    const { request, released } = locked();
    const { keep, drafts } = use();
    keep(text("neu"));
    pageEvent("pagehide", false);
    // What the autosave puts down on leaving comes after, and asks for no lock.
    keep(text("neu und mehr"), LEAVING);
    await waitFor(() => expect(released).toEqual([`quiltor-draft:${drafts().page}`]));
    expect(request).toHaveBeenCalledTimes(1);
    expect(own(drafts().page)?.value).toEqual(text("neu und mehr"));
  });

  it("is kept while the author only switches to another tab", async () => {
    const { released } = locked();
    const { keep } = use();
    keep(text("neu"));
    act(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await later();
    expect(released).toEqual([]);
    Reflect.deleteProperty(document, "visibilityState");
  });

  it("is asked for again when the page comes back from the back/forward cache with work put down", async () => {
    const { request, released } = locked();
    const { keep, drafts } = use();
    keep(text("neu"));
    pageEvent("pagehide", true);
    await waitFor(() => expect(released).toHaveLength(1));
    // Only a page restored from the cache asks again, not one shown as it is loaded.
    pageEvent("pageshow", false);
    expect(request).toHaveBeenCalledTimes(1);
    pageEvent("pageshow", true);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1][0]).toBe(`quiltor-draft:${drafts().page}`);
  });

  it("is not asked for on the way back when nothing is put down", () => {
    const { request } = locked();
    use();
    pageEvent("pagehide", true);
    pageEvent("pageshow", true);
    expect(request).not.toHaveBeenCalled();
  });

  it("is asked for once work is put down after coming back with none (F-484-3)", () => {
    const { request } = locked();
    const { keep } = use();
    pageEvent("pagehide", true);
    pageEvent("pageshow", true);
    expect(request).not.toHaveBeenCalled();
    keep(text("neu"));
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("asks for no lock on leaving, whichever pagehide listener puts the draft down first", () => {
    const { request } = locked();
    // A listener added before the page's own, as an autosave in another place could be. The
    // page has put nothing down before: the draft it puts down on leaving is its first.
    let hook: ReturnType<typeof use> | undefined;
    const earlierListener = () => hook?.keep(text("beim Gehen"), LEAVING);
    window.addEventListener("pagehide", earlierListener);
    try {
      hook = use();
      pageEvent("pagehide", false);
      expect(own(hook.drafts().page)?.value).toEqual(text("beim Gehen"));
      expect(request).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("pagehide", earlierListener);
    }
  });
});

describe("a world that is gone for good", () => {
  it("takes its drafts along", () => {
    earlier("alt", text("eins"));
    earlier("alt-b", text("eins"), { worldId: "world-b" });
    const { drafts } = use();
    act(() => drafts().forgetWorld("world-a"));
    expect(listDrafts(ADA).map((found) => found.worldId)).toEqual(["world-b"]);
  });
});
