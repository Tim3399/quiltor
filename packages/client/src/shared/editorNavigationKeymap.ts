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

/** The column the caret stands in, as CodeMirror measures a goal column; undefined when not drawn. */
function startColumn(view: EditorView, range: SelectionRange): number | undefined {
  const coords = view.coordsAtPos(range.head, range.assoc || 1);
  return coords ? coords.left - view.contentDOM.getBoundingClientRect().left : undefined;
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
    // In a note's own box CodeMirror draws only the lines near the box. Past them it guesses how
    // tall the text is and where its rows break, and the jump can be well over the distance asked
    // for (the box showed 144px and the caret went 252px). The manuscript draws far more than a
    // page ahead, so none of this applies to it.
    const own = scrollsItself(view) && view.coordsAtPos(main.head) ? view.scrollDOM : null;
    // How far the caret went, in pixels: known only while both lines are drawn.
    const reach = (range: SelectionRange) => {
      const origin = view.coordsAtPos(main.head);
      const target = view.coordsAtPos(range.head);
      return origin && target ? Math.abs(target.top - origin.top) : null;
    };
    if (own && reach(moved) === null) {
      // The target is past the drawn lines. Scroll that far first so they are drawn and measured,
      // then ask again: the step stays a page.
      own.scrollTop += forward ? distance : -distance;
      // `measure` is CodeMirror's synchronous layout pass; it is not in the typings (marked
      // internal), and where it is missing the halving below still bounds the step.
      (view as EditorView & { measure?: () => void }).measure?.();
      moved = view.moveVertically(main, forward, distance);
    }
    // Only a step that really lies beyond the box is asked for again, at half the distance.
    for (let attempt = 0; own && attempt < 4 && distance > line; attempt++) {
      const travelled = reach(moved);
      if (travelled !== null && travelled <= own.clientHeight) break;
      distance = Math.max(line, distance / 2);
      moved = view.moveVertically(main, forward, distance);
    }
    // A step past the first or last row lands on the start or end of the text, and there
    // CodeMirror drops the goal column (`moveVertically` returns a bare cursor). Keep it, or the
    // next page down lands in another column (D-CI-47914924309-b: the last Page Up on macOS).
    if (moved.goalColumn === undefined) {
      const goal = main.goalColumn ?? startColumn(view, main);
      if (goal !== undefined) {
        moved = EditorSelection.cursor(moved.head, moved.assoc, moved.bidiLevel ?? undefined, goal);
      }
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
