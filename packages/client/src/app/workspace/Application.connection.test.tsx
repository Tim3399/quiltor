import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { writeAssistantHistory } from "../../modules/assistant";
import type { Manuscript } from "../../modules/manuscript";
import {
  ApplicationGatewayError,
  NetworkFailure,
  quiltorClient,
  SAVE_TIMEOUT_CODE,
} from "../../platform";
import { App } from "../Application";
import type { LoadedWorldDocuments, WorldBinding } from "../world/useWorldSession";
import { draftKeys, keptDraft, seedV1Draft } from "./draftTestSupport";
import type { useHistoryState } from "./useHistoryState";
import { SAVE_SLOW_HINT_MS } from "./useSlowSave";

// T-425: the connection drops while the author works.

const shell = vi.hoisted(() => ({
  holder: { kind: "user", sub: "ada" } as { kind: "user"; sub: string } | { kind: "local" } | null,
  askAgain: vi.fn(),
  logout: vi.fn<() => Promise<{ logoutUrl?: string }>>(),
  leave: vi.fn(),
  close: vi.fn(),
  openExample: vi.fn(),
  markPreviewExpired: vi.fn(),
  previewExpired: false,
  // A save that is still out when the documents are to be let go.
  saveStillOut: false,
}));

vi.mock("./useAutosave", async (original) => {
  const actual = await original<typeof import("./useAutosave")>();
  return {
    ...actual,
    useAutosave: ((...args: Parameters<typeof actual.useAutosave>) => {
      const save = actual.useAutosave(...args);
      return {
        ...save,
        phase: shell.saveStillOut ? "saving" : save.phase,
        discard: (options?: { onScreen?: boolean }) =>
          shell.saveStillOut ? false : save.discard(options),
      };
    }) as typeof actual.useAutosave,
  };
});

vi.mock("../world/useWorldSession", () => ({
  useWorldSession: (load: (documents: LoadedWorldDocuments, binding: WorldBinding) => void) => {
    useEffect(() => {
      load(documents("Anfang"), { worldId: "world-a", generation: 1, source: "url" });
    }, [load]);
    return {
      worlds: [],
      world: {
        id: "world-a",
        title: "Welt",
        ...(shell.previewExpired ? { preview: true as const } : {}),
      },
      previewExpired: shell.previewExpired,
      markPreviewExpired: shell.markPreviewExpired,
      openExample: shell.openExample,
      close: shell.close,
      isSelected: (binding: WorldBinding) => binding.worldId === "world-a",
    };
  },
}));
vi.mock("../shell/useShellStatus", () => ({
  useShellStatus: () => ({
    account: { sub: "ada", email: "ada@example.org" },
    holder: shell.holder,
    askAgain: shell.askAgain,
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

const saved = { ok: true as const, zeit: "2026-11-07T10:00:00Z", revision: 9 };
const lost = () => new NetworkFailure("allgemein", new TypeError("Failed to fetch"));
const UNREACHABLE_NOT_KEPT =
  "Keine Verbindung zu Quiltor. Lass dieses Fenster offen, sonst können deine letzten Änderungen verloren gehen.";
const UNREACHABLE =
  "Keine Verbindung zu Quiltor. Deine letzten Änderungen liegen als Entwurf in diesem Browser.";
const EXIT_FAILED =
  "Die Welt bleibt offen, weil das Speichern nicht geklappt hat. Versuche es erneut oder rette deinen Entwurf.";
const LOGOUT_SAVE_FAILED =
  "Abmelden ist noch nicht möglich, weil das Speichern nicht geklappt hat. Versuche es erneut oder rette deinen Entwurf.";
const DRAFT_STAYS = "Ein Entwurf bleibt in diesem Browser, bis du dich abmelden konntest.";

const LOGOUT_FAILED =
  "Abmelden hat nicht geklappt, du bist vermutlich noch angemeldet. Prüfe deine Verbindung und versuche es erneut.";
const LOGGED_OUT_UNSAVED =
  "Du bist abgemeldet, aber dein letzter Text ist noch nicht gespeichert. Rette deinen Entwurf oder melde dich in einem neuen Tab an.";
const PREVIEW_UNSAVED =
  "Diese Vorschau ist abgelaufen und lässt sich nicht mehr speichern. Rette deinen Entwurf und lade dann die Seite neu.";
const HERE = { sub: "ada", worldId: "world-a" };
/** This page's own draft, under an id nobody knows beforehand. */
const OWN_KEY = /^quiltor\.draft\.v2:user:ada:world-a:manuscript:[0-9a-f]{32}$/;
/** The device refuses this one draft, as it does when its storage is full. */
function refuseDraft() {
  const setItem = localStorage.setItem.bind(localStorage);
  vi.spyOn(localStorage, "setItem").mockImplementation((key: string, value: string) => {
    if (OWN_KEY.test(key)) throw new DOMException("Full.", "QuotaExceededError");
    setItem(key, value);
  });
}
const EXIT_UNSAVED =
  "Die Welt bleibt offen, weil noch nicht alles gespeichert ist. Versuche es gleich erneut.";
const OTHER_WORLD = { sub: "ada", worldId: "world-b" };

const writeHistory = () => writeAssistantHistory("ada", "world-b", []);
const historyKept = () => localStorage.getItem("quiltor-assistant.v2:ada:world-b") !== null;

let save: MockInstance<typeof quiltorClient.application.manuscript.save>;

function renderApp() {
  return render(
    <I18nProvider>
      <App />
    </I18nProvider>,
  );
}

const notice = () => document.querySelector<HTMLElement>(".app-notice");
const inNotice = (text: string) => within(notice() as HTMLElement).getByText(text);
const type = (body: string) => fireEvent.click(screen.getByRole("button", { name: body }));
async function choose(item: string) {
  fireEvent.click(screen.getByRole("button", { name: /Mehr|Menü|Weitere/ }));
  fireEvent.click(await screen.findByRole("menuitem", { name: item }));
}

beforeEach(() => {
  localStorage.clear();
  shell.logout.mockReset().mockResolvedValue({});
  shell.leave.mockReset();
  shell.close.mockReset();
  shell.openExample.mockReset();
  shell.previewExpired = false;
  shell.saveStillOut = false;
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  save = vi.spyOn(quiltorClient.application.manuscript, "save").mockResolvedValue(saved);
  vi.spyOn(quiltorClient.application.storyWorld, "save").mockResolvedValue(saved);
  vi.spyOn(quiltorClient.application.storyboards, "save").mockResolvedValue(saved);
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("saving without a connection", () => {
  it("says so in the save status and in the row under the bar, until a save works", async () => {
    save.mockRejectedValue(lost());
    const { container } = renderApp();
    await screen.findByRole("button", { name: "Anfang" });
    type("Anfang");

    await waitFor(() => expect(notice()).not.toBeNull(), { timeout: 3000 });
    expect(inNotice(UNREACHABLE)).toBeVisible();
    expect(container.querySelector(".app-save-status")).toHaveTextContent(UNREACHABLE);
    expect(document.body).not.toHaveTextContent("Failed to fetch");
    // The save status is the one that announces it.
    expect(notice()?.querySelector("[aria-live]")).toHaveAttribute("aria-live", "off");

    // Neither typing on nor an attempt that is still out takes the row away.
    let fail: (reason: unknown) => void = () => undefined;
    save.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    );
    type("Anfang+");
    expect(inNotice(UNREACHABLE)).toBeVisible();
    await screen.findByText("Speichert …", {}, { timeout: 3000 });
    expect(inNotice(UNREACHABLE)).toBeVisible();
    await act(async () => fail(lost()));
    await screen.findByRole("button", { name: "Erneut versuchen" });
    expect(inNotice(UNREACHABLE)).toBeVisible();

    save.mockResolvedValue(saved);
    fireEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }));
    await waitFor(() => expect(notice()).toBeNull());
  });

  it("says to keep the window open where the draft is not kept", async () => {
    vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("Blocked.", "SecurityError");
    });
    save.mockRejectedValue(lost());
    const { container } = renderApp();
    await screen.findByRole("button", { name: "Anfang" });
    type("Anfang");
    await waitFor(() => expect(notice()).not.toBeNull(), { timeout: 3000 });
    expect(inNotice(UNREACHABLE_NOT_KEPT)).toBeVisible();
    expect(container.querySelector(".app-save-status")).toHaveTextContent(UNREACHABLE_NOT_KEPT);
  });

  it("says nothing of the connection when the save fails for another reason", async () => {
    save.mockRejectedValue(new ApplicationGatewayError("Speicher voll.", "storage.full"));
    const { container } = renderApp();
    await screen.findByRole("button", { name: "Anfang" });
    type("Anfang");
    await waitFor(
      () => expect(container.querySelector(".app-save-status")).toHaveTextContent("Speicher voll."),
      { timeout: 3000 },
    );
    expect(notice()).toBeNull();
  });
});

describe("leaving the world with unsaved text", () => {
  it("stays, says why, and leaves once the text is saved", async () => {
    save.mockRejectedValue(lost());
    renderApp();
    await screen.findByRole("button", { name: "Anfang" });
    type("Anfang");
    await choose("Zur Weltauswahl");

    expect(await screen.findByText(EXIT_FAILED)).toBeVisible();
    expect(inNotice(EXIT_FAILED).closest("[role=alert]")).not.toBeNull();
    // One message at a time.
    expect(within(notice() as HTMLElement).queryByText(UNREACHABLE)).toBeNull();
    expect(shell.close).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Anfang+" })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Meldung schließen" }));
    expect(screen.queryByText(EXIT_FAILED)).toBeNull();
    expect(inNotice(UNREACHABLE)).toBeVisible();

    save.mockResolvedValue(saved);
    await choose("Zur Weltauswahl");
    await waitFor(() => expect(shell.close).toHaveBeenCalled());
    expect(screen.queryByText(EXIT_FAILED)).toBeNull();
  });

  it("takes the message back when the text gets saved on its own", async () => {
    save.mockRejectedValueOnce(lost());
    renderApp();
    await screen.findByRole("button", { name: "Anfang" });
    type("Anfang");
    await choose("Zur Weltauswahl");
    await screen.findByText(EXIT_FAILED);
    fireEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }));
    await waitFor(() => expect(notice()).toBeNull());
    // Not back with the next edit either.
    type("Anfang+");
    await act(() => new Promise<void>((done) => setTimeout(done, 50)));
    expect(notice()).toBeNull();
  });
});

describe("signing out with unsaved text", () => {
  it("stays signed in and says why", async () => {
    save.mockRejectedValue(lost());
    renderApp();
    await screen.findByRole("button", { name: "Anfang" });
    type("Anfang");
    await choose("Abmelden");

    expect(await screen.findByText(`${LOGOUT_SAVE_FAILED} ${DRAFT_STAYS}`)).toBeVisible();
    expect(shell.logout).not.toHaveBeenCalled();
    expect(shell.leave).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Anfang+" })).toBeVisible();
  });

  it("promises no draft where none is kept", async () => {
    refuseDraft();
    save.mockRejectedValue(lost());
    renderApp();
    await screen.findByRole("button", { name: "Anfang" });
    type("Anfang");
    await choose("Abmelden");
    expect(await screen.findByText(LOGOUT_SAVE_FAILED)).toBeVisible();
  });
});

describe("signing out when the request fails", () => {
  it("keeps the editor, the drafts and saving, and says that it did not work", async () => {
    seedV1Draft(OTHER_WORLD, "manuscript", { chapters: [] }, 2);
    writeHistory();
    shell.logout.mockRejectedValue(lost());
    renderApp();
    await screen.findByRole("button", { name: "Anfang" });
    await choose("Abmelden");

    expect(await screen.findByText(LOGOUT_FAILED)).toBeVisible();
    expect(shell.leave).not.toHaveBeenCalled();
    expect(keptDraft(OTHER_WORLD, "manuscript")).not.toBeNull();
    expect(historyKept()).toBe(true);

    // The very first edit counts, and it is saved.
    type("Anfang");
    await waitFor(
      () =>
        expect(save).toHaveBeenLastCalledWith(
          expect.objectContaining({ chapters: [expect.objectContaining({ body: "Anfang+" })] }),
        ),
      { timeout: 3000 },
    );
    expect(await screen.findByText(/^Gespeichert/)).toBeVisible();
    // Saving does not make the message untrue; only the author or the next try takes it away.
    expect(screen.getByText(LOGOUT_FAILED)).toBeVisible();

    shell.logout.mockResolvedValue({ logoutUrl: "https://id.test/" });
    await choose("Abmelden");
    await waitFor(() =>
      expect(shell.leave).toHaveBeenCalledWith({ logoutUrl: "https://id.test/" }),
    );
    expect(keptDraft(OTHER_WORLD, "manuscript")).toBeNull();
    expect(historyKept()).toBe(false);
  });

  it("forgets nothing before the server has ended the session", async () => {
    seedV1Draft(OTHER_WORLD, "manuscript", { chapters: [] }, 2);
    let end: (result: { logoutUrl?: string }) => void = () => undefined;
    shell.logout.mockReturnValue(
      new Promise((resolve) => {
        end = resolve;
      }),
    );
    renderApp();
    await screen.findByRole("button", { name: "Anfang" });
    await choose("Abmelden");
    await waitFor(() => expect(shell.logout).toHaveBeenCalled());
    expect(keptDraft(OTHER_WORLD, "manuscript")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Anfang" })).toBeVisible();

    // A second click while it runs does not ask twice.
    await choose("Abmelden");
    await act(() => new Promise<void>((done) => setTimeout(done, 50)));
    expect(shell.logout).toHaveBeenCalledOnce();

    await act(async () => end({}));
    await waitFor(() => expect(shell.leave).toHaveBeenCalled());
    expect(keptDraft(OTHER_WORLD, "manuscript")).toBeNull();
  });

  async function typeWhileSigningOut() {
    let end: (result: { logoutUrl?: string }) => void = () => undefined;
    shell.logout.mockReturnValue(
      new Promise((resolve) => {
        end = resolve;
      }),
    );
    renderApp();
    await screen.findByRole("button", { name: "Anfang" });
    await choose("Abmelden");
    await waitFor(() => expect(shell.logout).toHaveBeenCalled());
    save.mockRejectedValue(
      new ApplicationGatewayError("Bitte melde dich an.", "auth.unauthenticated", {
        category: "unauthorized",
      }),
    );
    type("Anfang");
    await act(async () => end({ logoutUrl: "https://id.test/first" }));

    expect(await screen.findByRole("button", { name: "In neuem Tab anmelden" })).toBeVisible();
  }

  it("keeps text typed while the session was ending, and offers to sign in again", async () => {
    await typeWhileSigningOut();
    expect(screen.getByText(LOGGED_OUT_UNSAVED)).toBeVisible();
    expect(document.body).not.toHaveTextContent(LOGOUT_SAVE_FAILED);
    expect(screen.getByRole("button", { name: "Anfang+" })).toBeVisible();
    expect(shell.leave).not.toHaveBeenCalled();

    // Signed in again in another tab and saved: the author is not logged out any more, and
    // signing out is a whole sign-out again.
    save.mockResolvedValue(saved);
    fireEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }));
    await waitFor(() => expect(notice()).toBeNull());

    // That session may end as any other: the answer of the earlier sign-out is not its own.
    save.mockRejectedValue(
      new ApplicationGatewayError("Bitte melde dich an.", "auth.unauthenticated", {
        category: "unauthorized",
      }),
    );
    type("Anfang+");
    await choose("Abmelden");
    expect(await screen.findByText(`${LOGOUT_SAVE_FAILED} ${DRAFT_STAYS}`)).toBeVisible();
    expect(shell.leave).not.toHaveBeenCalled();
    save.mockResolvedValue(saved);

    shell.logout.mockReset().mockResolvedValue({ logoutUrl: "https://id.test/second" });
    await choose("Abmelden");
    await waitFor(() =>
      expect(shell.leave).toHaveBeenCalledWith({ logoutUrl: "https://id.test/second" }),
    );
    expect(shell.logout).toHaveBeenCalledOnce();
  });

  it("waits for a save that is still out when the session ends", async () => {
    let end: (result: { logoutUrl?: string }) => void = () => undefined;
    shell.logout.mockReturnValue(
      new Promise((resolve) => {
        end = resolve;
      }),
    );
    renderApp();
    await screen.findByRole("button", { name: "Anfang" });
    await choose("Abmelden");
    await waitFor(() => expect(shell.logout).toHaveBeenCalled());
    let arrive: () => void = () => undefined;
    save.mockReturnValueOnce(
      new Promise((resolve) => {
        arrive = () => resolve(saved);
      }),
    );
    type("Anfang");
    await waitFor(() => expect(save).toHaveBeenCalled(), { timeout: 3000 });
    await act(async () => end({}));
    expect(shell.leave).not.toHaveBeenCalled();
    await act(async () => arrive());
    await waitFor(() => expect(shell.leave).toHaveBeenCalled());
    expect(screen.queryByText(LOGGED_OUT_UNSAVED)).toBeNull();
  });

  it("goes on to the provider on the second click and keeps only the unsaved draft", async () => {
    seedV1Draft(OTHER_WORLD, "figures", { nodes: [], edges: [] }, 2);
    writeHistory();
    await typeWhileSigningOut();
    await choose("Abmelden");

    await waitFor(() =>
      expect(shell.leave).toHaveBeenCalledWith({ logoutUrl: "https://id.test/first" }),
    );
    expect(shell.logout).toHaveBeenCalledOnce();
    expect(keptDraft(OTHER_WORLD, "figures")).toBeNull();
    expect(historyKept()).toBe(false);
    expect(keptDraft({ sub: "ada", worldId: "world-a" }, "manuscript")).toMatchObject({
      value: { chapters: [{ body: "Anfang+" }] },
    });

    // Nothing more goes out on the ended session, even if the page stays open, and nothing is
    // tried again on its own either (T-427, plan 2.7).
    const sent = save.mock.calls.length;
    type("Anfang+");
    await act(() => new Promise<void>((done) => setTimeout(done, 1100)));
    act(() => void window.dispatchEvent(new Event("online")));
    expect(save).toHaveBeenCalledTimes(sent);
    // It goes into the draft instead: the author may have declined to leave (D-359).
    expect(keptDraft(HERE, "manuscript")).toMatchObject({
      value: { chapters: [{ body: "Anfang++" }] },
    });
  });

  it("keeps exactly the unsaved text, as it is now, and its index entry", async () => {
    // An older draft of the same family that the author has not decided on.
    seedV1Draft(HERE, "manuscript", { chapters: [] }, 1);
    seedV1Draft(HERE, "figures", { nodes: [], edges: [] }, 2);
    seedV1Draft(OTHER_WORLD, "manuscript", { chapters: [] }, 2);
    vi.spyOn(quiltorClient.application.manuscript, "revision").mockReturnValue(7);
    await typeWhileSigningOut();
    type("Anfang+");
    const removed = vi.spyOn(localStorage, "removeItem");
    await choose("Abmelden");
    await waitFor(() => expect(shell.leave).toHaveBeenCalled());

    expect(keptDraft(HERE, "manuscript")).toMatchObject({
      baseRevision: 7,
      value: { chapters: [{ body: "Anfang++" }] },
    });
    // At no time was it gone.
    expect(removed.mock.calls.flat().filter((key) => OWN_KEY.test(key))).toEqual([]);
    expect(keptDraft(HERE, "figures")).toBeNull();
    expect(keptDraft(OTHER_WORLD, "manuscript")).toBeNull();
    expect(draftKeys()).toEqual([expect.stringMatching(OWN_KEY)]);
  });

  it.each([
    ["nothing", false],
    ["an older draft", true],
  ])("forgets nothing when the device refuses the text and holds %s", async (_what, older) => {
    if (older) seedV1Draft(HERE, "manuscript", { chapters: [] }, 4);
    seedV1Draft(OTHER_WORLD, "figures", { nodes: [], edges: [] }, 2);
    writeHistory();
    refuseDraft();
    await typeWhileSigningOut();
    await choose("Abmelden");

    // On to the provider all the same; with unsaved text the browser asks first.
    await waitFor(() =>
      expect(shell.leave).toHaveBeenCalledWith({ logoutUrl: "https://id.test/first" }),
    );
    expect(keptDraft(OTHER_WORLD, "figures")).not.toBeNull();
    expect(historyKept()).toBe(true);
    expect(keptDraft(HERE, "manuscript")?.value ?? null).toEqual(older ? { chapters: [] } : null);
    const leaving = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(leaving);
    expect(leaving.defaultPrevented).toBe(true);
  });

  it("stays on the second click while the connection is gone", async () => {
    await typeWhileSigningOut();
    save.mockRejectedValue(lost());
    await choose("Abmelden");
    expect(await screen.findByText(LOGGED_OUT_UNSAVED)).toBeVisible();
    expect(shell.leave).not.toHaveBeenCalled();
    expect(shell.logout).toHaveBeenCalledOnce();
  });
});

describe("documents that cannot be let go of yet", () => {
  it("keeps the world open and says why", async () => {
    renderApp();
    await screen.findByRole("button", { name: "Anfang" });
    shell.saveStillOut = true;
    await choose("Zur Weltauswahl");

    expect(await screen.findByText(EXIT_UNSAVED)).toBeVisible();
    expect(shell.close).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Anfang" })).toBeVisible();

    shell.saveStillOut = false;
    await choose("Zur Weltauswahl");
    await waitFor(() => expect(shell.close).toHaveBeenCalled());
    expect(screen.queryByText(EXIT_UNSAVED)).toBeNull();
  });

  it("says that the session is over when only that is left of signing out", async () => {
    renderApp();
    await screen.findByRole("button", { name: "Anfang" });
    shell.saveStillOut = true;
    await choose("Abmelden");

    expect(await screen.findByText(LOGGED_OUT_UNSAVED)).toBeVisible();
    expect(shell.logout).toHaveBeenCalledOnce();
    expect(shell.leave).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Anfang" })).toBeVisible();
  });
});

describe("an expired example preview", () => {
  it("says why it stays open with unsaved text", async () => {
    shell.previewExpired = true;
    save.mockRejectedValue(
      new ApplicationGatewayError("Nicht gefunden.", "not_found", { category: "not_found" }),
    );
    renderApp();
    await screen.findByRole("button", { name: "Anfang" });
    type("Anfang");
    await screen.findByRole("button", { name: "Erneut versuchen" }, { timeout: 3000 });
    fireEvent.click(screen.getByRole("button", { name: "Beispielwelt öffnen" }));

    // Trying again is no way out, so the message does not offer it.
    expect(inNotice(PREVIEW_UNSAVED)).toBeVisible();
    expect(screen.queryByText(EXIT_FAILED)).toBeNull();
    expect(shell.openExample).not.toHaveBeenCalled();
    expect(shell.close).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Anfang+" })).toBeVisible();
  });

  it("opens a fresh one when nothing is unsaved", async () => {
    shell.previewExpired = true;
    renderApp();
    await screen.findByRole("button", { name: "Anfang" });
    fireEvent.click(screen.getByRole("button", { name: "Beispielwelt öffnen" }));
    await waitFor(() => expect(shell.openExample).toHaveBeenCalledWith("de"));
  });
});

describe("a manuscript save whose answer is slow (D-F-R2-5)", () => {
  const SLOW = "Quiltor antwortet gerade langsam. Dein Text liegt als Entwurf in diesem Browser.";
  const SLOW_NOT_KEPT =
    "Quiltor antwortet gerade langsam. Lass dieses Fenster offen, bis gespeichert ist.";
  const status = () => document.querySelector<HTMLElement>(".app-save-status");
  const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const timedOut = () =>
    new ApplicationGatewayError("No answer in time.", SAVE_TIMEOUT_CODE, {
      category: "unavailable",
      retryable: true,
    });

  /** Types, and waits until the save is out. Returns the ways to answer it. */
  async function saveThatHangs() {
    let answer: (value: typeof saved) => void = () => undefined;
    let fail: (reason: unknown) => void = () => undefined;
    save.mockReturnValueOnce(
      new Promise((resolve, reject) => {
        answer = resolve;
        fail = reject;
      }),
    );
    renderApp();
    await screen.findByRole("button", { name: "Anfang" });
    type("Anfang");
    while (save.mock.calls.length === 0) await advance(100);
    return { answer: (value = saved) => answer(value), fail: (reason: unknown) => fail(reason) };
  }

  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => vi.useRealTimers());

  it("tells after 15 s that it is slow, keeps waiting, and stops telling once it is saved", async () => {
    const { answer } = await saveThatHangs();
    await advance(SAVE_SLOW_HINT_MS - 200);
    expect(notice()).toBeNull();
    expect(status()).toHaveTextContent("Speichert …");
    await advance(200);
    expect(inNotice(SLOW)).toBeVisible();
    expect(status()).toHaveTextContent("Speichert …");
    expect(save).toHaveBeenCalledTimes(1);

    await advance(30_000 - SAVE_SLOW_HINT_MS);
    await act(async () => answer());
    await waitFor(() => expect(status()).toHaveTextContent(/^Gespeichert/));
    expect(notice()).toBeNull();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("says not saved after a save given up unconfirmed, and sends nothing again on its own", async () => {
    const { fail } = await saveThatHangs();
    await advance(60_000);
    await act(async () => fail(timedOut()));
    await screen.findByRole("button", { name: "Erneut versuchen" });
    expect(status()).toHaveTextContent("Nicht gespeichert");
    expect(status()).toHaveTextContent(SLOW);
    expect(inNotice(SLOW)).toBeVisible();

    await advance(10 * 60_000);
    expect(save).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }));
    await waitFor(() => expect(status()).toHaveTextContent(/^Gespeichert/));
    expect(save).toHaveBeenCalledTimes(2);
    expect(notice()).toBeNull();
  });

  it("announces the hint once, politely, while the save is out (F-R2-5-3)", async () => {
    const { fail } = await saveThatHangs();
    await advance(SAVE_SLOW_HINT_MS);
    const live = () => notice()?.querySelector("[aria-live]");
    expect(live()).toHaveAttribute("aria-live", "polite");
    expect(live()).toHaveTextContent(SLOW);
    // Given up, the save status says the same sentence; the row stops announcing it.
    await act(async () => fail(timedOut()));
    await screen.findByRole("button", { name: "Erneut versuchen" });
    expect(live()).toHaveAttribute("aria-live", "off");
  });

  it("times each request: saves one after the other, each answered in time, are not slow (F-R2-5-4)", async () => {
    const answers: Array<() => void> = [];
    save.mockImplementation(
      () =>
        new Promise((resolve) => {
          answers.push(() => resolve(saved));
        }),
    );
    renderApp();
    await screen.findByRole("button", { name: "Anfang" });
    type("Anfang");
    while (save.mock.calls.length === 0) await advance(100);
    await advance(5_000);
    type("Anfang+");
    await advance(5_000);
    await act(async () => answers[0]());
    while (save.mock.calls.length < 2) await advance(100);
    // 19 s since the first request went out, 9 s since the second: nothing is slow.
    await advance(9_000);
    expect(notice()).toBeNull();
    expect(status()).toHaveTextContent("Speichert …");
    await advance(SAVE_SLOW_HINT_MS - 9_000);
    expect(inNotice(SLOW)).toBeVisible();
    await act(async () => answers[1]());
    await waitFor(() => expect(status()).toHaveTextContent(/^Gespeichert/));
    expect(notice()).toBeNull();
  });

  it("promises no draft where the draft is not kept", async () => {
    // The device keeps nothing at all; a draft that does not fit has a message of its own.
    vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("Blocked.", "SecurityError");
    });
    const { fail } = await saveThatHangs();
    await advance(SAVE_SLOW_HINT_MS);
    expect(inNotice(SLOW_NOT_KEPT)).toBeVisible();
    expect(notice()).not.toHaveTextContent("Entwurf");
    await act(async () => fail(timedOut()));
    await screen.findByRole("button", { name: "Erneut versuchen" });
    expect(status()).toHaveTextContent(SLOW_NOT_KEPT);
  });
});
