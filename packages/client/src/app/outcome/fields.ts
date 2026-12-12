import { flushSync } from "react-dom";

/** The field an input method is composing in: what it holds is not given on yet. */
let composing: EventTarget | null = null;
if (typeof document !== "undefined") {
  document.addEventListener(
    "compositionstart",
    (event) => {
      composing = event.target;
    },
    true,
  );
  document.addEventListener(
    "compositionend",
    () => {
      composing = null;
    },
    true,
  );
}

/**
 * Leaves the field the author is in, so that one with a draft of its own (a name, a title) gives
 * it on, rendered before this returns. Answers the field that keeps its text to itself all the
 * same: an alias that is not valid, or a composition that did not end (F-447-6).
 */
export function leaveField(): HTMLElement | null {
  const field = document.activeElement;
  if (field instanceof HTMLElement && field.matches("input, textarea, select"))
    flushSync(() => field.blur());
  if (composing instanceof HTMLElement && composing.isConnected) return composing;
  return document.querySelector<HTMLElement>(
    ".app-workspace :is(input, textarea, select)[aria-invalid='true']",
  );
}
