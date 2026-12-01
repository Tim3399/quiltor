import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import type { Manuscript } from "../../modules/manuscript";
import { ApplicationGatewayError, NetworkFailure, quiltorClient } from "../../platform";
import { App } from "../Application";
import type { LoadedWorldDocuments, WorldBinding } from "../world/useWorldSession";
import { type DraftHolder, keepPageDraft, listDrafts, type SaveMark } from "./draftStore";
import { draftKeys } from "./draftTestSupport";
import type { useHistoryState } from "./useHistoryState";

// T-427: unsaved work is kept on this device, offered again and taken over.

const shell = vi.hoisted(() => ({
  account: { sub: "ada", email: "ada@example.org" } as { sub?: string; email?: string } | null,
  holder: { kind: "user", sub: "ada" } as { kind: "user"; sub: string } | { kind: "local" } | null,
  logout: () => Promise.resolve({}),
  leave: (): void => undefined,
}));
// Whether the selected world is still the one the documents were loaded for.
const selected = vi.hoisted(() => ({ here: true }));

vi.mock("../world/useWorldSession", () => ({
  useWorldSession: (load: (documents: LoadedWorldDocuments, binding: WorldBinding) => void) => {
    useEffect(() => {
      load(documents("Anfang"), { worldId: "world-a", generation: 1, source: "url" });
    }, [load]);
    return {
      worlds: [],
      world: { id: "world-a", title: "Welt" },
      close: vi.fn(),
      isSelected: (binding: WorldBinding) => selected.here && binding.worldId === "world-a",
    };
  },
}));
vi.mock("../shell/useShellStatus", () => ({
  useShellStatus: () => ({
    account: shell.account,
    holder: shell.holder,
    askAgain: () => undefined,
    version: "3.26.3",
    logout: shell.logout,
    leave: shell.leave,
  }),
}));
vi.mock("../shell/useCapabilities", () => ({
  useCapabilities: () => ({
    instance: { multiUser: true, signOut: true, deviceSync: true },
  }),
}));
vi.mock("../shell/useTheme", () => ({
  useTheme: () => ({
    theme: "light",
    preference: "light",
    setPreference: vi.fn(),
    toggleTheme: vi.fn(),
  }),
}));
vi.mock("./WorkspaceSurface", () => ({
  WorkspaceSurface: ({
    manuscript,
    manuscriptHistory,
    documentsReady,
  }: {
    manuscript: Manuscript;
    manuscriptHistory: ReturnType<typeof useHistoryState<Manuscript>>;
    documentsReady: boolean;
  }) =>
    documentsReady ? (
      <button
        type="button"
        onClick={() =>
          manuscriptHistory.change({
            ...manuscript,
            chapters: [{ ...manuscript.chapters[0], body: `${manuscript.chapters[0].body}+` }],
          })
        }
      >
        {manuscript.chapters[0].body}
      </button>
    ) : (
      <p role="status">Kapitel lädt …</p>
    ),
}));

function documents(body: string): LoadedWorldDocuments {
  return {
    manuscript: { chapters: [{ id: "chapter-1", title: "Eins", body, note: "" }] },
    figures: { nodes: [], edges: [] },
    storyboards: { boards: [], nodes: [], edges: [] },
    orphanedMentions: 0,
  };
}

const ADA: DraftHolder = { kind: "user", sub: "ada" };
const DRAFT = { chapters: [{ id: "chapter-1", title: "Eins", body: "Entwurf", note: "" }] };
const saved = { ok: true as const, zeit: "2026-11-07T10:00:00Z", revision: 9 };
const ended = () =>
  new ApplicationGatewayError("Bitte melde dich an, um fortzufahren.", "auth.unauthenticated", {
    category: "unauthorized",
  });

function renderApp() {
  return render(
    <I18nProvider>
      <App />
    </I18nProvider>,
  );
}

const lost = () => new NetworkFailure("Keine Antwort.", new TypeError("Failed to fetch"));
const conflict = () =>
  new ApplicationGatewayError("Revision geändert", "document.revision_conflict", {
    category: "conflict",
  });
const MARK: SaveMark = { writer: "writer-1", seq: 3 };
const pause = () => act(() => new Promise<void>((done) => setTimeout(done, 1200)));
const soon = () => act(() => new Promise<void>((done) => setTimeout(done, 50)));

/** Puts down a draft as a page did that is closed by now. */
function earlier(over: { saves?: SaveMark[] } = {}) {
  keepPageDraft(
    { holder: ADA, worldId: "world-a", family: "manuscript", page: "alt" },
    { value: DRAFT, baseRevision: 3, savedAt: Date.now() - 60_000, ...over },
    { isAlive: () => false },
  );
}
const drafts = () => listDrafts(ADA).map((found) => found.draft);
const offer = () => screen.findByRole("heading", { name: /Ungespeicherter Entwurf/ });
const noOffer = () =>
  expect(screen.queryByRole("heading", { name: /Ungespeicherter Entwurf/ })).toBeNull();
const adopt = async () => {
  await offer();
  fireEvent.click(screen.getByRole("button", { name: "Entwurf übernehmen" }));
};
const closeOffer = async () => {
  await offer();
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  fireEvent.click(screen.queryByRole("button", { name: /schlie/i }) ?? document.body);
  await waitFor(noOffer);
};
const type = async (from: string) =>
  fireEvent.click(await screen.findByRole("button", { name: from }));
const body = (value: unknown) => (value as Manuscript).chapters[0].body;

beforeEach(() => {
  localStorage.clear();
  selected.here = true;
  shell.account = { sub: "ada", email: "ada@example.org" };
  shell.holder = { kind: "user", sub: "ada" };
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const application = quiltorClient.application;
  vi.spyOn(application.storyWorld, "save").mockResolvedValue(saved);
  vi.spyOn(application.storyboards, "save").mockResolvedValue(saved);
  vi.spyOn(application.manuscript, "revision").mockReturnValue(4);
  vi.spyOn(application.manuscript, "peek").mockResolvedValue({
    document: documents("Serverstand").manuscript,
    revision: 5,
  });
  vi.spyOn(application.storyWorld, "peek").mockResolvedValue({
    document: { nodes: [], edges: [] },
    revision: 1,
  });
  vi.spyOn(application.storyboards, "peek").mockResolvedValue({
    document: { boards: [], nodes: [], edges: [] },
    revision: 1,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("a save the server did not confirm", () => {
  it.each([
    ["a lost connection", () => lost()],
    [
      "a proxy with no server behind it",
      () => new ApplicationGatewayError("502", "unavailable", { category: "unavailable" }),
    ],
  ])("leaves a draft after %s, which is offered again and saved", async (_name, reason) => {
    vi.spyOn(quiltorClient.application.manuscript, "save").mockRejectedValue(reason());
    renderApp();
    await type("Anfang");
    await waitFor(() => expect(drafts().map(({ value }) => body(value))).toEqual(["Anfang+"]), {
      timeout: 3000,
    });
    cleanup();

    const saveExpected = vi
      .spyOn(quiltorClient.application.manuscript, "saveExpected")
      .mockResolvedValue(saved);
    renderApp();
    await adopt();
    await screen.findByRole("button", { name: "Anfang+" });
    expect(saveExpected).toHaveBeenCalledExactlyOnceWith(expect.anything(), 4, undefined);
    await waitFor(() => expect(draftKeys()).toEqual([]));
  });

  it("leaves one when the page goes before the first save", async () => {
    vi.spyOn(quiltorClient.application.manuscript, "save").mockResolvedValue(saved);
    renderApp();
    await type("Anfang");
    act(() => void window.dispatchEvent(new Event("pagehide")));
    expect(drafts().map(({ value }) => body(value))).toEqual(["Anfang+"]);
    cleanup();
    renderApp();
    await offer();
  });

  it("is let go of once the page stayed and the save was confirmed", async () => {
    vi.spyOn(quiltorClient.application.manuscript, "save").mockResolvedValue(saved);
    renderApp();
    await type("Anfang");
    act(() => void window.dispatchEvent(new Event("pagehide")));
    await waitFor(() => expect(draftKeys()).toEqual([]), { timeout: 3000 });
  });

  it("leaves none for a conflict", async () => {
    vi.spyOn(quiltorClient.application.manuscript, "save").mockRejectedValue(conflict());
    renderApp();
    await type("Anfang");
    await screen.findByRole("button", { name: "Entwurf retten" }, { timeout: 3000 });
    expect(draftKeys()).toEqual([]);
  });

  it("leaves one for a decision about a conflict as well, and asks again (C)", async () => {
    vi.spyOn(quiltorClient.application.manuscript, "saveMark").mockReturnValue(MARK);
    vi.spyOn(quiltorClient.application.manuscript, "save").mockRejectedValue(conflict());
    const saveExpected = vi
      .spyOn(quiltorClient.application.manuscript, "saveExpected")
      .mockRejectedValue(ended());
    vi.spyOn(quiltorClient.platform.files, "save").mockResolvedValue({ status: "saved" });
    renderApp();
    await type("Anfang");
    fireEvent.click(
      await screen.findByRole("button", { name: "Entwurf retten" }, { timeout: 3000 }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Gespeicherte Fassung laden" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Beide Fassungen als JSON herunterladen" }),
    );
    const decide = () =>
      screen.getByRole("button", { name: "Meinen Entwurf als neue Fassung speichern" });
    await waitFor(() => expect(decide()).toBeEnabled());
    fireEvent.click(decide());
    await waitFor(() => expect(drafts()).toHaveLength(1));
    expect(drafts()[0]).not.toHaveProperty("baseRevision");
    expect(drafts()[0]).not.toHaveProperty("saves");
    cleanup();

    saveExpected.mockClear();
    renderApp();
    await adopt();
    expect(await screen.findByRole("heading", { name: "Konflikt vergleichen" })).toBeVisible();
    expect(saveExpected).not.toHaveBeenCalled();
    expect(drafts()).toHaveLength(1);
  });
});

describe("taking a draft over", () => {
  it("sends the saves it contains, and names its own before the answer", async () => {
    earlier({ saves: [MARK] });
    const [before] = drafts();
    let answer!: (result: typeof saved) => void;
    let sentMark: SaveMark | undefined;
    vi.spyOn(quiltorClient.application.manuscript, "saveMark").mockImplementation(() => sentMark);
    const saveExpected = vi
      .spyOn(quiltorClient.application.manuscript, "saveExpected")
      .mockImplementation(() => {
        sentMark = { writer: "writer-2", seq: 1 };
        return new Promise((resolve) => {
          answer = resolve;
        });
      });
    renderApp();
    await adopt();
    expect(saveExpected).toHaveBeenCalledExactlyOnceWith(DRAFT, 3, [MARK]);
    expect(drafts()).toEqual([{ ...before, saves: [MARK, { writer: "writer-2", seq: 1 }] }]);
    await act(async () => answer(saved));
    await waitFor(() => expect(draftKeys()).toEqual([]));
  });

  it("writes nothing down when nothing was sent", async () => {
    earlier({ saves: [MARK] });
    const before = drafts();
    vi.spyOn(quiltorClient.application.manuscript, "saveMark").mockReturnValue({
      writer: "writer-2",
      seq: 7,
    });
    const saveExpected = vi.spyOn(quiltorClient.application.manuscript, "saveExpected");
    renderApp();
    await offer();
    selected.here = false;
    await adopt();
    await soon();
    expect(saveExpected).not.toHaveBeenCalled();
    expect(drafts()).toEqual(before);
  });

  it("goes on though the device refuses to write the draft again", async () => {
    earlier();
    let sentMark: SaveMark | undefined;
    vi.spyOn(quiltorClient.application.manuscript, "saveMark").mockImplementation(() => sentMark);
    vi.spyOn(quiltorClient.application.manuscript, "saveExpected").mockImplementation(() => {
      sentMark = MARK;
      return Promise.resolve(saved);
    });
    renderApp();
    await offer();
    const setItem = localStorage.setItem.bind(localStorage);
    vi.spyOn(localStorage, "setItem").mockImplementation((key: string, value: string) => {
      if (key.startsWith("quiltor.draft.")) throw new DOMException("", "QuotaExceededError");
      setItem(key, value);
    });
    await adopt();
    await screen.findByRole("button", { name: "Entwurf" });
    expect(draftKeys()).toEqual([]);
  });

  it("keeps the draft when the answer was lost, also after saving something else (F-428-1)", async () => {
    earlier();
    const [{ savedAt }] = drafts();
    const key = draftKeys()[0];
    let sentMark: SaveMark | undefined;
    vi.spyOn(quiltorClient.application.manuscript, "saveMark").mockImplementation(() => sentMark);
    const saveExpected = vi
      .spyOn(quiltorClient.application.manuscript, "saveExpected")
      .mockImplementationOnce(() => {
        sentMark = MARK;
        return Promise.reject(lost());
      });
    const save = vi.spyOn(quiltorClient.application.manuscript, "save").mockResolvedValue(saved);
    renderApp();
    await adopt();
    expect(await screen.findByText("Keine Antwort.")).toBeVisible();
    await closeOffer();
    await type("Anfang");
    await waitFor(() => expect(save).toHaveBeenCalled(), { timeout: 3000 });
    await pause();
    expect(draftKeys()).toEqual([key]);
    expect(drafts()).toEqual([
      { family: "manuscript", savedAt, baseRevision: 3, value: DRAFT, saves: [MARK] },
    ]);
    cleanup();

    saveExpected.mockRejectedValue(conflict());
    renderApp();
    await adopt();
    expect(await screen.findByRole("heading", { name: "Konflikt vergleichen" })).toBeVisible();
    expect(saveExpected).toHaveBeenLastCalledWith(DRAFT, 3, [MARK]);
    expect(draftKeys()).toEqual([key]);
  });

  it("makes no second draft of it while the author has to decide", async () => {
    earlier();
    vi.spyOn(quiltorClient.application.manuscript, "saveExpected").mockRejectedValue(conflict());
    renderApp();
    await adopt();
    await screen.findByRole("heading", { name: "Konflikt vergleichen" });
    act(() => void window.dispatchEvent(new Event("pagehide")));
    expect(draftKeys()).toHaveLength(1);
    expect(drafts()[0].baseRevision).toBe(3);
  });

  it("is not possible where this version cannot send it; the text can be downloaded", async () => {
    keepPageDraft(
      { holder: ADA, worldId: "world-a", family: "manuscript", page: "alt" },
      { value: { chapters: "kaputt" }, baseRevision: 4 },
      { isAlive: () => false },
    );
    const file = vi
      .spyOn(quiltorClient.platform.files, "save")
      .mockResolvedValue({ status: "saved" });
    renderApp();
    await offer();
    expect(
      screen.getByText(
        "Dieser Entwurf stammt aus einer anderen Version von Quiltor und lässt sich nicht übernehmen. Du kannst den Text herunterladen.",
      ),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Entwurf übernehmen" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Entwurf herunterladen" }));
    await waitFor(() => expect(file).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "Entwurf verwerfen" }));
    await waitFor(() => expect(draftKeys()).toEqual([]));
  });
});
