import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Dialog } from "../../design";
import { useApplicationShortcuts } from "./useApplicationShortcuts";

// T-427: while a draft is being taken over, its dialog cannot be closed, and no shortcut reaches
// the page behind it. Every other dialog leaves the shortcuts as they were.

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
const onClose = vi.fn();

function Page({ locked, onTop = false }: { locked: boolean; onTop?: boolean }) {
  useApplicationShortcuts({ focus: true, workspace: "text", ...handlers });
  return (
    <>
      <Dialog title="Entwurf" closeLabel="Schließen" closeDisabled={locked} onClose={onClose}>
        <input aria-label="Feld" />
      </Dialog>
      {onTop && (
        <Dialog title="Darüber" closeLabel="Zu" onClose={onClose}>
          Inhalt
        </Dialog>
      )}
    </>
  );
}

const keys = [
  { key: "z", ctrlKey: true },
  { key: "z", ctrlKey: true, shiftKey: true },
  { key: "s", ctrlKey: true },
  { key: "s", ctrlKey: true, shiftKey: true },
  { key: "k", ctrlKey: true },
  { key: "f", metaKey: true },
  { key: "Escape" },
];
const calls = () => Object.values(handlers).reduce((sum, mock) => sum + mock.mock.calls.length, 0);

describe("shortcuts behind a dialog that cannot be closed", () => {
  it("do nothing, and neither do the browser's save, search and undo", () => {
    vi.clearAllMocks();
    render(<Page locked />);
    const dialog = screen.getByRole("dialog");
    for (const key of keys) {
      const notPrevented = fireEvent.keyDown(dialog, key);
      if (key.key !== "Escape") expect(notPrevented).toBe(false);
    }
    expect(calls()).toBe(0);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("leave undo in a field of the dialog to the field", () => {
    render(<Page locked />);
    expect(fireEvent.keyDown(screen.getByLabelText("Feld"), { key: "z", ctrlKey: true })).toBe(
      true,
    );
  });

  it("work as before behind any other dialog, also one above it", () => {
    for (const page of [<Page key="a" locked={false} />, <Page key="b" locked onTop />]) {
      vi.clearAllMocks();
      const { unmount } = render(page);
      fireEvent.keyDown(screen.getAllByRole("dialog").at(-1) as HTMLElement, {
        key: "z",
        ctrlKey: true,
      });
      expect(handlers.undoManuscript).toHaveBeenCalledOnce();
      unmount();
    }
  });
});
