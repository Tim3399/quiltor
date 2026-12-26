import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApplicationGatewayError, quiltorClient } from "../../platform";
import type { LoadedWorldDocuments, WorldBinding } from "../world/useWorldSession";
import {
  capabilitiesStub,
  mockServerAhead,
  renderApp,
  saved,
  TypingSurface,
  type TypingSurfaceProps,
  themeStub,
  useOpenedWorld,
} from "./Application.testSupport";

// T-439: the file of the open world is damaged. The author is told, and gets the text of this window.

const shell = vi.hoisted(() => ({
  account: { sub: "ada", email: "ada@example.org" } as { sub?: string; email?: string } | null,
  logout: () => undefined,
}));

vi.mock("../world/useWorldSession", () => ({
  useWorldSession: (load: (documents: LoadedWorldDocuments, binding: WorldBinding) => void) => {
    useOpenedWorld(load);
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
  useCapabilities: () => capabilitiesStub(),
}));
vi.mock("../shell/useTheme", () => ({ useTheme: () => themeStub() }));
vi.mock("./WorkspaceSurface", () => ({
  WorkspaceSurface: (props: TypingSurfaceProps) => <TypingSurface {...props} />,
}));

beforeEach(() => {
  localStorage.clear();
  shell.account = { sub: "ada", email: "ada@example.org" };
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  mockServerAhead();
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
