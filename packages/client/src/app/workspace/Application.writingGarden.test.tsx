import {
  act,
  cleanup,
  configure,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { LoadedWorldDocuments, WorldBinding } from "../world/useWorldSession";
import { capabilitiesStub, renderApp, themeStub, useOpenedWorld } from "./Application.testSupport";

// The whole workspace is drawn for each test: seconds on a busy machine, and nothing measures them.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 30_000 });
configure({ asyncUtilTimeout: 10_000 });

// T-489: the ways into the writing garden, and from it to the minimum.

vi.mock("../world/useWorldSession", () => ({
  useWorldSession: (load: (documents: LoadedWorldDocuments, binding: WorldBinding) => void) => {
    useOpenedWorld(load);
    return {
      worlds: [],
      world: { id: "world-a", title: "Welt" },
      close: vi.fn(),
      isSelected: () => true,
    };
  },
}));
vi.mock("../shell/useShellStatus", () => ({
  useShellStatus: () => ({
    askAgain: () => undefined,
    account: { email: "author@example.org" },
    logout: vi.fn(),
    leave: vi.fn(),
  }),
}));
vi.mock("../shell/useCapabilities", () => ({ useCapabilities: () => capabilitiesStub() }));
vi.mock("../shell/useTheme", () => ({ useTheme: () => themeStub() }));
vi.mock("./WorkspaceSurface", () => ({
  WorkspaceSurface: ({ onOpenGarden, garden }: { onOpenGarden: () => void; garden: ReactNode }) => (
    <>
      <button type="button" onClick={onOpenGarden}>
        menu
      </button>
      {garden}
    </>
  ),
}));

afterEach(cleanup);

const dialog = () => screen.findByRole("dialog", { name: "Schreibgarten" });

it("opens from the workspace and gives the focus back", async () => {
  renderApp();
  const menu = await screen.findByRole("button", { name: "menu" });
  // No day has counted yet.
  expect(screen.queryByRole("button", { name: /^Schreibgarten/ })).toBeNull();
  menu.focus();
  fireEvent.click(menu);
  const shown = await dialog();
  expect(within(shown).getByText(/^Hier wächst etwas/)).toBeInTheDocument();
  fireEvent.click(within(shown).getByRole("button", { name: "Dialog schließen" }));
  await waitFor(() => expect(menu).toHaveFocus());
});

it("opens from the palette, leads to the minimum, and the focus goes back to where it was", async () => {
  renderApp();
  const menu = await screen.findByRole("button", { name: "menu" });
  menu.focus();
  act(() => {
    fireEvent.keyDown(menu, { key: "k", ctrlKey: true });
  });
  fireEvent.change(await screen.findByLabelText("Suchbegriff"), {
    target: { value: "Schreibgarten" },
  });
  fireEvent.click(await screen.findByRole("option", { name: /Schreibgarten/ }));
  fireEvent.click(within(await dialog()).getByRole("button", { name: "Tagesminimum ändern" }));
  const goals = await screen.findByRole("dialog", { name: "Schreibziele" });
  const minimum = within(goals).getByRole("textbox", { name: "Tagesminimum für den Garten" });
  await waitFor(() => expect(minimum).toHaveFocus());
  expect(screen.queryByRole("dialog", { name: "Schreibgarten" })).toBeNull();
  fireEvent.change(minimum, { target: { value: "1" } });
  fireEvent.click(within(goals).getByRole("button", { name: "Dialog schließen" }));
  await waitFor(() => expect(menu).toHaveFocus());
  fireEvent.click(menu);
  expect(within(await dialog()).getByText(/1 Wort /)).toBeInTheDocument();
});
