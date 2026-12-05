import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Sheet } from "../../design";
import { modalDialogOpen, useWorkspaceKeydown } from "./useWorkspaceKeydown";

afterEach(cleanup);

function Listener({
  listener,
  behindDialog,
  sheet = false,
}: {
  listener: ((event: KeyboardEvent) => void) | null;
  behindDialog?: (event: KeyboardEvent) => void;
  sheet?: boolean;
}) {
  useWorkspaceKeydown(listener, { on: "window", behindDialog });
  return (
    <Sheet open={sheet} label="Blatt" onClose={() => undefined}>
      Inhalt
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

  it("does not listen while it is given no listener", () => {
    const behindDialog = vi.fn();
    render(<Listener listener={null} behindDialog={behindDialog} sheet />);
    fireEvent.keyDown(document.body, { key: "Delete" });
    expect(behindDialog).not.toHaveBeenCalled();
  });
});
