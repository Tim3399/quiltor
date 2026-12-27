import { type KeyboardEvent, useLayoutEffect, useState } from "react";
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

  return {
    draft: field.draft,
    refused: field.refused,
    onDraft: (draft: string) => setField({ draft, saved, refused: false }),
    onBlur: settle,
    onKeyDown: (event: KeyboardEvent) => {
      if (event.key === "Enter") settle();
    },
  };
}
