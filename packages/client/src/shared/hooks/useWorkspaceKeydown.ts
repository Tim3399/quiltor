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
  return typeof document !== "undefined" && document.querySelector(LOCKING_DIALOG) !== null;
}

/**
 * A modal dialog that locks the page behind it: every one, except a sheet that explicitly
 * passes the workspace keys on (the compact assistant, D-546).
 */
const LOCKING_DIALOG = '[aria-modal="true"]:not([data-passes-workspace-keys])';

/**
 * The key is aimed at something behind the topmost modal dialog (F-462-1).
 *
 * Three keys still reach the workspace from inside the topmost dialog: undo, redo and save,
 * aimed at a note editor there (saving changes nothing she did not write; D-507). The note focus mode and the compact note sheets are modal, and their
 * editor has no history of its own; undo is the application's (T-177). Every other key, and
 * undo anywhere else in a dialog, stays shut off, as does everything aimed behind it.
 */
function keyBehindDialog(event: KeyboardEvent): boolean {
  if (!modalDialogOpen()) return false;
  const dialogs = document.querySelectorAll(LOCKING_DIALOG);
  const topmost = dialogs[dialogs.length - 1];
  const target = event.target;
  const modifier = event.ctrlKey || event.metaKey;
  const undoOrRedo = modifier && /^z$/i.test(event.key);
  const save = modifier && !event.shiftKey && /^s$/i.test(event.key);
  if (!(undoOrRedo || save) || !(target instanceof Element)) return true;
  const editor = target.closest("[data-note-owner]");
  return !(editor !== null && topmost.contains(editor));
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
 * While a modal dialog is open the listener is not called for a key aimed behind it: no
 * shortcut of the page behind it deletes, undoes, saves, searches or ends a mode. Undo, redo and save
 * in a note editor of the topmost dialog run on (F-462-1). Pass `null` to stop listening.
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
      if (keyBehindDialog(keyEvent)) {
        behindDialogRef.current?.(keyEvent);
        return;
      }
      listenerRef.current?.(keyEvent);
    };
    target.addEventListener("keydown", onKeyDown, capture);
    return () => target.removeEventListener("keydown", onKeyDown, capture);
  }, [capture, listening, on]);
}
