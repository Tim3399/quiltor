import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApplicationGatewayError, quiltorClient } from "../../platform";
import type { LoadedWorldDocuments, WorldBinding } from "../world/useWorldSession";
import {
  capabilitiesStub,
  documents,
  mockServerAhead,
  renderApp,
  saved,
  TypingSurface,
  type TypingSurfaceProps,
  themeStub,
  useOpenedWorld,
} from "./Application.testSupport";

// A preview of the example world that the server has dropped: leaving it for a fresh one, and an
// answer to a conflict that finds it gone.

const session = vi.hoisted(() => ({
  load: null as null | ((documents: LoadedWorldDocuments, binding: WorldBinding) => void),
  close: vi.fn(),
  openExample: vi.fn<(locale: string) => Promise<void>>(),
  markPreviewExpired: vi.fn(),
}));

vi.mock("../world/useWorldSession", () => ({
  useWorldSession: (load: (documents: LoadedWorldDocuments, binding: WorldBinding) => void) => {
    session.load = load;
    useOpenedWorld(load);
    return {
      worlds: [],
      world: { id: "world-a", title: "Welt", preview: true },
      previewExpired: true,
      markPreviewExpired: session.markPreviewExpired,
      openExample: session.openExample,
      close: session.close,
      isSelected: (binding: WorldBinding) => binding.worldId === "world-a",
    };
  },
}));
vi.mock("../shell/useShellStatus", () => ({
  useShellStatus: () => ({
    account: { sub: "ada", email: "ada@example.org" },
    askAgain: () => undefined,
    logout: vi.fn(),
  }),
}));
vi.mock("../shell/useCapabilities", () => ({ useCapabilities: () => capabilitiesStub() }));
vi.mock("../shell/useTheme", () => ({ useTheme: () => themeStub() }));
vi.mock("../overlays/OverlayHost", () => ({
  OverlayHost: ({ overlay, assistantOpen }: { overlay: string | null; assistantOpen: boolean }) => (
    <output aria-label="open above the text">
      {[overlay, assistantOpen && "assistant"].filter(Boolean).join(" ") || "nothing"}
    </output>
  ),
}));
vi.mock("./WorkspaceSurface", () => ({
  WorkspaceSurface: (props: TypingSurfaceProps) => <TypingSurface {...props} />,
}));

const RESCUE = "Entwurf retten";
const openAbove = () => screen.getByRole("status", { name: "open above the text", hidden: true });
const freshExample = () =>
  fireEvent.click(screen.getByRole("button", { name: "Beispielwelt öffnen", hidden: true }));
const refuse = (code: string, category: "conflict" | "not_found" | "unavailable") =>
  new ApplicationGatewayError(`Abgelehnt: ${code}`, code, { category });

beforeEach(() => {
  localStorage.clear();
  session.close.mockReset();
  session.markPreviewExpired.mockReset();
  session.openExample.mockReset().mockImplementation(async () => {
    session.load?.(documents("Frisch"), { worldId: "world-a", generation: 2, source: "open" });
  });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  mockServerAhead();
  vi.spyOn(quiltorClient.platform.files, "save").mockResolvedValue({ status: "saved" });
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("leaving an expired preview for a fresh one", () => {
  it("closes the old session before it opens the new one", async () => {
    renderApp();
    await screen.findByRole("button", { name: "Anfang" });
    freshExample();
    expect(await screen.findByRole("button", { name: "Frisch" })).toBeVisible();
    expect(session.close).toHaveBeenCalledOnce();
    expect(session.close.mock.invocationCallOrder[0]).toBeLessThan(
      session.openExample.mock.invocationCallOrder[0],
    );
  });

  it("takes neither the assistant nor a dialog along", async () => {
    renderApp();
    await screen.findByRole("button", { name: "Anfang" });
    fireEvent.click(screen.getByRole("button", { name: /Assistent/ }));
    fireEvent.click(screen.getByRole("button", { name: /Such/ }));
    expect(openAbove()).toHaveTextContent("palette assistant");
    freshExample();
    await screen.findByRole("button", { name: "Frisch" });
    expect(openAbove()).toHaveTextContent("nothing");
  });

  it("does not come back with the recovery dialog of the old text", async () => {
    const save = vi.spyOn(quiltorClient.application.manuscript, "save");
    save.mockRejectedValueOnce(refuse("x", "unavailable")).mockResolvedValue(saved);
    renderApp();
    fireEvent.click(await screen.findByRole("button", { name: "Anfang" }));
    fireEvent.click(await screen.findByRole("button", { name: RESCUE }, { timeout: 3000 }));
    expect(await screen.findByRole("dialog")).toBeVisible();
    // The next edit is saved while the dialog stands open, so the world can be left.
    fireEvent.click(screen.getByRole("button", { name: "Anfang+", hidden: true }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2), { timeout: 3000 });
    await act(async () => undefined);
    freshExample();
    await waitFor(() => expect(session.openExample).toHaveBeenCalledWith("de"));
    expect(await screen.findByRole("button", { name: "Frisch" })).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("a save into a preview", () => {
  it.each([
    ["is gone, and the page says so", refuse("world.not_found", "not_found"), 1],
    ["cannot be reached, which says nothing about it", refuse("x", "unavailable"), 0],
  ])("that %s", async (_, reason, times) => {
    const save = vi.spyOn(quiltorClient.application.manuscript, "save").mockRejectedValue(reason);
    renderApp();
    fireEvent.click(await screen.findByRole("button", { name: "Anfang" }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce(), { timeout: 3000 });
    await act(async () => undefined);
    expect(session.markPreviewExpired).toHaveBeenCalledTimes(times);
  });
});

describe("an answer to a conflict that the server refuses", () => {
  /** The author keeps the own version, and the server answers with `reason`. */
  async function decideAgainst(reason: Error) {
    vi.spyOn(quiltorClient.application.manuscript, "save").mockRejectedValue(
      refuse("revision", "conflict"),
    );
    const saveExpected = vi
      .spyOn(quiltorClient.application.manuscript, "saveExpected")
      .mockRejectedValue(reason);
    renderApp();
    fireEvent.click(await screen.findByRole("button", { name: "Anfang" }));
    fireEvent.click(await screen.findByRole("button", { name: RESCUE }, { timeout: 3000 }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Gespeicherte Fassung vergleichen" }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Beide Fassungen als JSON herunterladen" }),
    );
    const keep = await screen.findByRole("button", {
      name: "Meinen Entwurf als neue Fassung speichern",
    });
    await waitFor(() => expect(keep).toBeEnabled());
    fireEvent.click(keep);
    expect(await within(screen.getByRole("dialog")).findByText(reason.message)).toBeVisible();
    expect(saveExpected).toHaveBeenCalledOnce();
  }

  it("says in the dialog that the preview is gone, and leaves the world as it is", async () => {
    await decideAgainst(refuse("world.gone", "not_found"));
    expect(session.markPreviewExpired).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Anfang+", hidden: true })).toBeInTheDocument();
  });

  it("says in the dialog that the world is damaged, without the bar", async () => {
    await decideAgainst(refuse("world.damaged", "unavailable"));
    expect(screen.queryByText(/Die Datei dieser Welt ist beschädigt/)).toBeNull();
    expect(screen.getByRole("button", { name: "Anfang+", hidden: true })).toBeInTheDocument();
  });
});
