import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import type { Manuscript } from "../../modules/manuscript";
import { ApplicationGatewayError, quiltorClient } from "../../platform";
import { App } from "../Application";
import type { LoadedWorldDocuments, WorldBinding } from "../world/useWorldSession";
import type { useHistoryState } from "./useHistoryState";

// T-439: the file of the open world is damaged. The author is told, and gets the text of this window.

const shell = vi.hoisted(() => ({
  account: { sub: "ada", email: "ada@example.org" } as { sub?: string; email?: string } | null,
  logout: () => undefined,
}));

vi.mock("../world/useWorldSession", () => ({
  useWorldSession: (load: (documents: LoadedWorldDocuments, binding: WorldBinding) => void) => {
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
  useShellStatus: () => ({ account: shell.account, logout: shell.logout }),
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

function renderApp() {
  render(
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

const BAR_TEXT =
  "Die Datei dieser Welt ist beschädigt. Quiltor legt keine neuen Sicherungen an, damit die vorhandenen erhalten bleiben.";
const BAR = new RegExp(BAR_TEXT);

async function edit(name: string) {
  fireEvent.click(await screen.findByRole("button", { name }));
}

describe("the file of the open world is damaged", () => {
  it("keeps the bar until a healthy check, also over saves that say nothing", async () => {
    const save = vi
      .spyOn(quiltorClient.application.manuscript, "save")
      .mockResolvedValueOnce({ ...saved, health: "damaged" })
      .mockResolvedValueOnce(saved)
      .mockResolvedValue({ ...saved, health: "ok" });
    renderApp();
    await edit("Anfang");
    expect(await screen.findByText(BAR, {}, { timeout: 3000 })).toBeVisible();
    await edit("Anfang+");
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2), { timeout: 3000 });
    expect(await screen.findByText(BAR)).toBeVisible();
    await edit("Anfang++");
    await waitFor(() => expect(screen.queryByText(BAR)).toBeNull(), { timeout: 3000 });
  });

  it("shows no bar while nothing was said", async () => {
    const save = vi.spyOn(quiltorClient.application.manuscript, "save").mockResolvedValue(saved);
    renderApp();
    await edit("Anfang");
    await waitFor(() => expect(save).toHaveBeenCalled(), { timeout: 3000 });
    expect(screen.queryByText(BAR)).toBeNull();
  });

  it("shows the bar when the save is refused for it", async () => {
    vi.spyOn(quiltorClient.application.manuscript, "save").mockRejectedValue(
      new ApplicationGatewayError("Beschädigt.", "world.damaged", { category: "unavailable" }),
    );
    renderApp();
    await edit("Anfang");
    expect(await screen.findByText(BAR, {}, { timeout: 3000 })).toBeVisible();
    expect(screen.getByRole("button", { name: "Entwurf retten" })).toBeVisible();
  });

  it("hands out the text of this window, without asking the server", async () => {
    const { application, platform } = quiltorClient;
    vi.spyOn(application.manuscript, "save").mockResolvedValue({ ...saved, health: "damaged" });
    const file = vi.spyOn(platform.files, "save").mockResolvedValue({ status: "saved" } as never);
    const asked = [
      application.manuscript.peek,
      application.storyWorld.peek,
      application.storyboards.peek,
      vi.spyOn(application.manuscript, "load"),
    ];
    renderApp();
    await edit("Anfang");
    fireEvent.click(
      await screen.findByRole("button", { name: "Text herunterladen" }, { timeout: 3000 }),
    );
    expect(
      await screen.findByRole("heading", { name: "Text dieser Welt herunterladen" }),
    ).toBeVisible();
    expect(screen.queryByText(/Das Speichern ist fehlgeschlagen/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Manuskripttext herunterladen" }));
    await waitFor(() => expect(file).toHaveBeenCalled());
    const content = file.mock.calls[0]?.[1] as Blob | undefined;
    expect(await content?.text()).toContain("Anfang+");
    for (const call of asked) expect(call).not.toHaveBeenCalled();
  });
});
