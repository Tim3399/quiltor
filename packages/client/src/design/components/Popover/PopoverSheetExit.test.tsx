import { cleanup, fireEvent, render as renderAlone, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DropdownMenu } from "../../patterns/DropdownMenu";
import { MenuItem, MenuSubmenu } from "../Menu";
import { OverlayLabels } from "../Sheet";

const LABELS = { close: "Schließen", back: "Zurück" };
const render = (ui: ReactNode) =>
  renderAlone(<OverlayLabels.Provider value={LABELS}>{ui}</OverlayLabels.Provider>);

beforeEach(() => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// T-118: on a compact screen every sheet a menu makes has a way out that can be seen and named.
describe("the way out of a compact menu sheet", () => {
  it("closes a menu and leads a submenu back to its parent only", () => {
    render(
      <DropdownMenu
        label="Aktionen"
        renderTrigger={({ ref, ...trigger }) => (
          <button {...trigger} ref={ref}>
            Aktionen öffnen
          </button>
        )}
      >
        <MenuItem label="Umbenennen" onSelect={() => {}} />
        <MenuSubmenu label="Verschieben">
          <MenuItem label="Nach oben" onSelect={() => {}} />
        </MenuSubmenu>
      </DropdownMenu>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Aktionen öffnen" }));
    const menu = screen.getByRole("dialog", { name: "Aktionen" });
    const close = screen.getByRole("button", { name: "Schließen" });
    // The content keeps the initial focus; the way out stands before it in the order.
    expect(screen.getByRole("menuitem", { name: "Umbenennen" })).toHaveFocus();
    expect(menu.querySelector("button")).toBe(close);

    fireEvent.click(screen.getByRole("menuitem", { name: "Verschieben" }));
    const submenu = screen.getByRole("dialog", { name: "Verschieben" });
    const back = screen.getByRole("button", { name: "Zurück" });
    expect(submenu.querySelector("button")).toBe(back);
    fireEvent.click(back);
    expect(screen.queryByRole("dialog", { name: "Verschieben" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "Aktionen" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Schließen" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "Aktionen öffnen" })).toHaveFocus();
  });

  it("is reached from an item with Tab and Shift+Tab, which stay in the sheet (F-N25s1-2)", () => {
    render(
      <DropdownMenu
        label="Aktionen"
        renderTrigger={({ ref, ...trigger }) => (
          <button {...trigger} ref={ref}>
            Aktionen öffnen
          </button>
        )}
      >
        <MenuItem label="Umbenennen" onSelect={() => {}} />
      </DropdownMenu>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Aktionen öffnen" }));
    const item = screen.getByRole("menuitem", { name: "Umbenennen" });
    const close = screen.getByRole("button", { name: "Schließen" });
    expect(item).toHaveFocus();
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(close).toHaveFocus();
    item.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(close).toHaveFocus();
  });
});
