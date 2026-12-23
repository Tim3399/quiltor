import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import type { Manuscript } from "../../modules/manuscript";
import { ApplicationGatewayError, quiltorClient } from "../../platform";
import { App } from "../Application";
import type { LoadedWorldDocuments, WorldBinding } from "../world/useWorldSession";
import { draftKeys, keptDraft, seedV1Draft } from "./draftTestSupport";
import type { useHistoryState } from "./useHistoryState";

// T-58 P7b: the session ends while the author types. Nothing typed may be lost.

const shell = vi.hoisted(() => ({
  account: { sub: "ada", email: "ada@example.org" } as { sub?: string; email?: string } | null,
  holder: { kind: "user", sub: "ada" } as { kind: "user"; sub: string } | { kind: "local" } | null,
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
    expect(keptDraft(ADA, "manuscript")).toMatchObject({
      baseRevision: 4,
      value: { chapters: [{ body: "Anfang+" }] },
    });

    // The web keeps the tab: only the desktop window signs in again on the spot (T-460).
    expect(screen.queryByRole("button", { name: "Erneut anmelden" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "In neuem Tab anmelden" }));
    await waitFor(() => expect(open).toHaveBeenCalledWith("/login?ui_locales=de"));

    fireEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }));
    await waitFor(() => expect(keptDraft(ADA, "manuscript")).toBeNull());
    expect(save).toHaveBeenLastCalledWith(
      expect.objectContaining({ chapters: [expect.objectContaining({ body: "Anfang+" })] }),
    );
  });

  // T-460: in the desktop window the system browser is a dead end (/login answers 403 there).
  it("falls back to the provider's page when the server does not accept the code", async () => {
    vi.spyOn(quiltorClient.application.manuscript, "save").mockRejectedValueOnce(ended());
    const open = vi
      .spyOn(quiltorClient.platform.externalNavigation, "open")
      .mockImplementation(() => undefined);
    vi.spyOn(quiltorClient.platform.session, "openCode").mockResolvedValue("code-1");
    vi.spyOn(quiltorClient.platform.session, "reopensInPlace").mockReturnValue(true);
    vi.spyOn(quiltorClient.application.identity, "reopen").mockRejectedValue(ended());
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "Anfang" }));
    await screen.findByRole("button", { name: "Erneut anmelden" }, { timeout: 3000 });
    fireEvent.click(screen.getByRole("button", { name: "Erneut anmelden" }));

    await waitFor(() => expect(open).toHaveBeenCalledWith("/login?ui_locales=de"));
  });

  it("signs the desktop window in again on the spot, and saves only once the code is spent", async () => {
    const save = vi
      .spyOn(quiltorClient.application.manuscript, "save")
      .mockRejectedValueOnce(ended())
      .mockResolvedValue(saved);
    const open = vi
      .spyOn(quiltorClient.platform.externalNavigation, "open")
      .mockImplementation(() => undefined);
    vi.spyOn(quiltorClient.platform.session, "openCode").mockResolvedValue("code-1");
    vi.spyOn(quiltorClient.platform.session, "reopensInPlace").mockReturnValue(true);
    // The cookie is back only when the server has answered: the code is held until released.
    let spend = (): void => undefined;
    const reopen = vi.spyOn(quiltorClient.application.identity, "reopen").mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          spend = resolve;
        }),
    );
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "Anfang" }));
    await screen.findByRole("button", { name: "Erneut anmelden" }, { timeout: 3000 });
    expect(save).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Erneut anmelden" }));
    await waitFor(() => expect(reopen).toHaveBeenCalledWith("code-1"));
    // Time for a retry that did not wait: its save would leave without the cookie and get its
    // 401 again, and the author would have to press the button twice (F-460s2-3).
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(save).toHaveBeenCalledTimes(1);

    spend();
    await waitFor(() => expect(keptDraft(ADA, "manuscript")).toBeNull());
    expect(save).toHaveBeenCalledTimes(2);
    expect(open).not.toHaveBeenCalled();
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
        expect(keptDraft(ADA, "manuscript")).toMatchObject({
          baseRevision: 4,
          value: { chapters: [{ body: "Anfang+" }] },
        }),
      { timeout: 3000 },
    );
    fireEvent.click(await screen.findByRole("button", { name: "Erneut versuchen" }));
    await waitFor(() => expect(keptDraft(ADA, "manuscript")).toBeNull());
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
        "Deine Anmeldung ist abgelaufen. Melde dich in einem neuen Tab an und lass dieses Fenster offen, sonst können deine letzten Änderungen verloren gehen.",
        {},
        { timeout: 3000 },
      ),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Anfang+" })).toBeVisible();
    expect(screen.getByRole("button", { name: "In neuem Tab anmelden" })).toBeVisible();
    expect(keptDraft(ADA, "manuscript")).toBeNull();
  });
});

describe("a draft kept from an earlier visit", () => {
  it("is offered and adopted against the revision it was written on", async () => {
    seedV1Draft(ADA, "manuscript", DRAFT, 4);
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
    expect(saveExpected).toHaveBeenCalledWith(DRAFT, 4, undefined, expect.any(Function));
    expect(keptDraft(ADA, "manuscript")).toBeNull();
  });

  it("counts as unsaved while it is being adopted, and no longer afterwards", async () => {
    seedV1Draft(ADA, "manuscript", DRAFT, 4);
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
    seedV1Draft(ADA, "manuscript", DRAFT, 4);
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
    expect(keptDraft(ADA, "manuscript")).not.toBeNull();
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
    seedV1Draft(ADA, "manuscript", DRAFT, 4);
    const save = vi.spyOn(quiltorClient.application.manuscript, "save").mockResolvedValue(saved);
    const { unmount } = renderApp();
    await closeOffer();

    fireEvent.click(await screen.findByRole("button", { name: "Anfang" }));
    await waitFor(() => expect(save).toHaveBeenCalled(), { timeout: 3000 });
    await pause();
    expect(keptDraft(ADA, "manuscript")).toMatchObject({ baseRevision: 4, value: DRAFT });

    unmount();
    renderApp();
    expect(await screen.findByRole("heading", { name: /Ungespeicherter Entwurf/ })).toBeVisible();
  });

  it("stays when this page's own draft goes with the save it was kept for", async () => {
    seedV1Draft(ADA, "manuscript", DRAFT, 4);
    vi.spyOn(quiltorClient.application.manuscript, "save")
      .mockRejectedValueOnce(ended())
      .mockResolvedValue(saved);
    renderApp();
    await closeOffer();

    fireEvent.click(await screen.findByRole("button", { name: "Anfang" }));
    await waitFor(
      () =>
        expect(keptDraft(ADA, "manuscript")).toMatchObject({
          value: { chapters: [{ body: "Anfang+" }] },
        }),
      { timeout: 3000 },
    );
    fireEvent.click(await screen.findByRole("button", { name: "Erneut versuchen" }));
    await waitFor(() => expect(keptDraft(ADA, "manuscript")).toMatchObject({ value: DRAFT }));
  });

  it("survives when this page's own draft did not fit and the retry saves", async () => {
    seedV1Draft(ADA, "manuscript", DRAFT, 4);
    const setItem = localStorage.setItem.bind(localStorage);
    vi.spyOn(localStorage, "setItem").mockImplementation((key: string, value: string) => {
      if (key.startsWith("quiltor.draft.v2:user:ada:"))
        throw new DOMException("", "QuotaExceededError");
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
    expect(keptDraft(ADA, "manuscript")).toMatchObject({ value: DRAFT });
  });

  const decide = async (choice: string) => {
    vi.spyOn(quiltorClient.platform.files, "save").mockResolvedValue({ status: "saved" });
    fireEvent.click(
      await screen.findByRole("button", { name: "Gespeicherte Fassung vergleichen" }),
    );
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
      seedV1Draft(ADA, "manuscript", DRAFT, 4);
      vi.spyOn(quiltorClient.application.manuscript, "saveExpected")
        .mockRejectedValueOnce(conflict())
        .mockResolvedValue(saved);
      renderApp();
      fireEvent.click(await screen.findByRole("button", { name: "Entwurf übernehmen" }));
      await decide(choice);
      await waitFor(() => expect(keptDraft(ADA, "manuscript")).toBeNull());
    });

  it("survives loading the server's version over other unsaved text", async () => {
    seedV1Draft(ADA, "manuscript", DRAFT, 4);
    vi.spyOn(quiltorClient.application.manuscript, "save").mockRejectedValue(conflict());
    renderApp();
    await closeOffer();
    fireEvent.click(await screen.findByRole("button", { name: "Anfang" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Entwurf retten" }, { timeout: 3000 }),
    );
    await decide("Gespeicherte Fassung übernehmen");
    await screen.findByRole("button", { name: "Serverstand" });
    expect(keptDraft(ADA, "manuscript")).toMatchObject({ value: DRAFT });
  });

  it("is gone after discarding it", async () => {
    seedV1Draft(ADA, "manuscript", DRAFT, 4);
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "Entwurf verwerfen" }));

    await waitFor(() => expect(keptDraft(ADA, "manuscript")).toBeNull());
    expect(screen.queryByRole("heading", { name: /Ungespeicherter Entwurf/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Anfang" })).toBeVisible();
  });

  it("is not offered to another user signed in on this device", async () => {
    seedV1Draft(ADA, "manuscript", DRAFT, 4);
    shell.account = { sub: "ben", email: "ben@example.org" };
    shell.holder = { kind: "user", sub: "ben" };
    renderApp();

    expect(await screen.findByRole("button", { name: "Anfang" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: /Ungespeicherter Entwurf/ })).toBeNull();
  });

  it("is removed when the author signs out", async () => {
    seedV1Draft(ADA, "manuscript", DRAFT, 4);
    seedV1Draft({ ...ADA, worldId: "world-b" }, "figures", { nodes: [], edges: [] }, 2);
    const leave = vi.fn();
    shell.leave = leave;
    renderApp();
    fireEvent.click(await screen.findByRole("button", { name: "Entwurf verwerfen" }));

    fireEvent.click(await screen.findByRole("button", { name: /Mehr|Menü|Weitere/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Abmelden" }));

    await waitFor(() => expect(leave).toHaveBeenCalled());
    expect(keptDraft({ ...ADA, worldId: "world-b" }, "figures")).toBeNull();
  });
});

describe("whose work it is", () => {
  async function typeAndFail() {
    vi.spyOn(quiltorClient.application.manuscript, "save").mockRejectedValue(ended());
    renderApp();
    fireEvent.click(await screen.findByRole("button", { name: "Anfang" }));
    await screen.findByRole("button", { name: "Erneut versuchen" }, { timeout: 3000 });
  }

  it("is the one person's of a local server: kept and offered there, and to no account", async () => {
    shell.account = null;
    shell.holder = { kind: "local" };
    await typeAndFail();
    expect(draftKeys()).toEqual([
      expect.stringMatching(/^quiltor\.draft\.v2:local:world-a:manuscript:/),
    ]);
    cleanup();
    renderApp();
    expect(await screen.findByRole("heading", { name: /Ungespeicherter Entwurf/ })).toBeVisible();
    cleanup();
    shell.holder = { kind: "user", sub: "local" };
    renderApp();
    await screen.findByRole("button", { name: "Anfang" });
    await act(() => new Promise<void>((done) => setTimeout(done, 50)));
    expect(screen.queryByRole("heading", { name: /Ungespeicherter Entwurf/ })).toBeNull();
  });

  it("is unknown while the server has not said: nothing is kept or offered", async () => {
    localStorage.setItem(
      "quiltor.draft.v2:local:world-a:manuscript:andere",
      JSON.stringify({ family: "manuscript", savedAt: Date.now(), baseRevision: 4, value: DRAFT }),
    );
    shell.account = null;
    shell.holder = null;
    await typeAndFail();
    expect(draftKeys()).toEqual(["quiltor.draft.v2:local:world-a:manuscript:andere"]);
    expect(screen.queryByRole("heading", { name: /Ungespeicherter Entwurf/ })).toBeNull();
  });
});
