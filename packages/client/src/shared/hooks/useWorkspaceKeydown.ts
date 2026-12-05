import { useEffect } from "react";
import { useLatest } from "./useLatest";

/**
 * Any modal dialog is open, whichever and however many: the page behind it takes no keys.
 *
 * Not only the topmost one, and not only one that cannot be closed (D-458, T-462). A dialog
 * below another is still open, and what she typed was meant for one of them, never for the
 * board behind both.
 */
export function modalDialogOpen(): boolean {
  return typeof document !== "undefined" && document.querySelector('[aria-modal="true"]') !== null;
}

export interface WorkspaceKeydownOptions {
  /** Where the listener sits; the phase decides what runs before it. Default: the document. */
  on?: "window" | "document";
  capture?: boolean;
  /** Called instead of the listener while a modal dialog is open. */
  behindDialog?: (event: KeyboardEvent) => void;
}

/**
 * The one way a workspace listens for its keyboard shortcuts.
 *
 * While a modal dialog is open the listener is not called: no shortcut of the page behind it
 * deletes, undoes, saves, searches or ends a mode. Keys inside the dialog are the dialog's
 * own and are not routed through here. Pass `null` to stop listening.
 */
export function useWorkspaceKeydown(
  listener: ((event: KeyboardEvent) => void) | null,
  { on = "document", capture = false, behindDialog }: WorkspaceKeydownOptions = {},
): void {
  const listenerRef = useLatest(listener);
  const behindDialogRef = useLatest(behindDialog);
  const listening = listener !== null;
  useEffect(() => {
    if (!listening) return;
    const target = on === "window" ? window : document;
    const onKeyDown = (event: Event) => {
      const keyEvent = event as KeyboardEvent;
      if (modalDialogOpen()) {
        behindDialogRef.current?.(keyEvent);
        return;
      }
      listenerRef.current?.(keyEvent);
    };
    target.addEventListener("keydown", onKeyDown, capture);
    return () => target.removeEventListener("keydown", onKeyDown, capture);
  }, [capture, listening, on]);
}
