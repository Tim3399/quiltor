import { flushSync } from "react-dom";

/**
 * The field an input method is composing in: what it holds is not given on yet. It counts only
 * while that field has the focus: a value set from outside ends a composition without an event.
 */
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
 * it on, rendered before this returns. The text editor gives on every input at once and is left
 * only to end a composition, which a phone keyboard keeps open for the last word. Answers the field that keeps its text to itself all the
 * same: an alias that is not valid, or a composition that did not end (F-447-6).
 */
export function leaveField(): HTMLElement | null {
  const field = document.activeElement;
  if (
    field instanceof HTMLElement &&
    (field.matches("input, textarea, select") || field === composing)
  )
    flushSync(() => field.blur());
  if (composing instanceof HTMLElement && composing === document.activeElement) return composing;
  return document.querySelector<HTMLElement>(
    ".app-workspace :is(input, textarea, select)[aria-invalid='true']",
  );
}
