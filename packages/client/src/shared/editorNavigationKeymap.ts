import { EditorSelection, type SelectionRange } from "@codemirror/state";
import type { Command, EditorView, KeyBinding } from "@codemirror/view";

/**
 * Jumping through a long text: Ctrl+End, Ctrl+Home, Page Up and Page Down (Cmd+Up and Cmd+Down
 * on a Mac), each also with Shift to extend the selection.
 *
 * CodeMirror draws only the lines near the viewport and a placeholder for the rest. Without a
 * binding the browser moves the caret through what is drawn, so Ctrl+End lands at the end of the
 * visible stretch, or does nothing at all (T-457). The commands here work on the document.
 *
 * Both editors (manuscript, notes) attach this keymap; it carries no editor-specific rule. The
 * names and the behaviour follow @codemirror/commands, which the project does not depend on:
 * only these four moves are needed, and the editors scroll inside their parent rather than in
 * CodeMirror's own scroller, which the page moves here must account for.
 */

/** The nearest ancestor that scrolls, or null when the page itself does. */
function scrollParent(element: HTMLElement): HTMLElement | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(node).overflowY)) return node;
  }
  return null;
}

function select(view: EditorView, range: SelectionRange) {
  view.dispatch({
    selection: EditorSelection.create([range]),
    scrollIntoView: true,
    userEvent: "select",
  });
}

function toDocumentEdge(end: boolean, extend: boolean): Command {
  return (view) => {
    const { main } = view.state.selection;
    const target = end ? view.state.doc.length : 0;
    select(
      view,
      extend ? EditorSelection.range(main.anchor, target) : EditorSelection.cursor(target),
    );
    return true;
  };
}

function byPage(forward: boolean, extend: boolean): Command {
  return (view) => {
    const { main } = view.state.selection;
    const line = view.defaultLineHeight;
    // A page is what the scrolling parent shows, less two lines of context; the window when the
    // editor scrolls by itself or the page does.
    const shown = (scrollParent(view.dom)?.clientHeight ?? window.innerHeight) - 2 * line;
    // On the first or last line there is no further line, and CodeMirror takes the caret to the
    // start or end of the text.
    const moved = view.moveVertically(main, forward, Math.max(line, shown));
    // The goal column rides along on the range, so a run of pages over a short line returns to the
    // column it started from, and the bidi level stays (as in @codemirror/commands). Only the main
    // range moves: neither editor allows more than one.
    select(
      view,
      extend
        ? EditorSelection.range(
            main.anchor,
            moved.head,
            moved.goalColumn,
            moved.bidiLevel ?? undefined,
          )
        : moved,
    );
    return true;
  };
}

export const editorNavigationKeymap: readonly KeyBinding[] = [
  { key: "Mod-End", run: toDocumentEdge(true, false), preventDefault: true },
  { key: "Shift-Mod-End", run: toDocumentEdge(true, true), preventDefault: true },
  { key: "Mod-Home", run: toDocumentEdge(false, false), preventDefault: true },
  { key: "Shift-Mod-Home", run: toDocumentEdge(false, true), preventDefault: true },
  // A Mac has no End and Home keys on most keyboards: Cmd+Down and Cmd+Up are the same moves.
  { mac: "Mod-ArrowDown", run: toDocumentEdge(true, false), preventDefault: true },
  { mac: "Shift-Mod-ArrowDown", run: toDocumentEdge(true, true), preventDefault: true },
  { mac: "Mod-ArrowUp", run: toDocumentEdge(false, false), preventDefault: true },
  { mac: "Shift-Mod-ArrowUp", run: toDocumentEdge(false, true), preventDefault: true },
  { key: "PageDown", run: byPage(true, false), preventDefault: true },
  { key: "Shift-PageDown", run: byPage(true, true), preventDefault: true },
  { key: "PageUp", run: byPage(false, false), preventDefault: true },
  { key: "Shift-PageUp", run: byPage(false, true), preventDefault: true },
];
