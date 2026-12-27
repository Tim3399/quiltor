import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { DEFAULT_BOOK_LAYOUT, type Manuscript } from "../../modules/manuscript";
import type { FigureState } from "../../modules/story-world";
import { ApplicationGatewayError, NetworkFailure, quiltorClient } from "../../platform";
import { SAVE_INVALID_CODE } from "../../platform/application/errors";
import { encodeManuscriptV1 } from "../../platform/contracts/v1/manuscript";
import { WireContractError } from "../../platform/contracts/v1/validation";
import { App } from "../Application";
import type { LoadedWorldDocuments, WorldBinding } from "../world/useWorldSession";
import {
  DRAFT_LIFETIME_MS,
  type DraftHolder,
  keepPageDraft,
  listDrafts,
  type SaveMark,
  wasSeen,
} from "./draftStore";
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
// What the server says beyond the three flags every test needs (T-458: windowStoreKept).
const capabilities = vi.hoisted(() => ({ more: {} as Record<string, boolean> }));
// The session's load, to load other documents as opening a world does.
const session = vi.hoisted(() => ({
  load: null as null | ((documents: LoadedWorldDocuments, binding: WorldBinding) => void),
}));

// Every change a history is given, with its options (T-454: a value from outside replaces the
// editor's text instead of being merged into what the author is typing).
const changes = vi.hoisted(() => [] as { value: unknown; options: unknown }[]);
vi.mock("./useHistoryState", async (original) => {
  const actual = await original<typeof import("./useHistoryState")>();
  return {
    ...actual,
    useHistoryState: (() => {
      const history = actual.useHistoryState();
      const { change } = history;
      return {
        ...history,
        change: ((value: never, options?: never) => {
          changes.push({ value, options });
          return change(value, options);
        }) as typeof change,
      };
    }) as typeof actual.useHistoryState,
  };
});

vi.mock("../world/useWorldSession", () => ({
  useWorldSession: (load: (documents: LoadedWorldDocuments, binding: WorldBinding) => void) => {
    session.load = load;
    useEffect(() => {
      load(documents("Anfang"), { worldId: "world-a", generation: 1, source: "url" });
    }, [load]);
    return {
      worlds: [{ id: "world-b", title: "Zweite Welt" }],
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
    instance: { multiUser: true, signOut: true, deviceSync: true, ...capabilities.more },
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
    figureHistory,
    documentsReady,
  }: {
    manuscript: Manuscript;
    manuscriptHistory: ReturnType<typeof useHistoryState<Manuscript>>;
    figureHistory: ReturnType<typeof useHistoryState<FigureState>>;
    documentsReady: boolean;
  }) =>
    documentsReady ? (
      <>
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
        <button type="button" onClick={() => figureHistory.change({ nodes: [], edges: [] })}>
          Figur
        </button>
      </>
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
/** The list of the drafts an offer or the notice has shown, for ADA. */
const SHOWN = "quiltor.draft.v2:shown:user:ada";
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
function earlier(over: { saves?: SaveMark[]; savedAt?: number } = {}) {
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

/**
 * Saves of the manuscript that write the document down with the real contract, as the HTTP gateway
 * does before it sends anything; that the gateway refuses in these words is held by
 * documents.test.ts. Returns the documents that would have gone out.
 */
function checkedSaves() {
  const sent: ReturnType<typeof encodeManuscriptV1>[] = [];
  const save = async (data: Manuscript, revision?: number) => {
    try {
      sent.push(encodeManuscriptV1(data, revision));
    } catch (reason) {
      if (!(reason instanceof WireContractError)) throw reason;
      throw new ApplicationGatewayError("refused", SAVE_INVALID_CODE, {
        category: "invalid_request",
        params: { path: reason.path },
      });
    }
    return saved;
  };
  const { manuscript } = quiltorClient.application;
  vi.spyOn(manuscript, "save").mockImplementation((data) => save(data));
  vi.spyOn(manuscript, "saveExpected").mockImplementation(save);
  return sent;
}

const textOf = (blob: Blob) =>
  new Promise<string>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.readAsText(blob);
  });

// T-700: the client's own check refuses the document, so no request goes out.
describe("a text this version cannot send", () => {
  const open = async () => {
    const loaded = documents("Beginn");
    const bookLayout = { ...DEFAULT_BOOK_LAYOUT, widows: "6" as never };
    await act(async () =>
      session.load?.(
        { ...loaded, manuscript: { ...loaded.manuscript, bookLayout } },
        { worldId: "world-a", generation: 2, source: "open" },
      ),
    );
    return bookLayout;
  };

  it("is kept as a draft right after the failed save, and offered at the next visit", async () => {
    const sent = checkedSaves();
    renderApp();
    await screen.findByRole("button", { name: "Anfang" });
    const bookLayout = await open();
    await type("Beginn");
    await waitFor(() => expect(drafts()).toHaveLength(1), { timeout: 3000 });
    expect(sent).toEqual([]);
    expect(drafts()[0].value).toMatchObject({ chapters: [{ body: "Beginn+" }], bookLayout });

    const status = document.querySelector(".app-save-status");
    expect(status).toHaveTextContent(
      "Quiltor kann diesen Stand nicht speichern, weil er einen ungültigen Wert enthält. Deine letzten Änderungen liegen als Entwurf in diesem Browser. Mach die Änderung rückgängig, seit der das Speichern nicht mehr klappt, oder sichere deinen Text mit „Entwurf retten“.",
    );
    // The path of the refused value is for the console alone.
    expect(console.warn).toHaveBeenCalledWith(
      "save failed",
      expect.objectContaining({
        code: "save.client_invalid",
        path: expect.stringContaining("bookLayout.widows"),
      }),
    );
    expect(document.body).not.toHaveTextContent(/wire value|bookLayout/);

    cleanup();
    renderApp();
    await offer();
    const file = vi
      .spyOn(quiltorClient.platform.files, "save")
      .mockResolvedValue({ status: "saved" });
    fireEvent.click(screen.getByRole("button", { name: "Entwurf herunterladen" }));
    await waitFor(() => expect(file).toHaveBeenCalledOnce());
    const [name, content] = file.mock.calls[0];
    expect(name).toBe("Quiltor-Entwurf.txt");
    expect(await textOf(content as Blob)).toContain("Beginn+");
    expect(drafts()[0].value).toMatchObject({ chapters: [{ body: "Beginn+" }], bookLayout });
  });

  it("asks for the window to stay open where no draft can be kept", async () => {
    checkedSaves();
    vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("", "SecurityError");
    });
    renderApp();
    await screen.findByRole("button", { name: "Anfang" });
    await open();
    await type("Beginn");
    await waitFor(
      () =>
        expect(document.querySelector(".app-save-status")).toHaveTextContent(
          "Lass dieses Fenster offen. Mach die Änderung rückgängig, seit der das Speichern nicht mehr klappt, oder sichere deinen Text mit „Entwurf retten“.",
        ),
      { timeout: 3000 },
    );
  });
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
    expect(saveExpected).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      4,
      undefined,
      expect.any(Function),
    );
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

  it("leaves one at once when the world is missing, and lets go of it once it is back (T-528)", async () => {
    const save = vi.spyOn(quiltorClient.application.manuscript, "save").mockRejectedValue(
      new ApplicationGatewayError("Nicht gefunden.", "request.not_found", {
        category: "not_found",
        status: 404,
      }),
    );
    renderApp();
    await type("Anfang");
    await waitFor(() => expect(drafts().map(({ value }) => body(value))).toEqual(["Anfang+"]), {
      timeout: 3000,
    });
    // Restored from the trash meanwhile: the next save gets through.
    save.mockResolvedValue(saved);
    await type("Anfang+");
    await waitFor(() => expect(draftKeys()).toEqual([]), { timeout: 3000 });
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
    fireEvent.click(
      await screen.findByRole("button", { name: "Gespeicherte Fassung vergleichen" }),
    );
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
    const saveExpected = vi
      .spyOn(quiltorClient.application.manuscript, "saveExpected")
      .mockImplementation((_data, _revision, _continues, onSent) => {
        onSent?.({ writer: "writer-2", seq: 1 });
        return new Promise((resolve) => {
          answer = resolve;
        });
      });
    renderApp();
    await adopt();
    expect(saveExpected).toHaveBeenCalledExactlyOnceWith(DRAFT, 3, [MARK], expect.any(Function));
    expect(drafts()).toEqual([{ ...before, saves: [MARK, { writer: "writer-2", seq: 1 }] }]);
    await act(async () => answer(saved));
    await waitFor(() => expect(draftKeys()).toEqual([]));
  });

  it("takes one over whose book layout is outside the contract, with its text (T-697)", async () => {
    const value = { ...DRAFT, bookLayout: { ...DEFAULT_BOOK_LAYOUT, widows: 6 } };
    keepPageDraft(
      { holder: ADA, worldId: "world-a", family: "manuscript", page: "alt" },
      { value, baseRevision: 3 },
      { isAlive: () => false },
    );
    // It is the encoding that refused the layout.
    const sent = checkedSaves();
    renderApp();
    await adopt();
    await screen.findByRole("button", { name: "Entwurf" });
    await waitFor(() => expect(draftKeys()).toEqual([]));
    expect(sent).toHaveLength(1);
    const [request] = sent;
    expect(request.payload.chapters).toEqual([expect.objectContaining(DRAFT.chapters[0])]);
    expect(request.payload.bookLayout).toEqual({ ...value.bookLayout, widows: 5 });
  });

  it("writes nothing down when nothing was sent", async () => {
    earlier({ saves: [MARK] });
    const before = drafts();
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
    vi.spyOn(quiltorClient.application.manuscript, "saveExpected").mockImplementation(
      (_data, _revision, _continues, onSent) => {
        onSent?.(MARK);
        return Promise.resolve(saved);
      },
    );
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
    const saveExpected = vi
      .spyOn(quiltorClient.application.manuscript, "saveExpected")
      .mockImplementationOnce((_data, _revision, _continues, onSent) => {
        onSent?.(MARK);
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
    // The offer was on the screen: its mark stays as long as the draft does.
    expect(draftKeys().sort()).toEqual([key, SHOWN].sort());
    expect(drafts()).toEqual([
      { family: "manuscript", savedAt, baseRevision: 3, value: DRAFT, saves: [MARK] },
    ]);
    cleanup();

    saveExpected.mockRejectedValue(conflict());
    renderApp();
    await adopt();
    expect(await screen.findByRole("heading", { name: "Konflikt vergleichen" })).toBeVisible();
    expect(saveExpected).toHaveBeenLastCalledWith(DRAFT, 3, [MARK], expect.any(Function));
    expect(draftKeys().sort()).toEqual([key, SHOWN].sort());
  });

  it.each([
    ["the server moved on", conflict(), 3],
    ["the version it was written on is not known", undefined, undefined],
  ])(
    "replaces the text on the page when %s and the author has to decide",
    async (_n, refusal, base) => {
      keepPageDraft(
        { holder: ADA, worldId: "world-a", family: "manuscript", page: "alt" },
        { value: DRAFT, baseRevision: base, savedAt: Date.now() - 60_000 },
        { isAlive: () => false },
      );
      vi.spyOn(quiltorClient.application.manuscript, "saveExpected").mockRejectedValue(refusal);
      changes.length = 0;
      renderApp();
      await adopt();
      await screen.findByRole("heading", { name: "Konflikt vergleichen" });
      expect(changes).toEqual([{ value: DRAFT, options: { replacesText: true } }]);
    },
  );

  it("makes no second draft of it while the author has to decide", async () => {
    earlier();
    vi.spyOn(quiltorClient.application.manuscript, "saveExpected").mockRejectedValue(conflict());
    renderApp();
    await adopt();
    await screen.findByRole("heading", { name: "Konflikt vergleichen" });
    act(() => void window.dispatchEvent(new Event("pagehide")));
    // One draft, and the mark of the offer that showed it.
    expect(draftKeys().sort()).toEqual([listDrafts(ADA)[0].key, SHOWN].sort());
    expect(drafts()[0].baseRevision).toBe(3);
  });

  it("cannot be turned away from while it is under way", async () => {
    earlier();
    vi.spyOn(quiltorClient.application.manuscript, "saveExpected").mockReturnValue(
      new Promise(() => undefined),
    );
    renderApp();
    await adopt();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Dialog schließen" }));
    const backdrop = screen.getByRole("dialog").parentElement as HTMLElement;
    fireEvent.pointerDown(backdrop);
    await soon();
    await offer();
  });

  it("is followed by the comparison when the page changed in the meantime", async () => {
    earlier();
    let answer!: (result: typeof saved) => void;
    vi.spyOn(quiltorClient.application.manuscript, "saveExpected").mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const save = vi.spyOn(quiltorClient.application.manuscript, "save");
    renderApp();
    await adopt();
    await type("Anfang");
    await act(async () => answer(saved));
    expect(await screen.findByRole("heading", { name: "Konflikt vergleichen" })).toBeVisible();
    // Neither text is gone: one is on the page, the other is what the server has.
    expect(screen.getByText("Kapitel lädt …")).toBeInTheDocument();
    await pause();
    expect(save).not.toHaveBeenCalled();
    act(() => void window.dispatchEvent(new Event("pagehide")));
    expect(drafts().map(({ value, baseRevision }) => [body(value), baseRevision])).toEqual([
      ["Anfang+", undefined],
    ]);
  });

  it("does not put aside what was typed meanwhile when it is refused; it is offered again", async () => {
    earlier();
    let refuse!: (reason: unknown) => void;
    vi.spyOn(quiltorClient.application.manuscript, "saveExpected").mockReturnValue(
      new Promise((_resolve, reject) => {
        refuse = reject;
      }),
    );
    const save = vi.spyOn(quiltorClient.application.manuscript, "save").mockResolvedValue(saved);
    renderApp();
    await adopt();
    await type("Anfang");
    await act(async () => refuse(conflict()));
    expect(screen.queryByRole("heading", { name: "Konflikt vergleichen" })).toBeNull();
    await waitFor(() => expect(save).toHaveBeenCalled(), { timeout: 3000 });
    expect(body(save.mock.calls[0][0])).toBe("Anfang+");
    await offer();
    expect(drafts().map(({ value }) => body(value))).toEqual(["Entwurf"]);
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
        "Dieser Entwurf lässt sich nicht übernehmen, weil er etwas enthält, das diese Version von Quiltor nicht speichern kann. Du kannst ihn herunterladen.",
      ),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Entwurf übernehmen" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Entwurf herunterladen" }));
    await waitFor(() => expect(file).toHaveBeenCalledOnce());
    // No chapters to read a text from: the data as it is.
    expect(file.mock.calls[0][0]).toBe("Quiltor-Entwurf.json");
    fireEvent.click(screen.getByRole("button", { name: "Entwurf verwerfen" }));
    await waitFor(() => expect(draftKeys()).toEqual([]));
  });
});

describe("what is promised without a connection", () => {
  const KEPT = "Deine letzten Änderungen liegen als Entwurf in diesem Browser.";

  it("is a draft only while everything unsaved is kept as one", async () => {
    vi.spyOn(quiltorClient.application.manuscript, "save").mockRejectedValue(lost());
    vi.spyOn(quiltorClient.application.storyWorld, "save").mockReturnValue(
      new Promise(() => undefined),
    );
    renderApp();
    await type("Anfang");
    const notice = () => document.querySelector(".app-notice");
    await waitFor(() => expect(notice()).toHaveTextContent(KEPT), { timeout: 3000 });
    await type("Figur");
    expect(notice()).not.toHaveTextContent(KEPT);
    expect(notice()).toHaveTextContent(
      "Lass dieses Fenster offen, sonst können deine letzten Änderungen verloren gehen.",
    );
  });
});

describe("a draft that does not fit (F-427-1)", () => {
  const NO_SPACE =
    "Deine letzten Änderungen passen nicht mehr als Entwurf in diesen Browser. Lass dieses Fenster offen, sonst können sie verloren gehen.";
  const OTHERS = "Ältere Entwürfe belegen Platz.";
  const FREED = "Deine letzten Änderungen liegen jetzt als Entwurf in diesem Browser.";
  const notice = () => document.querySelector<HTMLElement>(".app-notice");
  const alive = { pages: [] as string[] };

  beforeEach(() => {
    alive.pages = [];
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        // A page that stays open is never let go of here; the wait ends with its signal.
        request: (_name: string, options: unknown, callback?: () => unknown) =>
          typeof options === "function"
            ? Promise.resolve(options())
            : new Promise((_resolve, reject) =>
                (options as { signal?: AbortSignal }).signal?.addEventListener("abort", () =>
                  reject(new DOMException("aborted", "AbortError")),
                ),
              ).then(callback),
        query: () =>
          Promise.resolve({ held: alive.pages.map((page) => ({ name: `quiltor-draft:${page}` })) }),
      },
    });
  });
  afterEach(() => {
    Reflect.deleteProperty(navigator, "locks");
  });

  function inWorld(worldId: string, page: string, worldTitle?: string) {
    keepPageDraft(
      { holder: ADA, worldId, family: "manuscript", page },
      { value: DRAFT, baseRevision: 4, savedAt: Date.now() - 60_000, worldTitle },
      { isAlive: () => false },
    );
  }
  /** The device takes as many drafts as it has now, and not one more. */
  function full() {
    const room = draftKeys().length;
    const setItem = localStorage.setItem.bind(localStorage);
    vi.spyOn(localStorage, "setItem").mockImplementation((key: string, value: string) => {
      const others = draftKeys().filter((other) => other !== key && !other.endsWith(":probe"));
      if (key.startsWith("quiltor.draft.v2:user") && others.length >= room)
        throw new DOMException("", "QuotaExceededError");
      setItem(key, value);
    });
  }
  async function typeWhere(reason: unknown) {
    vi.spyOn(quiltorClient.application.manuscript, "save").mockRejectedValue(reason);
    renderApp();
    await type("Anfang");
    await waitFor(() => expect(notice()).not.toBeNull(), { timeout: 3000 });
  }

  it("says so in the place of the lost connection, which the save status still names", async () => {
    full();
    await typeWhere(lost());
    expect(notice()).toHaveTextContent(NO_SPACE);
    expect(notice()).not.toHaveTextContent(OTHERS);
    expect(document.querySelector(".app-save-status")).toHaveTextContent(
      "Keine Verbindung zu Quiltor. Lass dieses Fenster offen, sonst können deine letzten Änderungen verloren gehen.",
    );
    // Nothing here to delete: the text itself can be rescued.
    fireEvent.click(
      within(notice() as HTMLElement).getByRole("button", { name: "Entwurf retten" }),
    );
    expect(
      await screen.findByRole("heading", { name: "Ungespeicherten Entwurf retten" }),
    ).toBeVisible();
  });

  it("says so after the session ended, too", async () => {
    full();
    await typeWhere(ended());
    expect(notice()).toHaveTextContent(NO_SPACE);
    expect(document.querySelector(".app-save-status")).toHaveTextContent(
      "Deine Anmeldung ist abgelaufen. Melde dich in einem neuen Tab an und lass dieses Fenster offen, sonst können deine letzten Änderungen verloren gehen.",
    );
  });

  it("tells a window that forgets its store to stay open, and keeps nothing there", async () => {
    // A desktop window on another port, or with a disposable folder (T-458). Other drafts lie
    // in the store, so it is not empty: it must not be taken for one that is full either.
    inWorld("world-b", "b1");
    const before = draftKeys();
    capabilities.more = { windowStoreKept: false };
    try {
      await typeWhere(lost());
      expect(notice()).toHaveTextContent(
        "Keine Verbindung zu Quiltor. Lass dieses Fenster offen, sonst können deine letzten Änderungen verloren gehen.",
      );
      expect(notice()).not.toHaveTextContent(NO_SPACE);
      expect(draftKeys()).toEqual(before);
    } finally {
      capabilities.more = {};
    }
  });

  it("keeps the draft where the desktop window says it keeps its store", async () => {
    capabilities.more = { windowStoreKept: true };
    try {
      await typeWhere(lost());
      expect(document.querySelector(".app-save-status")).toHaveTextContent(
        "Keine Verbindung zu Quiltor. Deine letzten Änderungen liegen als Entwurf in diesem Browser.",
      );
      expect(draftKeys().length).toBeGreaterThan(0);
    } finally {
      capabilities.more = {};
    }
  });

  it("is not what a blocked store is called", async () => {
    vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("", "SecurityError");
    });
    await typeWhere(lost());
    expect(notice()).toHaveTextContent(
      "Keine Verbindung zu Quiltor. Lass dieses Fenster offen, sonst können deine letzten Änderungen verloren gehen.",
    );
    expect(notice()).not.toHaveTextContent(NO_SPACE);
  });

  it("shows the account's other drafts; deleting one makes room, after a question", async () => {
    inWorld("world-b", "b1");
    inWorld("world-weg", "b2");
    inWorld("world-papierkorb", "b3", "Alte Welt");
    localStorage.setItem(
      "quiltor.draft.v2:user:ben:world-b:manuscript:fremd",
      JSON.stringify({ family: "manuscript", savedAt: Date.now(), value: DRAFT }),
    );
    full();
    await typeWhere(lost());
    expect(notice()).toHaveTextContent(`${NO_SPACE} ${OTHERS}`);
    fireEvent.click(
      within(notice() as HTMLElement).getByRole("button", { name: "Entwürfe ansehen" }),
    );
    const list = await screen.findByRole("dialog", { name: "Entwürfe in diesem Browser" });
    expect(list).toHaveTextContent("Lade einen Entwurf herunter oder lösche ihn");
    expect(list).toHaveTextContent("Manuskript in „Zweite Welt“");
    expect(list).toHaveTextContent("Manuskript in einer unbekannten Welt, ");
    expect(list).toHaveTextContent("Manuskript in „Alte Welt“");
    expect(within(list).getAllByRole("listitem")).toHaveLength(3);
    expect(within(list).queryByRole("button", { name: /übernehmen/ })).toBeNull();

    const remove = await within(list).findByRole("button", {
      name: /^Entwurf löschen: Manuskript in „Zweite Welt“/,
    });
    fireEvent.click(remove);
    const question = await screen.findByRole("alertdialog");
    expect(question).toHaveTextContent(
      "Dieser Entwurf wird aus diesem Browser gelöscht. Das lässt sich nicht rückgängig machen.",
    );
    expect(question).toHaveTextContent("Manuskript in „Zweite Welt“, ");
    fireEvent.click(within(question).getByRole("button", { name: "Abbrechen" }));
    expect(draftKeys()).toHaveLength(4);
    remove.focus();
    fireEvent.click(remove);
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Entwurf löschen",
      }),
    );
    await waitFor(() => expect(list).toHaveTextContent(FREED));
    // The button it was deleted with is gone; the keyboard stays in the list.
    expect(list).toContainElement(document.activeElement as HTMLElement);
    expect(notice()).toHaveTextContent(FREED);
    expect(drafts().map(({ value }) => body(value))).toEqual(["Anfang+", "Entwurf", "Entwurf"]);
    expect(draftKeys()).toHaveLength(4);
    // What was just kept names its world itself.
    expect(drafts()[0].worldTitle).toBe("Welt");
  });

  it("offers no deleting of a page's draft that is still open, its own included", async () => {
    inWorld("world-b", "lebt");
    inWorld("world-b", "zu");
    alive.pages = ["lebt"];
    full();
    await typeWhere(lost());
    fireEvent.click(
      within(notice() as HTMLElement).getByRole("button", { name: "Entwürfe ansehen" }),
    );
    const list = await screen.findByRole("dialog", { name: "Entwürfe in diesem Browser" });
    await soon();
    expect(within(list).getAllByRole("button", { name: /^Entwurf herunterladen/ })).toHaveLength(2);
    expect(within(list).getAllByRole("button", { name: /^Entwurf löschen/ })).toHaveLength(1);
  });

  it("keeps the own draft, once it is there, out of reach of deleting", async () => {
    inWorld("world-b", "zu");
    inWorld("world-b", "auch");
    full();
    await typeWhere(lost());
    fireEvent.click(
      within(notice() as HTMLElement).getByRole("button", { name: "Entwürfe ansehen" }),
    );
    const list = await screen.findByRole("dialog", { name: "Entwürfe in diesem Browser" });
    fireEvent.click((await within(list).findAllByRole("button", { name: /^Entwurf löschen/ }))[0]);
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Entwurf löschen",
      }),
    );
    await waitFor(() => expect(list).toHaveTextContent("Manuskript in „Welt“"));
    expect(within(list).getAllByRole("button", { name: /^Entwurf herunterladen/ })).toHaveLength(2);
    expect(within(list).getAllByRole("button", { name: /^Entwurf löschen/ })).toHaveLength(1);
  });

  it("is tried again when another tab lets go of a draft", async () => {
    inWorld("world-b", "b1");
    full();
    await typeWhere(lost());
    // Listening begins right after the row is shown.
    await soon();
    const key = draftKeys()[0];
    localStorage.removeItem(key);
    act(() => void window.dispatchEvent(new StorageEvent("storage", { key, newValue: null })));
    expect(notice()).toHaveTextContent(FREED);
    expect(drafts().map(({ value }) => body(value))).toEqual(["Anfang+"]);
  });

  it("is not tried again for what another tab wrote", async () => {
    inWorld("world-b", "b1");
    full();
    await typeWhere(lost());
    // Listening begins right after the row is shown.
    await soon();
    const key = draftKeys()[0];
    localStorage.removeItem(key);
    act(() => void window.dispatchEvent(new StorageEvent("storage", { key, newValue: "x" })));
    expect(notice()).toHaveTextContent(NO_SPACE);
  });
});

describe("an expired draft (T-528)", () => {
  const old = () => Date.now() - DRAFT_LIFETIME_MS - 60_000;

  it("is offered once more and goes when the offer is closed", async () => {
    earlier({ savedAt: old() });
    renderApp();
    await offer();
    expect(wasSeen(ADA, listDrafts(ADA)[0].key)).toBe(true);
    expect(
      screen.getByText("Dieser Entwurf ist abgelaufen. Wenn du ihn schließt, wird er gelöscht."),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Dialog schließen" }));
    await waitFor(noOffer);
    expect(drafts()).toEqual([]);
  });

  it("stays when taking it over fails: a failure is no answer", async () => {
    earlier({ savedAt: old() });
    vi.spyOn(quiltorClient.application.manuscript, "saveExpected").mockRejectedValue(
      new NetworkFailure("Text", new TypeError("Failed to fetch")),
    );
    renderApp();
    await adopt();
    await soon();
    expect(drafts()).toHaveLength(1);
  });
});

describe("a takeover that is not answered (T-427-3)", () => {
  const UNCLEAR = "Quiltor antwortet nicht. Ob dein Entwurf übernommen wurde, ist unklar.";
  const LATE = "Quiltor hat deinen Entwurf inzwischen gespeichert.";
  let answer: (result: unknown) => void;
  let refuse: (reason: unknown) => void;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    earlier();
    vi.spyOn(quiltorClient.application.manuscript, "saveExpected").mockImplementation(
      (_data, _revision, _continues, onSent) => {
        onSent?.(MARK);
        return new Promise((resolve, reject) => {
          answer = resolve as (result: unknown) => void;
          refuse = reject;
        });
      },
    );
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const close = () => screen.getByRole("button", { name: "Dialog schließen" });
  const notice = () => document.querySelector(".app-notice");
  const takeOverAndWait = async (ms: number) => {
    renderApp();
    await adopt();
    await wait(ms);
  };

  it("cannot be closed for 30 s, then can, says why, and keeps adopting and discarding locked", async () => {
    await takeOverAndWait(29_000);
    expect(close()).toBeDisabled();
    expect(screen.queryByText(new RegExp(UNCLEAR))).toBeNull();
    await wait(1_000);
    expect(close()).toBeEnabled();
    expect(screen.getByText(new RegExp(UNCLEAR))).toBeVisible();
    expect(screen.getByRole("button", { name: "Entwurf übernehmen" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Entwurf verwerfen" })).toBeDisabled();
  });

  it("is not given up while the offer stays open: an answer after 40 s takes it over", async () => {
    await takeOverAndWait(40_000);
    await act(async () => answer(saved));
    expect(await screen.findByRole("button", { name: "Entwurf" })).toBeVisible();
    await waitFor(() => expect(draftKeys()).toEqual([]));
  });

  it("is given up when closed: a later 200 leaves the page as it is, says so, and keeps the draft", async () => {
    const leave = vi.spyOn(quiltorClient.application.manuscript, "leaveLine");
    await takeOverAndWait(30_000);
    fireEvent.click(close());
    expect(leave).toHaveBeenCalledOnce();
    await waitFor(noOffer);
    await act(async () => answer(saved));
    await soon();
    expect(screen.getByRole("button", { name: "Anfang" })).toBeVisible();
    expect(notice()).toHaveTextContent(LATE);
    expect(drafts().map(({ value }) => body(value))).toEqual(["Entwurf"]);
    // Gone once the comparison it announces has come.
    vi.spyOn(quiltorClient.application.manuscript, "save").mockRejectedValue(conflict());
    await type("Anfang");
    await wait(1_000);
    await waitFor(() => expect(notice()?.textContent ?? "").not.toContain(LATE));
  });

  it("keeps an expired draft closed before its taking over is answered (T-528)", async () => {
    earlier({ savedAt: Date.now() - DRAFT_LIFETIME_MS - 60_000 });
    await takeOverAndWait(30_000);
    fireEvent.click(close());
    await waitFor(noOffer);
    expect(drafts().map(({ value }) => body(value))).toEqual(["Entwurf"]);
  });

  it("says no more that it was saved once other documents are loaded (F-427-15)", async () => {
    await takeOverAndWait(30_000);
    fireEvent.click(close());
    await act(async () => answer(saved));
    await soon();
    expect(notice()).toHaveTextContent(LATE);
    await act(async () =>
      session.load?.(documents("Woanders"), { worldId: "world-b", generation: 2, source: "open" }),
    );
    await soon();
    expect(notice()?.textContent ?? "").not.toContain(LATE);
  });

  it("leaves a takeover begun since locked when the one given up is answered (F-427-14)", async () => {
    keepPageDraft(
      { holder: ADA, worldId: "world-a", family: "figures", page: "alt-2" },
      {
        value: { nodes: [{ id: "ada", x: 0, y: 0, name: "Ada", type: "person" }], edges: [] },
        baseRevision: 3,
        savedAt: Date.now() - 30_000,
      },
      { isAlive: () => false },
    );
    // The answers in the order the takeovers were sent, whichever family is offered first.
    type Answer = Awaited<ReturnType<typeof quiltorClient.application.manuscript.saveExpected>>;
    const answers: ((result: Answer) => void)[] = [];
    const hold = (
      _data: unknown,
      _revision: number,
      _continues?: readonly SaveMark[],
      onSent?: (mark: SaveMark) => void,
    ) => {
      onSent?.(MARK);
      return new Promise<Answer>((resolve) => {
        answers.push(resolve);
      });
    };
    vi.spyOn(quiltorClient.application.manuscript, "saveExpected").mockImplementation(hold);
    vi.spyOn(quiltorClient.application.storyWorld, "saveExpected").mockImplementation(hold);
    await takeOverAndWait(30_000);
    // The first takeover is given up; the other draft is offered and taken over.
    fireEvent.click(close());
    await adopt();
    expect(answers).toHaveLength(2);
    expect(close()).toBeDisabled();
    await act(async () => answers[0](saved));
    await soon();
    expect(close()).toBeDisabled();
    expect(screen.getByRole("button", { name: "Entwurf verwerfen" })).toBeDisabled();
  });

  it("keeps its hint when another message in front of it is closed (F-427-16)", async () => {
    const logout = shell.logout;
    shell.logout = () => Promise.reject(new TypeError("Failed to fetch"));
    try {
      await takeOverAndWait(30_000);
      fireEvent.click(close());
      await act(async () => answer(saved));
      await soon();
      expect(notice()).toHaveTextContent(LATE);
      // Signing out fails; that message comes first, and the author closes it.
      fireEvent.click(screen.getByRole("button", { name: /Mehr|Menü|Weitere/ }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Abmelden" }));
      await waitFor(() => expect(notice()?.textContent ?? "").toContain("Abmelden"));
      expect(notice()?.textContent ?? "").not.toContain(LATE);
      fireEvent.click(
        within(notice() as HTMLElement).getByRole("button", { name: "Meldung schließen" }),
      );
      expect(notice()).toHaveTextContent(LATE);
    } finally {
      shell.logout = logout;
    }
  });

  it("is given up when closed: a later refusal does nothing", async () => {
    await takeOverAndWait(30_000);
    fireEvent.click(close());
    await act(async () => refuse(conflict()));
    await soon();
    expect(screen.queryByRole("heading", { name: "Konflikt vergleichen" })).toBeNull();
    expect(screen.getByRole("button", { name: "Anfang" })).toBeVisible();
    expect(notice()).toBeNull();
    expect(drafts().map(({ value }) => body(value))).toEqual(["Entwurf"]);
  });

  it("changes nothing when its answer comes after another world was chosen", async () => {
    await takeOverAndWait(30_000);
    fireEvent.click(close());
    selected.here = false;
    await act(async () => answer(saved));
    await soon();
    expect(notice()).toBeNull();
    expect(drafts().map(({ value }) => body(value))).toEqual(["Entwurf"]);
  });

  it("changes nothing when the answer comes after another world was chosen with the offer open", async () => {
    await takeOverAndWait(1_000);
    selected.here = false;
    await act(async () => answer(saved));
    await soon();
    expect(screen.getByRole("button", { name: "Anfang" })).toBeVisible();
    expect(drafts().map(({ value }) => body(value))).toEqual(["Entwurf"]);
  });

  it.each([
    ["an answer", () => answer(saved)],
    ["a refusal", () => refuse(conflict())],
  ])(
    "leaves the offer usable when %s comes for documents no longer shown (F-427-14)",
    async (_name, reply) => {
      await takeOverAndWait(1_000);
      expect(close()).toBeDisabled();
      selected.here = false;
      await act(async () => reply());
      await soon();
      expect(close()).toBeEnabled();
      expect(screen.getByRole("button", { name: "Entwurf verwerfen" })).toBeEnabled();
    },
  );

  it("is given up where the page cannot go on from it (F-427-10)", async () => {
    await takeOverAndWait(1_000);
    await act(async () => answer({ ...saved, goOn: () => false }));
    await soon();
    expect(screen.getByRole("button", { name: "Anfang" })).toBeVisible();
    expect(drafts().map(({ value }) => body(value))).toEqual(["Entwurf"]);
  });

  it("goes on from it once it is shown", async () => {
    const goOn = vi.fn(() => true);
    await takeOverAndWait(1_000);
    await act(async () => answer({ ...saved, goOn }));
    expect(await screen.findByRole("button", { name: "Entwurf" })).toBeVisible();
    expect(goOn).toHaveBeenCalledOnce();
  });
});

describe("the author's own version, saved from the comparison", () => {
  it("is gone on from before what was typed meanwhile is saved (F-427-10)", async () => {
    const order: string[] = [];
    vi.spyOn(quiltorClient.application.manuscript, "save")
      .mockRejectedValueOnce(conflict())
      .mockImplementation(async () => {
        order.push("save");
        return saved;
      });
    vi.spyOn(quiltorClient.application.manuscript, "saveExpected").mockImplementation(async () => {
      order.push("decision");
      return { ...saved, goOn: () => Boolean(order.push("goOn")) };
    });
    vi.spyOn(quiltorClient.platform.files, "save").mockResolvedValue({ status: "saved" });
    renderApp();
    await type("Anfang");
    fireEvent.click(
      await screen.findByRole("button", { name: "Entwurf retten" }, { timeout: 3000 }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Gespeicherte Fassung vergleichen" }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Beide Fassungen als JSON herunterladen" }),
    );
    const decide = () =>
      screen.getByRole("button", { name: "Meinen Entwurf als neue Fassung speichern" });
    await waitFor(() => expect(decide()).toBeEnabled());
    fireEvent.click(decide());
    await type("Anfang+");
    await pause();
    expect(order.slice(0, 2)).toEqual(["decision", "goOn"]);
  });

  it("has no time limit, and nothing typed after closing the comparison is saved meanwhile", async () => {
    const save = vi
      .spyOn(quiltorClient.application.manuscript, "save")
      .mockRejectedValueOnce(conflict());
    vi.spyOn(quiltorClient.application.manuscript, "saveExpected").mockReturnValue(
      new Promise(() => undefined),
    );
    vi.spyOn(quiltorClient.platform.files, "save").mockResolvedValue({ status: "saved" });
    renderApp();
    await type("Anfang");
    fireEvent.click(
      await screen.findByRole("button", { name: "Entwurf retten" }, { timeout: 3000 }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Gespeicherte Fassung vergleichen" }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Beide Fassungen als JSON herunterladen" }),
    );
    const decide = () =>
      screen.getByRole("button", { name: "Meinen Entwurf als neue Fassung speichern" });
    await waitFor(() => expect(decide()).toBeEnabled());
    fireEvent.click(decide());
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    fireEvent.click(screen.queryByRole("button", { name: "Dialog schließen" }) ?? document.body);
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Konflikt vergleichen" })).toBeNull(),
    );
    save.mockClear();
    await type("Anfang+");
    await pause();
    expect(save).not.toHaveBeenCalled();
  });
});

describe("a save tried again on its own (T-427, plan 2.7)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const failingOnce = () =>
    vi
      .spyOn(quiltorClient.application.manuscript, "save")
      .mockRejectedValueOnce(lost())
      .mockResolvedValue(saved);

  it("saves without the author's doing once there is a server again", async () => {
    const save = failingOnce();
    renderApp();
    await type("Anfang");
    await screen.findByRole("button", { name: "Erneut versuchen" }, { timeout: 3000 });
    await wait(5_000);
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Erneut versuchen" })).toBeNull(),
    );
  });

  it("is not tried while a comparison is open", async () => {
    const save = vi.spyOn(quiltorClient.application.manuscript, "save").mockRejectedValue(lost());
    vi.spyOn(quiltorClient.platform.files, "save").mockResolvedValue({ status: "saved" });
    renderApp();
    await type("Anfang");
    fireEvent.click(
      await screen.findByRole("button", { name: "Entwurf retten" }, { timeout: 3000 }),
    );
    await screen.findByRole("dialog");
    save.mockClear();
    await wait(100_000);
    act(() => void window.dispatchEvent(new Event("online")));
    expect(save).not.toHaveBeenCalled();
  });

  it("is not tried while a draft of the family is being taken over, until 30 s are over", async () => {
    earlier();
    vi.spyOn(quiltorClient.application.manuscript, "saveExpected").mockImplementation(
      (_data, _revision, _continues, onSent) => {
        onSent?.(MARK);
        return new Promise(() => undefined);
      },
    );
    const save = vi.spyOn(quiltorClient.application.manuscript, "save").mockRejectedValue(lost());
    renderApp();
    await adopt();
    // Past the offer: the family fails to save while its draft is out.
    await type("Anfang");
    await wait(1_000);
    await waitFor(() => expect(save).toHaveBeenCalled());
    save.mockClear();
    await wait(27_000);
    act(() => void window.dispatchEvent(new Event("online")));
    expect(save).not.toHaveBeenCalled();
    await wait(3_000);
    act(() => void window.dispatchEvent(new Event("online")));
    await waitFor(() => expect(save).toHaveBeenCalled());
  });
});
