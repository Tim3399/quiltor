import { type KeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useLatest } from "../../shared/hooks/useLatest";

const LONGEST_PRESS_MS = 1000;

/**
 * A field whose entry is taken over when the author is done with it: on leaving the field, with
 * Enter, and when the field goes away with the dialog or chapter it stands in. Until then, and
 * for an entry `read` refuses, what is saved stays (T-204).
 */
export function useSettledEntry({
  saved,
  read,
  onSettle,
}: {
  /** What is saved, as the field shows it; empty for nothing. */
  saved: string;
  /** The entry in the form of `saved`, or null for one that cannot be taken. */
  read: (draft: string) => string | null;
  onSettle: (entry: string) => void;
}) {
  const [field, setField] = useState({ draft: saved, saved, refused: false });
  // Undo, or another place that sets the same value: the field follows.
  if (field.saved !== saved) setField({ draft: saved, saved, refused: false });

  const settle = () => {
    const entry = read(field.draft);
    setField({ draft: entry ?? field.draft, saved, refused: entry === null });
    if (entry !== null && entry !== saved) onSettle(entry);
  };
  const settleRef = useLatest(settle);
  // Before the field leaves the page: `read` may still ask it what stands in it.
  useLayoutEffect(() => () => settleRef.current(), []);

  // A press on a button takes the focus out of the field before it is a click. What the entry
  // changes would then move the button away under the pointer, and the click would be lost. So
  // the entry waits for the click, and is taken over before anything else hears of it.
  const pressed = useRef(false);
  const waiting = useRef(false);
  useEffect(() => {
    let timer = 0;
    const take = () => {
      window.clearTimeout(timer);
      pressed.current = false;
      if (!waiting.current) return;
      waiting.current = false;
      flushSync(() => settleRef.current());
    };
    const down = (event: MouseEvent) => {
      take();
      pressed.current = event.button === 0;
      // Whatever else may end a press unseen: the entry is not left behind.
      timer = window.setTimeout(take, LONGEST_PRESS_MS);
    };
    // The click follows at once, or not at all: the pointer was moved away meanwhile, or the
    // press became a drag or a menu. Not in the event itself: Chromium drops a drag when the
    // page changes in its start.
    const soon = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(take);
    };
    const now = ["click", "pagehide"];
    const ends = ["mouseup", "dragstart", "dragend", "pointercancel", "contextmenu"];
    // The window loses the focus; the blur of an element is none of this.
    const away = (event: Event) => event.target === event.currentTarget && soon();
    window.addEventListener("mousedown", down, true);
    window.addEventListener("blur", away, true);
    for (const name of now) window.addEventListener(name, take, true);
    for (const name of ends) window.addEventListener(name, soon, true);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("mousedown", down, true);
      window.removeEventListener("blur", away, true);
      for (const name of now) window.removeEventListener(name, take, true);
      for (const name of ends) window.removeEventListener(name, soon, true);
    };
  }, []);

  return {
    draft: field.draft,
    refused: field.refused,
    onDraft: (draft: string) => setField({ draft, saved, refused: false }),
    onBlur: () => {
      if (pressed.current) waiting.current = true;
      else settle();
    },
    onKeyDown: (event: KeyboardEvent) => {
      // Who types presses nothing: Tab hands the entry on at once.
      pressed.current = false;
      if (event.key === "Enter") settle();
    },
  };
}
