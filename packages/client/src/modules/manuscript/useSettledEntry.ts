import { type KeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useLatest } from "../../shared/hooks/useLatest";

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
      pressed.current = false;
      if (!waiting.current) return;
      waiting.current = false;
      flushSync(() => settleRef.current());
    };
    const down = (event: MouseEvent) => {
      take();
      pressed.current = event.button === 0;
    };
    // No click follows when the pointer was moved away meanwhile.
    const up = () => {
      timer = window.setTimeout(take);
    };
    window.addEventListener("mousedown", down, true);
    window.addEventListener("mouseup", up, true);
    window.addEventListener("click", take, true);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("mousedown", down, true);
      window.removeEventListener("mouseup", up, true);
      window.removeEventListener("click", take, true);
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
      if (event.key === "Enter") settle();
    },
  };
}
