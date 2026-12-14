import { act, render, screen, waitFor } from "@testing-library/react";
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
  wasSeen,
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
    expect(wasSeen(ADA, key)).toBe(false);
    visibility = "visible";
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(wasSeen(ADA, key)).toBe(true);
  });

  it("of a gone world goes in the next visit, not in the same one (D-650)", async () => {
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
    expect(held).toContain("quiltor-draft:this-visit");
  });

  it("of a world that is not gone stays, expired and shown", async () => {
    const key = draft("da", expired());
    markSeen(ADA, [key], "earlier", "notice");
    show([world("da")], "next-visit");
    await notice();
    expect(listDrafts(ADA)).toHaveLength(1);
  });
});
