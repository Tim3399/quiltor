import type { StateEffect } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { withPendingSelection } from "../../shared/pendingSelection";

/** So many frames in a row in which the place is in sight, and it is taken to stay there. */
const CALM_FRAMES = 6;
/** A place that cannot come into sight, behind the keyboard of a phone say, is given up. */
const MOST_FRAMES = 30;
const AUTHOR_MOVES = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

const running = new WeakMap<EditorView, () => void>();

/**
 * Looks after a place the view was just told to scroll to (T-455). CodeMirror scrolls there by
 * the heights it estimates, and when it has measured the lines it makes up for the difference
 * from where the page stood before: after a change to many lines above, the page then moves on
 * and the place is out of sight. So look again once it has measured, and scroll once more.
 *
 * It ends as soon as the author moves, or when the next place is looked after.
 */
export function keepInSight(
  view: EditorView,
  inSight: () => boolean,
  scroll: () => StateEffect<unknown>,
) {
  running.get(view)?.();
  const { document } = view.dom.ownerDocument.defaultView ?? window;
  let frame = 0;
  let frames = 0;
  let calm = 0;
  const end = () => {
    cancelAnimationFrame(frame);
    for (const move of AUTHOR_MOVES) document.removeEventListener(move, end, true);
    running.delete(view);
  };
  const look = () => {
    frames += 1;
    if (!view.dom.isConnected || frames > MOST_FRAMES) return end();
    if (inSight()) calm += 1;
    else {
      calm = 0;
      view.dispatch(withPendingSelection(view, { effects: scroll() }));
    }
    if (calm === CALM_FRAMES) return end();
    frame = requestAnimationFrame(look);
  };
  for (const move of AUTHOR_MOVES)
    document.addEventListener(move, end, { capture: true, passive: true });
  running.set(view, end);
  frame = requestAnimationFrame(look);
}
