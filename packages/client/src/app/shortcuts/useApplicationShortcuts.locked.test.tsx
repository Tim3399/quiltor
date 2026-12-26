import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Dialog } from "../../design";
import type { Workspace } from "../../shared";
import { useApplicationShortcuts } from "./useApplicationShortcuts";

// T-427, T-462 (D-458): while any modal dialog is open, no shortcut reaches the page behind it,
// whichever dialog it is and however many there are. Keys of the dialog itself stay its own.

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

function Page({
  locked = false,
  below = true,
  onTop = false,
  workspace = "text",
}: {
  locked?: boolean;
  below?: boolean;
  onTop?: boolean;
  workspace?: Workspace;
}) {
  useApplicationShortcuts({ focus: true, workspace, ...handlers });
  return (
    <>
      {below && (
        <Dialog title="Entwurf" closeLabel="Schließen" closeDisabled={locked} onClose={onClose}>
          <input aria-label="Feld" />
        </Dialog>
      )}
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
const workspaces: Workspace[] = ["text", "figures", "timeline", "places", "storyboard"];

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
});

describe("shortcuts behind any modal dialog (T-462)", () => {
  it.each(workspaces)(
    "do nothing in the %s workspace, from the dialog or the page",
    (workspace) => {
      vi.clearAllMocks();
      render(<Page workspace={workspace} />);
      for (const target of [screen.getByRole("dialog"), document.body]) {
        for (const key of keys) {
          const notPrevented = fireEvent.keyDown(target, key);
          if (key.key !== "Escape") expect(notPrevented).toBe(false);
        }
      }
      expect(calls()).toBe(0);
    },
  );

  it("leave undo in a field of the dialog to the field, and Escape to the dialog", () => {
    vi.clearAllMocks();
    render(<Page />);
    expect(fireEvent.keyDown(screen.getByLabelText("Feld"), { key: "z", ctrlKey: true })).toBe(
      true,
    );
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
    expect(handlers.setFocus).not.toHaveBeenCalled();
  });

  it("do nothing while two dialogs are open, whichever of them can be closed", () => {
    for (const page of [
      <Page key="a" locked onTop />,
      <Page key="b" onTop />,
      <Page key="c" below={false} onTop />,
    ]) {
      vi.clearAllMocks();
      const { unmount } = render(page);
      for (const target of [...screen.getAllByRole("dialog", { hidden: true }), document.body]) {
        fireEvent.keyDown(target, { key: "z", ctrlKey: true });
      }
      expect(calls()).toBe(0);
      unmount();
    }
  });

  it("work again once the last dialog is gone", () => {
    vi.clearAllMocks();
    const { rerender } = render(<Page onTop />);
    rerender(<Page />);
    fireEvent.keyDown(document.body, { key: "z", ctrlKey: true });
    expect(handlers.undoManuscript).not.toHaveBeenCalled();

    rerender(<Page below={false} />);
    fireEvent.keyDown(document.body, { key: "z", ctrlKey: true });
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(handlers.undoManuscript).toHaveBeenCalledOnce();
    expect(handlers.setFocus).toHaveBeenCalledWith(false);
  });
});
