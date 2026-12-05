import { useEffect } from "react";
import type { VersionsOpenOptions } from "../../modules/history";
import { noteOwnerFamily } from "../../modules/notes";
import type { Workspace } from "../../shared";

function isField(target: EventTarget | null): boolean {
  return /input|textarea|select/i.test((target as HTMLElement | null)?.tagName || "");
}

/** A dialog that must be seen to its end is on top: nothing behind it changes meanwhile. */
function pageIsLocked(): boolean {
  const top = [...document.querySelectorAll('[aria-modal="true"]')].at(-1);
  return top?.hasAttribute("data-close-disabled") ?? false;
}

export function useApplicationShortcuts({
  focus,
  setFocus,
  openOverlay,
  flushAll,
  workspace,
  undoManuscript,
  redoManuscript,
  undoFigures,
  redoFigures,
  undoStoryboards,
  redoStoryboards,
  versionsAvailable = true,
}: {
  focus: boolean;
  setFocus: (focus: boolean) => void;
  openOverlay: (overlay: "palette" | "versions", options?: VersionsOpenOptions) => void;
  flushAll: () => Promise<void>;
  workspace: Workspace;
  undoManuscript: () => void;
  redoManuscript: () => void;
  undoFigures: () => void;
  redoFigures: () => void;
  undoStoryboards: () => void;
  redoStoryboards: () => void;
  /** False while the open world is an example preview: the shortcut opens no versions. */
  versionsAvailable?: boolean;
}) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const modifier = event.metaKey || event.ctrlKey;
      if (pageIsLocked()) {
        // Not the browser's own save, search or undo either; that one reaches the editor behind
        // the dialog. Undo in a field belongs to the field.
        const ofField = /^z$/i.test(event.key) && isField(event.target);
        if (modifier && !ofField && /^[sfkz]$/i.test(event.key)) event.preventDefault();
        return;
      }
      if (event.key === "Escape" && focus) {
        event.preventDefault();
        setFocus(false);
        return;
      }
      if (modifier && event.shiftKey && event.key.toLowerCase() === "s") {
        event.preventDefault();
        if (versionsAvailable) openOverlay("versions", { tab: "versions", focusNote: true });
        return;
      }
      if (modifier && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void flushAll().catch(() => undefined);
        return;
      }
      if (modifier && (event.key.toLowerCase() === "f" || event.key.toLowerCase() === "k")) {
        event.preventDefault();
        openOverlay("palette");
      }
      const inField = isField(event.target);
      if (modifier && !inField && event.key.toLowerCase() === "z") {
        event.preventDefault();
        // In a note editor, undo belongs to the family that holds the note, not to the
        // workspace that shows it: a Storyboard card showing a chapter's note undoes in the
        // manuscript (T-177). The editor names its owner in data-note-owner.
        const owner = (event.target as Element | null)
          ?.closest?.("[data-note-owner]")
          ?.getAttribute("data-note-owner");
        const family = owner ? noteOwnerFamily(owner) : null;
        if (family === "manuscript") event.shiftKey ? redoManuscript() : undoManuscript();
        else if (family === "figures") event.shiftKey ? redoFigures() : undoFigures();
        else if (family === "storyboards") event.shiftKey ? redoStoryboards() : undoStoryboards();
        else if (workspace === "text") event.shiftKey ? redoManuscript() : undoManuscript();
        else if (workspace === "storyboard") event.shiftKey ? redoStoryboards() : undoStoryboards();
        else event.shiftKey ? redoFigures() : undoFigures();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    flushAll,
    focus,
    openOverlay,
    redoFigures,
    redoManuscript,
    redoStoryboards,
    setFocus,
    undoFigures,
    undoManuscript,
    undoStoryboards,
    versionsAvailable,
    workspace,
  ]);
}
