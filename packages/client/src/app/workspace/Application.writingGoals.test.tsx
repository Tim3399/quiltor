import {
  act,
  cleanup,
  configure,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { LoadedWorldDocuments, WorldBinding } from "../world/useWorldSession";
import { capabilitiesStub, renderApp, themeStub, useOpenedWorld } from "./Application.testSupport";

// The whole workspace is drawn for each test: seconds on a busy machine, and nothing measures them.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 30_000 });
configure({ asyncUtilTimeout: 10_000 });

// T-204: the goals of the book, from the palette and from the workspace, into the status line.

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
  WorkspaceSurface: ({ onOpenWritingGoals }: { onOpenWritingGoals: () => void }) => (
    <button type="button" onClick={onOpenWritingGoals}>
      goals
    </button>
  ),
}));

afterEach(cleanup);

const dialog = () => screen.findByRole("dialog", { name: "Schreibziele" });
const close = (shown: HTMLElement) =>
  fireEvent.click(within(shown).getByRole("button", { name: "Dialog schließen" }));

it("shows the goal of the book in the status line and gives the focus back", async () => {
  renderApp();
  expect(await screen.findByText("1 Wörter gesamt")).toBeInTheDocument();
  const button = screen.getByRole("button", { name: "goals" });
  button.focus();
  fireEvent.click(button);
  const shown = await dialog();
  fireEvent.change(within(shown).getByRole("textbox", { name: "Wortziel des Buches" }), {
    target: { value: "80.000" },
  });
  expect(screen.getByText("1 Wörter gesamt")).toBeInTheDocument();
  // Closed with the cursor still in the field.
  close(shown);
  expect(await screen.findByText("1 von 80.000 Wörtern")).toBeInTheDocument();
  expect(button).toHaveFocus();
  fireEvent.click(button);
  const again = await dialog();
  fireEvent.change(within(again).getByRole("textbox", { name: "Wortziel des Buches" }), {
    target: { value: "1" },
  });
  close(again);
  expect(await screen.findByText("1 von 1 Wort")).toBeInTheDocument();
});

it("opens from the command palette and gives the focus back to where it was", async () => {
  renderApp();
  const button = await screen.findByRole("button", { name: "goals" });
  button.focus();
  act(() => {
    fireEvent.keyDown(button, { key: "k", ctrlKey: true });
  });
  fireEvent.change(await screen.findByLabelText("Suchbegriff"), {
    target: { value: "Schreibziele" },
  });
  fireEvent.click(await screen.findByRole("option", { name: /Schreibziele/ }));
  close(await dialog());
  await waitFor(() => expect(button).toHaveFocus());
});
