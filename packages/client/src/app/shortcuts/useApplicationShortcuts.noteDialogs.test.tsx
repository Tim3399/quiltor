// F-462-1: undo and redo are the application's inside a note dialog, which is modal.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Sheet } from "../../design";
import { I18nProvider } from "../../i18n";
import { NoteEditor } from "../../modules/notes";
import { useApplicationShortcuts } from "./useApplicationShortcuts";

afterEach(cleanup);

function makeHandlers() {
  return {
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
}
type Handlers = ReturnType<typeof makeHandlers>;

function FocusPage({ handlers, focus = false }: { handlers: Handlers; focus?: boolean }) {
  useApplicationShortcuts({ focus, workspace: "storyboard", ...handlers });
  return (
    <NoteEditor
      owner={{ kind: "chapter", id: "k1" }}
      label="Notiz"
      value="Der Morgen lag still."
      onChange={() => undefined}
      focus={{
        openLabel: "Im Fokus öffnen",
        title: "Notiz",
        closeLabel: "Schließen",
        editorLabel: "Notiz im Fokus",
      }}
    />
  );
}

function SheetPage({ handlers }: { handlers: Handlers }) {
  useApplicationShortcuts({ focus: false, workspace: "text", ...handlers });
  return (
    <Sheet open label="Notiz" onClose={() => undefined}>
      <div data-testid="note-editor" data-note-owner="chapter:k1" />
    </Sheet>
  );
}

describe("undo inside a note dialog", () => {
  it("undoes and redoes from the editor of the note focus mode", () => {
    const handlers = makeHandlers();
    render(
      <I18nProvider>
        <FocusPage handlers={handlers} />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Im Fokus öffnen" }));
    const content = screen.getByRole("textbox", { name: "Notiz im Fokus" });
    expect(content.closest('[aria-modal="true"]')).not.toBeNull();
    fireEvent.keyDown(content, { key: "z", ctrlKey: true });
    fireEvent.keyDown(content, { key: "z", ctrlKey: true, shiftKey: true });
    // A chapter's note undoes in the manuscript, whatever workspace shows it (T-177).
    expect(handlers.undoManuscript).toHaveBeenCalledOnce();
    expect(handlers.redoManuscript).toHaveBeenCalledOnce();
  });

  it("undoes from inside a compact note sheet", () => {
    const handlers = makeHandlers();
    const { getByTestId } = render(
      <I18nProvider>
        <SheetPage handlers={handlers} />
      </I18nProvider>,
    );
    fireEvent.keyDown(getByTestId("note-editor"), { key: "z", ctrlKey: true });
    expect(handlers.undoManuscript).toHaveBeenCalledOnce();
  });

  it("saves from the editor of the note focus mode, not from the dialog or a field of it", () => {
    const handlers = makeHandlers();
    render(
      <I18nProvider>
        <FocusPage handlers={handlers} />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Im Fokus öffnen" }));
    const content = screen.getByRole("textbox", { name: "Notiz im Fokus" });
    fireEvent.keyDown(content, { key: "s", ctrlKey: true });
    expect(handlers.flushAll).toHaveBeenCalledOnce();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "s", ctrlKey: true });
    fireEvent.keyDown(screen.getByRole("button", { name: "Schließen" }), {
      key: "s",
      ctrlKey: true,
    });
    expect(handlers.flushAll).toHaveBeenCalledOnce();
    expect(handlers.openOverlay).not.toHaveBeenCalled();
  });

  it("closes the note focus mode with Escape, by the dialog itself and not by the page behind", () => {
    const handlers = makeHandlers();
    render(
      <I18nProvider>
        <FocusPage handlers={handlers} focus />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Im Fokus öffnen" }));
    const content = screen.getByRole("textbox", { name: "Notiz im Fokus" });
    fireEvent.keyDown(content, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(handlers.setFocus).not.toHaveBeenCalled();
  });

  it("still keeps the page behind the dialog shut", () => {
    const handlers = makeHandlers();
    render(
      <I18nProvider>
        <SheetPage handlers={handlers} />
      </I18nProvider>,
    );
    fireEvent.keyDown(document.body, { key: "z", ctrlKey: true });
    expect(handlers.undoManuscript).not.toHaveBeenCalled();
  });
});
