import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Sheet } from "../../design";
import { modalDialogOpen, useWorkspaceKeydown } from "./useWorkspaceKeydown";

afterEach(cleanup);

function Listener({
  listener,
  behindDialog,
  sheet = false,
  children = "Inhalt",
}: {
  children?: ReactNode;
  listener: ((event: KeyboardEvent) => void) | null;
  behindDialog?: (event: KeyboardEvent) => void;
  sheet?: boolean;
}) {
  useWorkspaceKeydown(listener, { on: "window", behindDialog });
  return (
    <Sheet open={sheet} label="Blatt" onClose={() => undefined}>
      {children}
    </Sheet>
  );
}

describe("useWorkspaceKeydown", () => {
  it("hands a key to the workspace only while no modal dialog is open (T-462)", () => {
    const listener = vi.fn();
    const behindDialog = vi.fn();
    const { rerender } = render(<Listener listener={listener} behindDialog={behindDialog} sheet />);
    expect(modalDialogOpen()).toBe(true);

    fireEvent.keyDown(document.body, { key: "Delete" });
    expect(listener).not.toHaveBeenCalled();
    expect(behindDialog).toHaveBeenCalledOnce();

    rerender(<Listener listener={listener} behindDialog={behindDialog} />);
    expect(modalDialogOpen()).toBe(false);
    fireEvent.keyDown(document.body, { key: "Delete" });
    expect(listener).toHaveBeenCalledOnce();
    expect(behindDialog).toHaveBeenCalledOnce();
  });

  it("lets undo and save in a note editor of the topmost dialog through, and nothing else (F-462-1)", () => {
    const listener = vi.fn();
    const behindDialog = vi.fn();
    render(
      <Listener listener={listener} behindDialog={behindDialog} sheet>
        <div data-testid="note-editor" data-note-owner="chapter:k1" />
      </Listener>,
    );
    const editor = screen.getByTestId("note-editor");
    fireEvent.keyDown(editor, { key: "z", ctrlKey: true });
    expect(listener).toHaveBeenCalledOnce();
    fireEvent.keyDown(editor, { key: "s", ctrlKey: true });
    expect(listener).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(editor, { key: "s", ctrlKey: true, shiftKey: true });
    fireEvent.keyDown(editor, { key: "k", ctrlKey: true });
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "z", ctrlKey: true });
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "s", ctrlKey: true });
    expect(listener).toHaveBeenCalledTimes(2);
    expect(behindDialog).toHaveBeenCalledTimes(4);
  });

  it("keeps undo and save shut off for a note editor in a dialog that another dialog covers (F-462-2)", () => {
    const listener = vi.fn();
    const behindDialog = vi.fn();
    render(
      <>
        <Listener listener={listener} behindDialog={behindDialog} sheet>
          <div data-testid="note-editor" data-note-owner="chapter:k1" />
        </Listener>
        <Sheet open label="Oben" onClose={() => undefined}>
          Darüber
        </Sheet>
      </>,
    );
    expect(document.querySelectorAll('[aria-modal="true"]')).toHaveLength(2);
    const editor = screen.getByTestId("note-editor");
    fireEvent.keyDown(editor, { key: "z", ctrlKey: true });
    fireEvent.keyDown(editor, { key: "s", ctrlKey: true });
    expect(listener).not.toHaveBeenCalled();
    expect(behindDialog).toHaveBeenCalledTimes(2);
  });

  it("does not listen while it is given no listener", () => {
    const behindDialog = vi.fn();
    render(<Listener listener={null} behindDialog={behindDialog} sheet />);
    fireEvent.keyDown(document.body, { key: "Delete" });
    expect(behindDialog).not.toHaveBeenCalled();
  });
});
