/** The card of an element on the board: where the focus goes when its detail panel closes. */
export function cardOf(id: string | null | undefined): HTMLElement | null {
  return id
    ? document.querySelector<HTMLElement>(`.react-flow__node[data-id="${CSS.escape(id)}"]`)
    : null;
}
