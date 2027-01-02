import type { RefObject } from "react";

/**
 * Where the focus goes when a detail panel closes: the card of the element that was selected. A
 * ref that looks the card up when it is read, because it is read after the host has rendered.
 */
export function cardFocusRef(idOf: () => string | null): RefObject<HTMLElement | null> {
  return {
    get current() {
      const id = idOf();
      return id
        ? document.querySelector<HTMLElement>(`.react-flow__node[data-id="${CSS.escape(id)}"]`)
        : null;
    },
    set current(_value) {},
  };
}
