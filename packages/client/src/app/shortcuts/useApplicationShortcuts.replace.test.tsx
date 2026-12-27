import { cleanup, fireEvent, render, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Workspace } from "../../shared";
import { IS_APPLE_OS } from "../../shared/shortcut";
import { useApplicationShortcuts } from "./useApplicationShortcuts";

afterEach(cleanup);

function press(workspace: Workspace) {
  const openOverlay = vi.fn();
  const openReplace = vi.fn();
  renderHook(() =>
    useApplicationShortcuts({
      focus: false,
      setFocus: vi.fn(),
      openOverlay,
      openReplace,
      flushAll: vi.fn().mockResolvedValue(undefined),
      workspace,
      undoManuscript: vi.fn(),
      redoManuscript: vi.fn(),
      undoFigures: vi.fn(),
      redoFigures: vi.fn(),
      undoStoryboards: vi.fn(),
      redoStoryboards: vi.fn(),
    }),
  );
  const event = new KeyboardEvent("keydown", {
    key: "h",
    ...(IS_APPLE_OS ? { metaKey: true, shiftKey: true } : { ctrlKey: true }),
    cancelable: true,
    bubbles: true,
  });
  fireEvent(window, event);
  return { openOverlay, openReplace, prevented: event.defaultPrevented };
}

it("opens the replace bar in the manuscript and nothing else", () => {
  const { openOverlay, openReplace, prevented } = press("text");
  expect(openReplace).toHaveBeenCalledOnce();
  expect(openOverlay).not.toHaveBeenCalled();
  expect(prevented).toBe(true);
});

it("leaves the key to the browser in the other views", () => {
  const { openReplace, prevented } = press("figures");
  expect(openReplace).not.toHaveBeenCalled();
  expect(prevented).toBe(false);
});

it("keeps the browser's own action back behind an open dialog", () => {
  render(<div role="dialog" aria-modal="true" />);
  const { openReplace, prevented } = press("text");
  expect(openReplace).not.toHaveBeenCalled();
  expect(prevented).toBe(true);
});
