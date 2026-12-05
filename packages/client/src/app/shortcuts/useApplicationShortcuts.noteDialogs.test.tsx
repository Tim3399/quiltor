// F-462-1: undo and redo are the application's inside a note dialog, which is modal.
import { cleanup, fireEvent, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Sheet } from "../../design";
import { I18nProvider } from "../../i18n";
import { NoteFocusMode } from "../../modules/notes/NoteFocusMode";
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

function FocusPage({ handlers }: { handlers: Handlers }) {
  useApplicationShortcuts({ focus: false, workspace: "storyboard", ...handlers });
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <NoteFocusMode
      owner={{ kind: "chapter", id: "k1" } as never}
      value="Der Morgen lag still."
      references={[]}
      marks={[]}
      onChange={() => undefined}
      candidates={[]}
      onOpenReference={() => undefined}
      copy={
        {
          title: "Notiz",
          closeLabel: "Schließen",
          editorLabel: "Notiz",
          openLabel: "Öffnen",
        } as never
      }
      returnFocusRef={trigger}
      onClose={() => undefined}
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
    const content = document.querySelector(".cm-content") as HTMLElement;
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
