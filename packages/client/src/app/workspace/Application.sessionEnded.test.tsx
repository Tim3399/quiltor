import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import type { Manuscript } from "../../modules/manuscript";
import { ApplicationGatewayError, quiltorClient } from "../../platform";
import { App } from "../Application";
import type { LoadedWorldDocuments, WorldBinding } from "../world/useWorldSession";
import { readDraft, writeDraft } from "./draftStore";
import type { useHistoryState } from "./useHistoryState";

// T-58 P7b: the session ends while the author types. Nothing typed may be lost.

const shell = vi.hoisted(() => ({
  account: { sub: "ada", email: "ada@example.org" } as { sub?: string; email?: string } | null,
  logout: () => Promise.resolve({}),
  leave: (): void => undefined,
}));
// What the app tells the world session when the page is left (T-430).
const leaving = vi.hoisted(() => ({ hasUnsavedChanges: (): boolean => false }));

vi.mock("../world/useWorldSession", () => ({
  useWorldSession: (
    load: (documents: LoadedWorldDocuments, binding: WorldBinding) => void,
    hasUnsavedChanges: () => boolean,
  ) => {
    leaving.hasUnsavedChanges = hasUnsavedChanges;
    useEffect(() => {
      load(documents("Anfang"), { worldId: "world-a", generation: 1, source: "url" });
    }, [load]);
    return {
      worlds: [],
      world: { id: "world-a", title: "Welt" },
      close: vi.fn(),
      isSelected: (binding: WorldBinding) => binding.worldId === "world-a",
    };
  },
}));
vi.mock("../shell/useShellStatus", () => ({
  useShellStatus: () => ({ account: shell.account, logout: shell.logout, leave: shell.leave }),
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
        data-epoch={manuscriptHistory.epoch}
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
      <p role="status" data-epoch={manuscriptHistory.epoch}>
        Kapitel lädt …
      </p>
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

const ADA = { sub: "ada", worldId: "world-a" };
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

beforeEach(() => {
  localStorage.clear();
  shell.account = { sub: "ada", email: "ada@example.org" };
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

describe("typing after the session ended", () => {
  it("asks to sign in in a new tab, keeps a draft and saves it on retry", async () => {
    const save = vi
      .spyOn(quiltorClient.application.manuscript, "save")
      .mockRejectedValueOnce(ended())
      .mockResolvedValue(saved);
    const open = vi
      .spyOn(quiltorClient.platform.externalNavigation, "open")
      .mockImplementation(() => undefined);
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "Anfang" }));
    expect(
      await screen.findByText(
        "Deine Anmeldung ist abgelaufen. Melde dich in einem neuen Tab an, dein Text bleibt hier erhalten.",
        {},
        { timeout: 3000 },
      ),
    ).toBeVisible();
    // The workspace stays: no sign-in gate takes the text away.
    expect(screen.getByRole("button", { name: "Anfang+" })).toBeVisible();
    expect(readDraft(ADA, "manuscript")).toMatchObject({
      baseRevision: 4,
      value: { chapters: [{ body: "Anfang+" }] },
    });

    fireEvent.click(screen.getByRole("button", { name: "In neuem Tab anmelden" }));
    expect(open).toHaveBeenCalledWith("/login?ui_locales=de");

    fireEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }));
    await waitFor(() => expect(readDraft(ADA, "manuscript")).toBeNull());
    expect(save).toHaveBeenLastCalledWith(
      expect.objectContaining({ chapters: [expect.objectContaining({ body: "Anfang+" })] }),
    );
  });
});

describe("typing over the world limit", () => {
  it("keeps a draft, and the retry that saves lets go of it (F-429-1)", async () => {
    vi.spyOn(quiltorClient.application.manuscript, "save")
      .mockRejectedValueOnce(
        new ApplicationGatewayError("Kontingent erreicht", "world.quota", {
          category: "forbidden",
        }),
      )
      .mockResolvedValue(saved);
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "Anfang" }));
    await waitFor(
      () =>
        expect(readDraft(ADA, "manuscript")).toMatchObject({
          baseRevision: 4,
          value: { chapters: [{ body: "Anfang+" }] },
        }),
      { timeout: 3000 },
    );
    fireEvent.click(await screen.findByRole("button", { name: "Erneut versuchen" }));
    await waitFor(() => expect(readDraft(ADA, "manuscript")).toBeNull());
  });
});

describe("leaving the page", () => {
  it("has unsaved changes from the edit until the server has confirmed it", async () => {
    let answer!: (result: typeof saved) => void;
    vi.spyOn(quiltorClient.application.manuscript, "save").mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    renderApp();
    const chapter = await screen.findByRole("button", { name: "Anfang" });
    expect(leaving.hasUnsavedChanges()).toBe(false);
    fireEvent.click(chapter);
    expect(leaving.hasUnsavedChanges()).toBe(true);
    await waitFor(() => expect(quiltorClient.application.manuscript.save).toHaveBeenCalled(), {
      timeout: 3000,
    });
    expect(leaving.hasUnsavedChanges()).toBe(true);
    await act(async () => answer(saved));
    await waitFor(() => expect(leaving.hasUnsavedChanges()).toBe(false));
  });
});

describe("a manuscript larger than the device's storage", () => {
  it("keeps the hint and the text on the page when the draft does not fit", async () => {
    // localStorage holds about 5 MB per origin. A draft beyond that is refused with
    // QuotaExceededError; the platform store swallows it, so nothing is kept on the device,
    // and the page must carry on exactly as without a draft (T-58 P7b).
    const setItem = localStorage.setItem.bind(localStorage);
    vi.spyOn(localStorage, "setItem").mockImplementation((key: string, value: string) => {
      if (key.startsWith("quiltor.draft")) {
        throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
      }
      setItem(key, value);
    });
    vi.spyOn(quiltorClient.application.manuscript, "save").mockRejectedValue(ended());
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "Anfang" }));

    expect(
      await screen.findByText(
        "Deine Anmeldung ist abgelaufen. Melde dich in einem neuen Tab an, dein Text bleibt hier erhalten.",
        {},
        { timeout: 3000 },
      ),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Anfang+" })).toBeVisible();
    expect(screen.getByRole("button", { name: "In neuem Tab anmelden" })).toBeVisible();
    expect(localStorage.getItem("quiltor.draft.v1:ada:world-a:manuscript")).toBeNull();
  });
});

describe("a draft kept from an earlier visit", () => {
  it("is offered and adopted against the revision it was written on", async () => {
    writeDraft(ADA, "manuscript", DRAFT, 4);
    const saveExpected = vi
      .spyOn(quiltorClient.application.manuscript, "saveExpected")
      .mockResolvedValue(saved);
    renderApp();

    expect(
      await screen.findByRole("heading", { name: "Ungespeicherter Entwurf gefunden: Manuskript" }),
    ).toBeVisible();
    expect(screen.getByText(/Betroffen: Eins\./)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Entwurf übernehmen" }));

    expect(await screen.findByRole("button", { name: "Entwurf" })).toBeVisible();
    expect(saveExpected).toHaveBeenCalledWith(DRAFT, 4);
    expect(readDraft(ADA, "manuscript")).toBeNull();
  });

  it("counts as unsaved while it is being adopted, and no longer afterwards", async () => {
    writeDraft(ADA, "manuscript", DRAFT, 4);
    let answer!: (result: typeof saved) => void;
    vi.spyOn(quiltorClient.application.manuscript, "saveExpected").mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    renderApp();
    const adopt = await screen.findByRole("button", { name: "Entwurf übernehmen" });
    expect(leaving.hasUnsavedChanges()).toBe(false);
    fireEvent.click(adopt);
    // Nothing is dirty here; only the save under way says so.
    expect(leaving.hasUnsavedChanges()).toBe(true);
    await act(async () => answer(saved));
    expect(await screen.findByRole("button", { name: "Entwurf" })).toBeVisible();
    expect(leaving.hasUnsavedChanges()).toBe(false);
  });

  it("opens the conflict dialog when the server moved on, never overwriting it", async () => {
    writeDraft(ADA, "manuscript", DRAFT, 4);
    vi.spyOn(quiltorClient.application.manuscript, "saveExpected").mockRejectedValue(
      new ApplicationGatewayError("Revision geändert", "document.revision_conflict", {
        category: "conflict",
      }),
    );
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "Entwurf übernehmen" }));

    expect(await screen.findByRole("heading", { name: "Konflikt vergleichen" })).toBeVisible();
    // The draft replaced the text: an editor must show it (T-454).
    expect(document.querySelector("[data-epoch]")).toHaveAttribute("data-epoch", "2");
    // Still there until the author decides in the conflict dialog.
    expect(readDraft(ADA, "manuscript")).not.toBeNull();
  });

  // T-429: closing the offer decides nothing.
  const pause = () => act(() => new Promise<void>((done) => setTimeout(done, 1200)));
  const closeOffer = async () => {
    await screen.findByRole("heading", { name: /Ungespeicherter Entwurf/ });
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    fireEvent.click(screen.queryByRole("button", { name: /schlie/i }) ?? document.body);
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: /Ungespeicherter Entwurf/ })).toBeNull(),
    );
  };

  it("survives closing the offer and saving something else, and is offered again", async () => {
    writeDraft(ADA, "manuscript", DRAFT, 4);
    const save = vi.spyOn(quiltorClient.application.manuscript, "save").mockResolvedValue(saved);
    const { unmount } = renderApp();
    await closeOffer();

    fireEvent.click(await screen.findByRole("button", { name: "Anfang" }));
    await waitFor(() => expect(save).toHaveBeenCalled(), { timeout: 3000 });
    await pause();
    expect(readDraft(ADA, "manuscript")).toMatchObject({ baseRevision: 4, value: DRAFT });

    unmount();
    renderApp();
    expect(await screen.findByRole("heading", { name: /Ungespeicherter Entwurf/ })).toBeVisible();
  });

  it("goes with the next save once this page wrote over it", async () => {
    writeDraft(ADA, "manuscript", DRAFT, 4);
    vi.spyOn(quiltorClient.application.manuscript, "save")
      .mockRejectedValueOnce(ended())
      .mockResolvedValue(saved);
    renderApp();
    await closeOffer();

    fireEvent.click(await screen.findByRole("button", { name: "Anfang" }));
    await waitFor(
      () =>
        expect(readDraft(ADA, "manuscript")).toMatchObject({
          value: { chapters: [{ body: "Anfang+" }] },
        }),
      { timeout: 3000 },
    );
    fireEvent.click(await screen.findByRole("button", { name: "Erneut versuchen" }));
    await waitFor(() => expect(readDraft(ADA, "manuscript")).toBeNull());
  });

  it("survives when this page's own draft did not fit and the retry saves", async () => {
    writeDraft(ADA, "manuscript", DRAFT, 4);
    const setItem = localStorage.setItem.bind(localStorage);
    vi.spyOn(localStorage, "setItem").mockImplementation((key: string, value: string) => {
      if (key.startsWith("quiltor.draft.v1:ada:")) throw new DOMException("", "QuotaExceededError");
      setItem(key, value);
    });
    const save = vi
      .spyOn(quiltorClient.application.manuscript, "save")
      .mockRejectedValueOnce(ended())
      .mockResolvedValue(saved);
    renderApp();
    await closeOffer();

    fireEvent.click(await screen.findByRole("button", { name: "Anfang" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Erneut versuchen" }, { timeout: 3000 }),
    );
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    await pause();
    expect(readDraft(ADA, "manuscript")).toMatchObject({ value: DRAFT });
  });

  const decide = async (choice: string) => {
    vi.spyOn(quiltorClient.platform.files, "save").mockResolvedValue({ status: "saved" });
    fireEvent.click(await screen.findByRole("button", { name: "Gespeicherte Fassung laden" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Beide Fassungen als JSON herunterladen" }),
    );
    await waitFor(() => expect(screen.getByRole("button", { name: choice })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: choice }));
  };
  const conflict = () =>
    new ApplicationGatewayError("Revision geändert", "document.revision_conflict", {
      category: "conflict",
    });

  for (const choice of [
    "Meinen Entwurf als neue Fassung speichern",
    "Gespeicherte Fassung übernehmen",
  ])
    it(`goes once the author adopted it and decided the conflict: ${choice}`, async () => {
      writeDraft(ADA, "manuscript", DRAFT, 4);
      vi.spyOn(quiltorClient.application.manuscript, "saveExpected")
        .mockRejectedValueOnce(conflict())
        .mockResolvedValue(saved);
      renderApp();
      fireEvent.click(await screen.findByRole("button", { name: "Entwurf übernehmen" }));
      await decide(choice);
      await waitFor(() => expect(readDraft(ADA, "manuscript")).toBeNull());
    });

  it("survives loading the server's version over other unsaved text", async () => {
    writeDraft(ADA, "manuscript", DRAFT, 4);
    vi.spyOn(quiltorClient.application.manuscript, "save").mockRejectedValue(conflict());
    renderApp();
    await closeOffer();
    fireEvent.click(await screen.findByRole("button", { name: "Anfang" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Entwurf retten" }, { timeout: 3000 }),
    );
    await decide("Gespeicherte Fassung übernehmen");
    await screen.findByRole("button", { name: "Serverstand" });
    expect(readDraft(ADA, "manuscript")).toMatchObject({ value: DRAFT });
  });

  it("is gone after discarding it", async () => {
    writeDraft(ADA, "manuscript", DRAFT, 4);
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "Entwurf verwerfen" }));

    await waitFor(() => expect(readDraft(ADA, "manuscript")).toBeNull());
    expect(screen.queryByRole("heading", { name: /Ungespeicherter Entwurf/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Anfang" })).toBeVisible();
  });

  it("is not offered to another user signed in on this device", async () => {
    writeDraft(ADA, "manuscript", DRAFT, 4);
    shell.account = { sub: "ben", email: "ben@example.org" };
    renderApp();

    expect(await screen.findByRole("button", { name: "Anfang" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: /Ungespeicherter Entwurf/ })).toBeNull();
  });

  it("is removed when the author signs out", async () => {
    writeDraft(ADA, "manuscript", DRAFT, 4);
    writeDraft({ ...ADA, worldId: "world-b" }, "figures", { nodes: [], edges: [] }, 2);
    const leave = vi.fn();
    shell.leave = leave;
    renderApp();
    fireEvent.click(await screen.findByRole("button", { name: "Entwurf verwerfen" }));

    fireEvent.click(await screen.findByRole("button", { name: /Mehr|Menü|Weitere/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Abmelden" }));

    await waitFor(() => expect(leave).toHaveBeenCalled());
    expect(readDraft({ ...ADA, worldId: "world-b" }, "figures")).toBeNull();
  });
});

describe("local mode", () => {
  it("keeps no draft and offers nothing without a signed-in user", async () => {
    shell.account = null;
    vi.spyOn(quiltorClient.application.manuscript, "save").mockRejectedValue(ended());
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "Anfang" }));
    await act(() => new Promise<void>((done) => setTimeout(done, 1200)));

    const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i));
    expect(keys.filter((key) => key?.startsWith("quiltor.draft"))).toEqual([]);
    expect(screen.queryByRole("heading", { name: /Ungespeicherter Entwurf/ })).toBeNull();
  });
});
