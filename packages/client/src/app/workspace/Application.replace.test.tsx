import { cleanup, fireEvent, screen } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Workspace } from "../../shared";
import { IS_APPLE_OS } from "../../shared/shortcut";
import type { LoadedWorldDocuments, WorldBinding } from "../world/useWorldSession";
import { capabilitiesStub, renderApp, themeStub, useOpenedWorld } from "./Application.testSupport";

// T-204-5: the palette and the shortcut ask the manuscript for the replace bar, once each.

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

const asked = vi.fn<(workspace: Workspace) => void>();
vi.mock("./WorkspaceSurface", () => ({
  WorkspaceSurface: ({
    workspace,
    replaceRequest,
    onReplaceRequestTaken,
  }: {
    workspace: Workspace;
    replaceRequest: number;
    onReplaceRequestTaken: () => void;
  }) => {
    useEffect(() => {
      if (!replaceRequest) return;
      asked(workspace);
      onReplaceRequestTaken();
    }, [workspace, replaceRequest, onReplaceRequestTaken]);
    return <output aria-label="request">{`${workspace} ${replaceRequest}`}</output>;
  },
}));

beforeEach(() => asked.mockReset());
afterEach(cleanup);

const run = async (command: string) => {
  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  fireEvent.change(await screen.findByLabelText("Suchbegriff"), { target: { value: command } });
  fireEvent.click(await screen.findByRole("option", { name: new RegExp(command) }));
};

it("goes to the manuscript from another view and asks for the bar once", async () => {
  renderApp();
  await screen.findByText("text 0");
  await run("Zum Figurenboard wechseln");
  expect(screen.getByLabelText("request")).toHaveTextContent("figures 0");
  await run("Suchen und ersetzen");
  expect(asked.mock.calls).toEqual([["text"]]);
  // Taken: a manuscript that is shown again later opens no bar.
  expect(screen.getByLabelText("request")).toHaveTextContent("text 0");
});

it("asks each time the shortcut is pressed", async () => {
  renderApp();
  await screen.findByText("text 0");
  const keys = IS_APPLE_OS ? { metaKey: true, shiftKey: true } : { ctrlKey: true };
  fireEvent.keyDown(window, { key: "h", ...keys });
  fireEvent.keyDown(window, { key: "h", ...keys });
  expect(asked).toHaveBeenCalledTimes(2);
});
