import { type ChangeEvent, type KeyboardEvent, useEffect, useRef, useState } from "react";
import type { FigureNode } from "./model";

/**
 * The name field of an inspector: what is typed becomes the element's name on Enter or when the
 * field loses the focus; Escape puts the old name back. Another element, or a name changed from
 * elsewhere, refills the field.
 */
export function useNameDraft(
  element: Pick<FigureNode, "id" | "name"> | null,
  onPatch: (patch: Pick<FigureNode, "name">) => void,
) {
  const id = element?.id ?? null;
  const name = element?.name ?? "";
  const [draft, setDraft] = useState(name);
  const ownerId = useRef(id);
  const skipCommit = useRef(false);

  useEffect(() => {
    const ownerChanged = ownerId.current !== id;
    ownerId.current = id;
    skipCommit.current = false;
    setDraft((current) => (ownerChanged || current !== name ? name : current));
  }, [id, name]);

  return {
    value: draft,
    onChange: (event: ChangeEvent<HTMLInputElement>) => setDraft(event.target.value),
    onBlur: () => {
      if (skipCommit.current) {
        skipCommit.current = false;
        return;
      }
      if (draft !== name) onPatch({ name: draft });
    },
    onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key === "Enter" && !event.nativeEvent.isComposing) {
        event.preventDefault();
        event.currentTarget.blur();
      }
      if (event.key === "Escape") {
        // The field gives the key up to itself: the name comes back, the panel stays, and the
        // focus goes into it so that the next Escape closes it (D-881).
        event.preventDefault();
        skipCommit.current = true;
        setDraft(name);
        const panel = event.currentTarget.closest<HTMLElement>(".detail-panel");
        event.currentTarget.blur();
        panel?.focus();
      }
    },
  };
}
