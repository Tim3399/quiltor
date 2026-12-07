import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Dialog, Sheet } from "../../design";
import { useApplicationShortcuts } from "./useApplicationShortcuts";

// T-485 (D-546): the compact assistant is a modal sheet only because it covers the screen. A
// sheet marked passesWorkspaceKeys lets undo reach the world; every other modal dialog still
// locks the page behind it (D-507, D-508), and undo in a field stays the field's.

afterEach(cleanup);

const handlers = {
  setFocus: vi.fn(),
  openOverlay: vi.fn(),
  flushAll: vi.fn().mockResolvedValue(undefined),
  undoManuscript: vi.fn(),
  redoManuscript: vi.fn(),
  undoFigures: vi.fn(),
  redoFigures: vi.fn(),
  undoStoryboards: vi.fn(),
  redoStoryboards: vi.fn(),
};

beforeEach(() => {
  for (const handler of Object.values(handlers)) handler.mockClear();
});

function Page({ passes = true, dialogOnTop = false }: { passes?: boolean; dialogOnTop?: boolean }) {
  useApplicationShortcuts({ focus: false, workspace: "figures", ...handlers });
  return (
    <>
      <Sheet open label="Lokaler Assistent" onClose={() => {}} passesWorkspaceKeys={passes}>
        <button type="button">Alle übernehmen</button>
        <textarea aria-label="Nachricht" />
      </Sheet>
      {dialogOnTop && (
        <Dialog title="Neuer Chat" closeLabel="Schließen" onClose={() => {}}>
          <button type="button">Bestätigen</button>
        </Dialog>
      )}
    </>
  );
}

describe("a sheet that passes the workspace keys", () => {
  it("lets undo and redo from inside the sheet reach the world", () => {
    render(<Page />);
    fireEvent.keyDown(screen.getByRole("button", { name: "Alle übernehmen" }), {
      key: "z",
      ctrlKey: true,
    });
    fireEvent.keyDown(screen.getByRole("button", { name: "Alle übernehmen" }), {
      key: "z",
      ctrlKey: true,
      shiftKey: true,
    });
    expect(handlers.undoFigures).toHaveBeenCalledTimes(1);
    expect(handlers.redoFigures).toHaveBeenCalledTimes(1);
  });

  it("leaves undo in a text field of the sheet to the field", () => {
    render(<Page />);
    const field = screen.getByRole("textbox", { name: "Nachricht" });
    expect(fireEvent.keyDown(field, { key: "z", ctrlKey: true })).toBe(true);
    expect(handlers.undoFigures).not.toHaveBeenCalled();
  });

  it("is the only exception: the same sheet without the marker locks undo", () => {
    render(<Page passes={false} />);
    fireEvent.keyDown(screen.getByRole("button", { name: "Alle übernehmen" }), {
      key: "z",
      ctrlKey: true,
    });
    expect(handlers.undoFigures).not.toHaveBeenCalled();
  });

  it("does not open a real dialog on top of it", () => {
    render(<Page dialogOnTop />);
    fireEvent.keyDown(screen.getByRole("button", { name: "Bestätigen" }), {
      key: "z",
      ctrlKey: true,
    });
    expect(handlers.undoFigures).not.toHaveBeenCalled();
  });
});
