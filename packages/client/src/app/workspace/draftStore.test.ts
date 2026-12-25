import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { quiltorClient } from "../../platform";
import {
  DRAFT_LIFETIME_MS,
  type DraftHolder,
  type DraftSlot,
  draftKey,
  type FoundDraft,
  forgetAccountOnDevice,
  keepPageDraft,
  listDrafts,
  markSeen,
  pageDraftKey,
  readSeen,
  removeAllDrafts,
  removeFoundDraft,
  removeSeenDraftsOfGoneWorlds,
  removeWorldDrafts,
  withSaveMark,
} from "./draftStore";
import { keptDraft, seedV1Draft } from "./draftTestSupport";

// T-427: the drafts of a page, in the store that outlives it.

const ADA: DraftHolder = { kind: "user", sub: "ada" };
const BEN: DraftHolder = { kind: "user", sub: "ben" };
const LOCAL: DraftHolder = { kind: "local" };
const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const nobody = () => false;

const slot = (over: Partial<DraftSlot> = {}): DraftSlot => ({
  holder: ADA,
  worldId: "world-a",
  family: "manuscript",
  page: "page-1",
  ...over,
});
const keep = (
  over: Partial<DraftSlot> = {},
  value: unknown = "Entwurf",
  options: { isAlive?: (page: string) => boolean; loaded?: unknown; now?: number } = {},
) =>
  keepPageDraft(slot(over), { value, baseRevision: 4 }, { isAlive: nobody, now: NOW, ...options });
const values = (holder: DraftHolder = ADA) => listDrafts(holder).map((found) => found.draft.value);
const pages = (holder: DraftHolder = ADA) =>
  listDrafts(holder)
    .map((found) => found.page)
    .sort();

const storedKeys = () =>
  Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index) ?? "");

/** A store that takes `room` drafts and refuses the next, as a full browser does. */
function withRoomFor(room: number) {
  const setItem = localStorage.setItem.bind(localStorage);
  return vi.spyOn(localStorage, "setItem").mockImplementation((key: string, value: string) => {
    const others = storedKeys().filter(
      (other) => other.startsWith("quiltor.draft.") && !other.includes(":shown:") && other !== key,
    );
    if (others.length >= room) throw new DOMException("", "QuotaExceededError");
    setItem(key, value);
  });
}

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe("the durable store", () => {
  const preferences = () => quiltorClient.platform.preferences;

  it("says whether the value stayed, and lists its keys", () => {
    expect(preferences().setDurable("k", "v")).toBe(true);
    expect(preferences().keys()).toEqual(["k"]);
    expect(preferences().get("k")).toBe("v");
  });

  it("does not count a refused write, nor the copy the session keeps", () => {
    preferences().setDurable("k", "old");
    vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("", "QuotaExceededError");
    });
    expect(preferences().setDurable("k", "new")).toBe(false);
    expect(preferences().get("k")).toBe("old");
  });

  it("does not count a write that the browser drops without a word", () => {
    vi.spyOn(localStorage, "setItem").mockImplementation(() => undefined);
    expect(preferences().setDurable("k", "v")).toBe(false);
  });

  it("is empty and refuses when storage is blocked altogether", () => {
    vi.spyOn(globalThis, "localStorage", "get").mockImplementation(() => {
      throw new DOMException("", "SecurityError");
    });
    expect(preferences().setDurable("k", "v")).toBe(false);
    expect(preferences().keys()).toEqual([]);
    expect(keep()).toBe(false);
    expect(listDrafts(ADA)).toEqual([]);
    expect(() => removeAllDrafts("ada")).not.toThrow();
  });
});

describe("a page's draft", () => {
  it("is found with its base, its marks and the app that wrote it", () => {
    const saves = [{ writer: "writer-1", seq: 3 }];
    expect(
      keepPageDraft(
        slot(),
        { value: { chapters: [] }, baseRevision: 4, saves, appVersion: "3.26.3" },
        { isAlive: nobody, now: NOW },
      ),
    ).toBe(true);
    expect(listDrafts(ADA)).toEqual([
      {
        ...slot(),
        key: pageDraftKey(slot()),
        draft: {
          family: "manuscript",
          savedAt: NOW,
          baseRevision: 4,
          saves,
          appVersion: "3.26.3",
          value: { chapters: [] },
        },
      },
    ]);
  });

  it("keeps the time it was first written when it is put back", () => {
    keepPageDraft(slot(), { value: 1, savedAt: NOW - DAY }, { isAlive: nobody, now: NOW });
    expect(listDrafts(ADA)[0].draft.savedAt).toBe(NOW - DAY);
  });

  it("does not overwrite another page's, and goes alone", () => {
    keep({ page: "page-1" }, "eins", { now: NOW });
    keep({ page: "page-2" }, "zwei", { now: NOW + 1 });
    expect(values()).toEqual(["zwei", "eins"]);
    removeFoundDraft(listDrafts(ADA)[0]);
    expect(values()).toEqual(["eins"]);
  });

  it("belongs to its account, and to the local person apart from every account", () => {
    keep({ holder: ADA }, "ada");
    keep({ holder: LOCAL }, "hier");
    keep({ holder: { kind: "user", sub: "local" } }, "Konto local");
    expect(values(ADA)).toEqual(["ada"]);
    expect(values(LOCAL)).toEqual(["hier"]);
    expect(values({ kind: "user", sub: "local" })).toEqual(["Konto local"]);
    expect(values(BEN)).toEqual([]);
  });

  it("skips what it cannot read", () => {
    localStorage.setItem(pageDraftKey(slot({ page: "broken" })), "{");
    localStorage.setItem(pageDraftKey(slot({ page: "wrong" })), '{"family":"figures","value":1}');
    localStorage.setItem("quiltor.draft.v2:user:%E0%A4%A:w:manuscript:p", "{}");
    localStorage.setItem("quiltor.draft.v2:user:ada:w:novel:p", "{}");
    keep({}, "gut");
    expect(values()).toEqual(["gut"]);
  });
});

describe("save marks", () => {
  const mark = (seq: number) => ({ writer: "writer-1", seq });

  it("are at most four, the oldest goes", () => {
    let saves = withSaveMark(undefined, mark(1));
    for (const seq of [2, 3, 4, 5]) saves = withSaveMark(saves, mark(seq));
    expect(saves).toEqual([mark(2), mark(3), mark(4), mark(5)]);
  });

  it("that make no sense are dropped on reading, and more than four as well", () => {
    const saves = [mark(1), { writer: 7, seq: 1 }, null, mark(2), mark(3), mark(4), mark(5), {}];
    keepPageDraft(slot(), { value: 1, saves: saves as never }, { isAlive: nobody });
    expect(listDrafts(ADA)[0].draft.saves).toEqual([mark(2), mark(3), mark(4), mark(5)]);
  });

  it.each([
    ["of a writer", "abc-DEF-123", 1, true],
    ["of the longest writer", "a".repeat(64), 1, true],
    ["of a writer that is too short", "a".repeat(7), 1, false],
    ["of a writer that is too long", "a".repeat(65), 1, false],
    ["that would break out of its header", "writer-1\r\nX-Evil: 1", 1, false],
    ["with a blank", "writer 12", 1, false],
    ["that counts from nothing", "writer-12", 0, false],
    ["that counts in fractions", "writer-12", 1.5, false],
  ])("%s are read as the server takes them", (_name, writer, seq, taken) => {
    keepPageDraft(slot(), { value: 1, saves: [{ writer, seq }] }, { isAlive: nobody });
    expect(listDrafts(ADA)[0].draft.saves).toEqual(taken ? [{ writer, seq }] : undefined);
  });

  it("are absent from a v1 draft", () => {
    seedV1Draft({ sub: "ada", worldId: "world-a" }, "manuscript", "alt", 2);
    expect(listDrafts(ADA)[0].draft).not.toHaveProperty("saves");
  });
});

describe("the title of a draft's world", () => {
  const title = () => listDrafts(ADA)[0].draft.worldTitle;

  it("is kept with it, shortened", () => {
    keepPageDraft(slot(), { value: 1, worldTitle: " Hafen " }, { isAlive: nobody });
    expect(title()).toBe("Hafen");
    keepPageDraft(slot(), { value: 1, worldTitle: "x".repeat(300) }, { isAlive: nobody });
    expect(localStorage.getItem(pageDraftKey(slot()))).toContain(`"${"x".repeat(200)}"`);
  });

  it.each([
    ["not a text", 7, undefined],
    ["empty", "  ", undefined],
    ["too long", "x".repeat(300), "x".repeat(200)],
  ])("is not taken as it is when it is %s", (_name, stored, read) => {
    localStorage.setItem(
      pageDraftKey(slot()),
      JSON.stringify({ family: "manuscript", savedAt: NOW, value: 1, worldTitle: stored }),
    );
    expect(title()).toBe(read);
  });
});

describe("a v1 draft", () => {
  it("is found beside the new ones and goes with its index entry", () => {
    const owner = { sub: "ada", worldId: "world-a" };
    seedV1Draft(owner, "manuscript", "alt", 2);
    const [found] = listDrafts(ADA);
    expect(found).toMatchObject({ worldId: "world-a", family: "manuscript", page: "" });
    // Shown by an offer: its mark goes with it too (F-49612601438-1).
    markSeen(ADA, [found.key], "visit-1", "offer");
    removeFoundDraft(found);
    expect(localStorage.length).toBe(0);
  });

  it("leaves no index entry behind when a draft kept at signing out of an ended session goes later (F-49612601438-2)", () => {
    keep({ page: "kept" }, "ungespeichert");
    const [found] = listDrafts(ADA);
    // Signing out again after the session had ended keeps unsaved text (leaveEndedSession),
    // and the index names it.
    removeAllDrafts("ada", [found.key]);
    expect(localStorage.getItem("quiltor.draft.v1:index:ada")).not.toBeNull();
    removeFoundDraft(found);
    expect(storedKeys()).toEqual([]);
  });
});

describe("signing out", () => {
  it("leaves nothing of the account, v1 without an index included, and nothing else goes", () => {
    keep({ holder: ADA });
    keep({ holder: ADA, worldId: "world-b", family: "figures" });
    seedV1Draft({ sub: "ada", worldId: "world-a" }, "manuscript", "alt", 2);
    localStorage.removeItem("quiltor.draft.v1:index:ada");
    localStorage.setItem(pageDraftKey(slot({ page: "broken" })), "{");
    keep({ holder: BEN }, "ben");
    keep({ holder: LOCAL }, "hier");
    forgetAccountOnDevice("ada");
    expect(storedKeys().filter((key) => key.includes("ada"))).toEqual([]);
    expect(values(BEN)).toEqual(["ben"]);
    expect(values(LOCAL)).toEqual(["hier"]);
  });

  it("does not reach an account whose subject begins with this one and a colon (F-427-2)", () => {
    const long: DraftHolder = { kind: "user", sub: "ada:world-a" };
    keep({ holder: ADA }, "ada");
    keep({ holder: long, worldId: "w" }, "lang");
    seedV1Draft({ sub: "ada:world-a", worldId: "w" }, "manuscript", "alt", 1);
    removeAllDrafts("ada");
    expect(values(ADA)).toEqual([]);
    expect(values(long).sort()).toEqual(["alt", "lang"]);
    removeAllDrafts("ada:world-a");
    expect(localStorage.length).toBe(0);
  });

  it.each([
    ["with its index", false],
    ["when the index was lost", true],
  ])("all go but the one that is to be kept, %s (F-427-4)", (_what, lost) => {
    const here = { sub: "ada", worldId: "world-a" };
    const kept = draftKey(here, "manuscript");
    seedV1Draft(here, "manuscript", "ungespeichert", 4);
    seedV1Draft(here, "figures", "alt", 1);
    seedV1Draft({ sub: "ada", worldId: "world-b" }, "manuscript", "alt", 1);
    keep({ page: "page-1" }, "alt");
    keep({ holder: BEN }, "ben");
    if (lost) localStorage.removeItem("quiltor.draft.v1:index:ada");

    forgetAccountOnDevice("ada", [kept]);

    expect(values(ADA)).toEqual(["ungespeichert"]);
    expect(values(BEN)).toEqual(["ben"]);
    expect(keptDraft(here, "manuscript")).toMatchObject({
      value: "ungespeichert",
      baseRevision: 4,
    });
    expect(JSON.parse(localStorage.getItem("quiltor.draft.v1:index:ada") ?? "[]")).toEqual([kept]);
  });

  it("of an account named index leaves the other accounts' index alone", () => {
    seedV1Draft({ sub: "ada", worldId: "world-a" }, "manuscript", "alt", 1);
    removeAllDrafts("index");
    expect(localStorage.getItem("quiltor.draft.v1:index:ada")).not.toBeNull();
  });
});

describe("a draft past its lifetime", () => {
  const old = NOW - DRAFT_LIFETIME_MS - 1;

  it("is thirty days old (D-312)", () => {
    expect(DRAFT_LIFETIME_MS).toBe(30 * DAY);
  });

  const keyOf = (page: string, holder: DraftHolder = ADA) =>
    listDrafts(holder).find((found) => found.page === page)?.key ?? "";
  const gone = new Set(["world-a"]);

  it("of a gone world goes once the notice showed it in an earlier visit (T-528)", () => {
    keep({ page: "old" }, "alt", { now: old });
    markSeen(ADA, [keyOf("old")], "visit-1", "notice");
    removeSeenDraftsOfGoneWorlds(ADA, gone, "visit-1", nobody, NOW);
    expect(pages()).toEqual(["old"]);
    removeSeenDraftsOfGoneWorlds(ADA, gone, "visit-2", nobody, NOW);
    expect(pages()).toEqual([]);
  });

  it.each<[string, Partial<DraftSlot>, number, ReadonlySet<string>, (page: string) => boolean]>([
    ["never shown", { page: "never" }, old, gone, nobody],
    ["still young", { page: "young" }, old + 2, gone, nobody],
    ["of a world that is not gone", { page: "here" }, old, new Set(["world-b"]), nobody],
    ["of a page still open", { page: "open" }, old, gone, (page) => page === "open"],
    ["of another account", { page: "ben", holder: BEN }, old, gone, nobody],
  ])("stays when it is %s", (_name, over, savedAt, goneWorlds, isAlive) => {
    keep(over, "Text", { now: savedAt });
    const holder = over.holder ?? ADA;
    if (over.page !== "never")
      markSeen(holder, [keyOf(over.page ?? "", holder)], "visit-1", "notice");
    removeSeenDraftsOfGoneWorlds(ADA, goneWorlds, "visit-2", isAlive, NOW + 1);
    expect(values(holder)).toEqual(["Text"]);
  });

  it("is marked only once, with the visit that showed it first, and never when it is gone", () => {
    keep({ page: "old" }, "alt", { now: old });
    markSeen(
      ADA,
      [keyOf("old"), "quiltor.draft.v2:user:ada:nowhere:manuscript:x"],
      "visit-1",
      "notice",
    );
    markSeen(ADA, [keyOf("old")], "visit-2", "notice");
    removeSeenDraftsOfGoneWorlds(ADA, gone, "visit-2", nobody, NOW);
    expect(pages()).toEqual([]);
    expect("quiltor.draft.v2:user:ada:nowhere:manuscript:x" in readSeen(ADA)).toBe(false);
  });

  // The Critic's probe of F-528-1, as a fixed test.
  it("stays when only an offer showed it, never the start page (F-528-1)", () => {
    keep({ page: "old" }, "ungelesener Text", { now: old });
    markSeen(ADA, [keyOf("old")], "visit-in-the-world", "offer");
    removeSeenDraftsOfGoneWorlds(ADA, gone, "first-start-page-visit", nobody, NOW);
    expect(values()).toEqual(["ungelesener Text"]);
  });

  it("stays while the tab whose notice showed it is still open (F-528-1)", () => {
    keep({ page: "old" }, "gerade erst genannt", { now: old });
    markSeen(ADA, [keyOf("old")], "tab-1", "notice");
    const open = (page: string) => page === "tab-1" || page === "tab-2";
    removeSeenDraftsOfGoneWorlds(ADA, gone, "tab-2", open, NOW);
    expect(values()).toEqual(["gerade erst genannt"]);
    removeSeenDraftsOfGoneWorlds(ADA, gone, "tab-2", (page) => page === "tab-2", NOW);
    expect(values()).toEqual([]);
  });

  it("is shown by the notice once the notice names it after an offer did", () => {
    keep({ page: "old" }, "alt", { now: old });
    markSeen(ADA, [keyOf("old")], "visit-1", "offer");
    markSeen(ADA, [keyOf("old")], "visit-2", "notice");
    markSeen(ADA, [keyOf("old")], "visit-3", "offer");
    removeSeenDraftsOfGoneWorlds(ADA, gone, "visit-2", nobody, NOW);
    expect(pages()).toEqual(["old"]);
    removeSeenDraftsOfGoneWorlds(ADA, gone, "visit-4", nobody, NOW);
    expect(pages()).toEqual([]);
  });

  it("takes its mark along when it goes, and leaves the other draft's (D-CI-49612601438-2)", () => {
    keep({ page: "one" }, "eins");
    keep({ page: "two" }, "zwei");
    markSeen(ADA, [keyOf("one"), keyOf("two")], "visit-1", "offer");
    const byPage = (page: string) => listDrafts(ADA).find((found) => found.page === page);
    removeFoundDraft(byPage("one") as FoundDraft);
    expect(keyOf("one") in readSeen(ADA)).toBe(false);
    expect(keyOf("two") in readSeen(ADA)).toBe(true);
    removeFoundDraft(byPage("two") as FoundDraft);
    expect(storedKeys().filter((key) => key.includes(":shown:"))).toEqual([]);
  });

  it("leaves no mark behind when the account signs out", () => {
    keep({ page: "old" }, "alt", { now: old });
    markSeen(ADA, [keyOf("old")], "visit-1", "notice");
    forgetAccountOnDevice("ada");
    expect(storedKeys().filter((key) => key.includes(":shown:"))).toEqual([]);
  });
});

describe("a world that is gone for good", () => {
  it("takes its drafts with it, also unreadable ones, and no other world's or account's", () => {
    keep({}, "weg");
    localStorage.setItem(pageDraftKey(slot({ page: "broken" })), "{");
    keep({ worldId: "world-b" }, "bleibt");
    keep({ holder: BEN }, "ben");
    removeWorldDrafts(ADA, "world-a");
    expect(values()).toEqual(["bleibt"]);
    expect(values(BEN)).toEqual(["ben"]);
    expect(localStorage.length).toBe(2);
  });
});

const body = (text: string) => ({ chapters: [{ id: "c1", title: "", body: text, note: "" }] });

describe("no room", () => {
  const old = NOW - DRAFT_LIFETIME_MS - 1;

  it("refuses, says so and leaves the page's earlier draft", () => {
    keep({}, "früher");
    vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("", "QuotaExceededError");
    });
    expect(keep({}, "neu", { now: NOW + 1 })).toBe(false);
    expect(listDrafts(ADA)[0].draft).toMatchObject({ value: "früher", savedAt: NOW });
  });

  it("keeps its own earlier draft even past its lifetime", () => {
    keep({}, "früher", { now: old });
    withRoomFor(0);
    vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("", "QuotaExceededError");
    });
    expect(keep({}, "neu")).toBe(false);
    expect(values()).toEqual(["früher"]);
  });

  const seen = (...pagesSeen: string[]) =>
    markSeen(
      ADA,
      listDrafts(ADA)
        .filter((found) => pagesSeen.includes(found.page))
        .map((found) => found.key),
      "visit-1",
      "offer",
    );

  it("is made by what has expired and was shown, the oldest first, then nothing else (T-528)", () => {
    keep({ page: "oldest" }, "ältest", { now: old - 1 });
    keep({ page: "old" }, "alt", { now: old });
    keep({ page: "same" }, "neu");
    seen("oldest", "old");
    withRoomFor(3);
    expect(keep({}, "neu")).toBe(true);
    expect(pages()).toEqual(["old", "page-1", "same"]);
  });

  it("is not made by an expired draft never shown: then there is no room (T-528)", () => {
    keep({ page: "unread" }, "ungelesen", { now: old });
    keep({ page: "old" }, "alt", { now: old });
    seen("old");
    withRoomFor(1);
    expect(keep({}, "neu")).toBe(false);
    expect(pages()).toEqual(["unread"]);
  });

  it("is made by a draft that holds nothing but the server's version", () => {
    keep({ page: "twin" }, body("Serverstand"));
    withRoomFor(1);
    const loaded = { chapters: [{ note: "", body: "Serverstand", title: "", id: "c1" }] };
    expect(keep({}, body("neu"), { loaded })).toBe(true);
    expect(pages()).toEqual(["page-1"]);
  });

  const refuseAll = () =>
    vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("", "QuotaExceededError");
    });

  it("leaves a closed page's draft with the same text, and the text counts as kept", () => {
    keep({ page: "twin" }, "neu");
    const before = listDrafts(ADA);
    refuseAll();
    expect(keep({}, "neu")).toBe(true);
    expect(listDrafts(ADA)).toEqual(before);
    // Another text is not kept by it.
    expect(keep({}, "neuer")).toBe(false);
    expect(listDrafts(ADA)).toEqual(before);
  });

  it.each<[string, Partial<DraftSlot>, number, (page: string) => boolean]>([
    ["of a page still open", { page: "twin" }, NOW, (page) => page === "twin"],
    ["past its lifetime", { page: "twin" }, old, nobody],
    ["of another world", { page: "twin", worldId: "world-b" }, NOW, nobody],
    ["of another family", { page: "twin", family: "figures" }, NOW, nobody],
    ["of another account", { page: "twin", holder: BEN }, NOW, nobody],
  ])("leaves the same text %s, which keeps nothing", (_name, over, now, isAlive) => {
    keep(over, "neu", { now });
    refuseAll();
    expect(keep({}, "neu", { isAlive })).toBe(false);
    expect(values(over.holder ?? ADA)).toEqual(["neu"]);
  });

  it("counts this page's own earlier draft with the same text, though the page is open", () => {
    keep({}, "neu", { now: NOW - DAY });
    refuseAll();
    expect(keep({}, "neu", { isAlive: () => true })).toBe(true);
  });

  it.each<[string, Partial<DraftSlot>, unknown, (page: string) => boolean]>([
    ["undecided text", { page: "other" }, body("anders"), nobody],
    ["another world's", { page: "other", worldId: "world-b" }, body("Serverstand"), nobody],
    ["another family's", { page: "other", family: "figures" }, body("Serverstand"), nobody],
    ["another account's", { page: "other", holder: BEN }, body("Serverstand"), nobody],
    ["an open page's", { page: "other" }, body("Serverstand"), (page) => page === "other"],
  ])("is never made by %s", (_name, over, value, isAlive) => {
    keep(over, value);
    withRoomFor(1);
    expect(keep({}, "neu", { isAlive, loaded: body("Serverstand") })).toBe(false);
    expect(values(over.holder ?? ADA)).toEqual([value]);
  });

  it("is never made by an expired draft of another account or of an open page", () => {
    keep({ holder: BEN }, "ben", { now: old });
    keep({ page: "open" }, "Text im Tab", { now: old });
    seen("open");
    markSeen(BEN, [listDrafts(BEN)[0].key], "visit-1", "notice");
    withRoomFor(2);
    expect(keep({}, "neu", { isAlive: (page) => page === "open" })).toBe(false);
    expect(values(BEN)).toEqual(["ben"]);
    expect(pages()).toEqual(["open"]);
  });
});
