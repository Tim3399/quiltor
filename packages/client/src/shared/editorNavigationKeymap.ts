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
 * only these four moves are needed. The page moves must know which element scrolls: the
 * manuscript scrolls in an ancestor, a note in CodeMirror's own scroller (see `pageHeight`).
 */

/** The nearest ancestor that scrolls, or null when the page itself does. */
function scrollParent(element: HTMLElement): HTMLElement | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(node).overflowY)) return node;
  }
  return null;
}

/**
 * What one page shows. The manuscript editor lets its content run free and the page scrolls in an
 * ancestor; a note sits in a box of fixed height and CodeMirror's own scroller scrolls it. A page
 * is the height of whichever of the two scrolls, the window when none does.
 */
function scrollsItself(view: EditorView): boolean {
  const own = view.scrollDOM;
  return (
    /(auto|scroll)/.test(getComputedStyle(own).overflowY) && own.scrollHeight > own.clientHeight
  );
}

function pageHeight(view: EditorView): number {
  if (scrollsItself(view)) return view.scrollDOM.clientHeight;
  return scrollParent(view.dom)?.clientHeight ?? window.innerHeight;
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
    // A page is what the scrolling element shows, less two lines of context.
    const shown = pageHeight(view) - 2 * line;
    let distance = Math.max(line, shown);
    // On the first or last line there is no further line, and CodeMirror takes the caret to the
    // start or end of the text.
    let moved = view.moveVertically(main, forward, distance);
    // In a note's own box, past the lines that are drawn CodeMirror guesses how tall the text is,
    // and the jump can be well over the distance asked for (the box showed 144px and the caret
    // went 252px). Where the target is not drawn or lies too far, ask for half the distance and
    // try again: the next page then starts from a viewport that has caught up. (The manuscript
    // draws far more than a page ahead.)
    const from = scrollsItself(view) ? view.coordsAtPos(main.head) : null;
    for (let attempt = 0; from && attempt < 4 && distance > line; attempt++) {
      const to = view.coordsAtPos(moved.head);
      if (to && Math.abs(to.top - from.top) <= distance + line) break;
      distance = Math.max(line, distance / 2);
      moved = view.moveVertically(main, forward, distance);
    }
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
