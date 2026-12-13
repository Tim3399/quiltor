import { EditorSelection, type SelectionRange } from "@codemirror/state";
import { type Command, EditorView, type KeyBinding } from "@codemirror/view";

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
 * manuscript scrolls in an ancestor, a note in CodeMirror's own scroller (see `shownArea`).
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

interface Shown {
  /** The element that scrolls; null when the window does. */
  scroller: HTMLElement | null;
  /** The edges of what is shown on the screen, less what lies over the text (the search bar). */
  top: number;
  bottom: number;
}

function shownArea(view: EditorView): Shown {
  const scroller = scrollsItself(view) ? view.scrollDOM : scrollParent(view.dom);
  const top = scroller?.getBoundingClientRect().top ?? 0;
  const bottom = top + (scroller?.clientHeight ?? window.innerHeight);
  const margins = view.state.facet(EditorView.scrollMargins).map((source) => source(view));
  return {
    scroller,
    top: top + Math.max(0, ...margins.map((margin) => margin?.top ?? 0)),
    bottom: bottom - Math.max(0, ...margins.map((margin) => margin?.bottom ?? 0)),
  };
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

/**
 * CodeMirror's synchronous layout pass: draws and measures the lines at the current scroll
 * position. It is not in the typings (marked internal); false where it is missing.
 */
function layOut(view: EditorView): boolean {
  const internal = view as EditorView & { measure?: () => void };
  if (!internal.measure) return false;
  internal.measure();
  return true;
}

interface PageMove {
  range: SelectionRange;
  /**
   * The picture was moved to draw the target, or the caret was out of it: where it stands now says
   * nothing about the page, so the caret goes to the edge it comes in from.
   */
  away: boolean;
}

/** The air CodeMirror leaves between the caret and the edge it scrolls it to. */
const EDGE = 5;

/**
 * One page, through the manuscript, which scrolls in an ancestor, or a note, which scrolls itself.
 *
 * CodeMirror keeps only some lines drawn around the visible ones. For a place past them it guesses
 * the line by its share of the characters, and a run of short lines (dialogue) has next to none:
 * one Page Down went over several screens of it (T-517). So the target has to be drawn before it
 * is asked for: scroll until it is, and measure. The caret's own line is always drawn, however far
 * the picture is from it, so the target is taken from there each time. Null without a layout.
 */
function pageThrough(
  view: EditorView,
  main: SelectionRange,
  forward: boolean,
  page: number,
  shown: Shown,
): PageMove | null {
  const line = view.defaultLineHeight;
  const start = view.coordsAtPos(main.head, main.assoc || 1);
  if (!start) return null;
  const caret = () => view.coordsAtPos(main.head, main.assoc || 1) ?? start;
  let distance = page;
  const target = () => (forward ? caret().bottom + distance : caret().top - distance);
  const targetDrawn = () => {
    const block = view.lineBlockAtHeight(target() - view.documentTop);
    return block.from >= view.viewport.from && block.to <= view.viewport.to;
  };

  const { scroller } = shown;
  let scrolled = false;
  // Measuring corrects guessed heights and can move the target out of the drawn lines again.
  for (let attempt = 0; scroller && attempt < 5 && !targetDrawn(); attempt++) {
    const before = scroller.scrollTop;
    scroller.scrollTop += forward ? target() + line - shown.bottom : target() - line - shown.top;
    if (!layOut(view)) {
      scroller.scrollTop = before;
      break;
    }
    scrolled = true;
  }
  // Without a layout pass a shorter step stays within the drawn lines.
  while (distance > line && !targetDrawn()) distance = Math.max(line, distance / 2);

  // The last line shown before has to stay (forward; the first one backward), or text between the
  // two pictures is never seen (F-517-1). From a caret out of the picture it is the caret's line.
  const inPicture = start.bottom > shown.top && start.top < shown.bottom;
  const keep = forward
    ? (inPicture ? shown.bottom - line : start.top) - start.top
    : (inPicture ? shown.top + line : start.bottom) - start.top;
  const height = shown.bottom - shown.top;
  // How far the picture would go past that line, with the caret at the edge it comes in from.
  const excess = (range: SelectionRange) => {
    const row = view.coordsAtPos(range.head, range.assoc || 1);
    // Landed past the drawn lines: CodeMirror reaches over a row's edge, and the rows there are
    // only guessed, so the step is not known. One line less (F-517-4).
    if (!row) return line;
    const edge = forward ? row.bottom + EDGE - height : row.top - EDGE + height;
    return forward ? edge - (caret().top + keep) : caret().top + keep - edge;
  };
  let range = view.moveVertically(main, forward, distance);
  // A tall row takes more than the two lines of context a page leaves.
  while (distance > line && excess(range) > 0) {
    distance = Math.max(line, distance - Math.max(line, excess(range)));
    range = view.moveVertically(main, forward, distance);
  }
  return { range, away: scrolled || !inPicture };
}

function byPage(forward: boolean, extend: boolean): Command {
  return (view) => {
    const { main } = view.state.selection;
    const line = view.defaultLineHeight;
    const shown = shownArea(view);
    // A page is what is shown of the text, less two lines of context.
    const page = Math.max(line, shown.bottom - shown.top - 2 * line);
    // On the first or last line there is no further line, and CodeMirror takes the caret to the
    // start or end of the text.
    const move = pageThrough(view, main, forward, page, shown);
    let moved = move?.range ?? view.moveVertically(main, forward, page);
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
    const range = extend
      ? EditorSelection.range(
          main.anchor,
          moved.head,
          moved.goalColumn,
          moved.bidiLevel ?? undefined,
        )
      : moved;
    // To the caret alone: this effect brings the whole range into view, so with a selection it would
    // follow the other end as well. After scrolling of our own, or from a
    // caret out of the picture (which the page starts from, so it has to come back), the caret goes to the edge it comes in from; the nearest one could be the far one (F-517-1).
    const y = !move?.away ? "nearest" : forward ? "end" : "start";
    view.dispatch({
      selection: EditorSelection.create([range]),
      effects: EditorView.scrollIntoView(EditorSelection.cursor(moved.head, moved.assoc), {
        y,
        yMargin: EDGE,
      }),
      userEvent: "select",
    });
    // At once, so that the window never paints the picture in between.
    layOut(view);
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
