import { cleanup, screen } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { uiLocaleStorageKey } from "../../i18n";
import type { LoadedWorldDocuments, WorldBinding } from "../world/useWorldSession";
import { capabilitiesStub, documents, renderApp, themeStub } from "./Application.testSupport";

vi.mock("../world/useWorldSession", () => ({
  useWorldSession: (load: (documents: LoadedWorldDocuments, binding: WorldBinding) => void) => {
    useEffect(() => {
      load(documents("Wort ".repeat(1234)), { worldId: "world-a", generation: 1, source: "url" });
    }, [load]);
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
vi.mock("./WorkspaceSurface", () => ({ WorkspaceSurface: () => null }));

afterEach(() => {
  cleanup();
  localStorage.removeItem(uiLocaleStorageKey);
});

it.each([
  ["de", "1.234 Wörter gesamt"],
  ["en", "1,234 words in total"],
])("groups the digits of the word total the way the %s interface does", async (locale, total) => {
  localStorage.setItem(uiLocaleStorageKey, locale);
  renderApp();
  expect(await screen.findByText(total)).toBeInTheDocument();
});
