import type { KeyboardEvent } from "react";

/** The keys that move the focus through the entries of a menu or a list: the arrows, Home and End,
 * and a letter for the next entry that begins with it. */
export function moveFocus(event: KeyboardEvent, items: readonly HTMLElement[]): void {
  const index = items.indexOf(document.activeElement as HTMLElement);
  if ((event.key === "ArrowDown" || event.key === "ArrowUp") && items.length) {
    event.preventDefault();
    const offset = event.key === "ArrowDown" ? 1 : -1;
    items[(index + offset + items.length) % items.length]?.focus();
  } else if (event.key === "Home" || event.key === "End") {
    event.preventDefault();
    items[event.key === "Home" ? 0 : items.length - 1]?.focus();
  } else if (event.key.length === 1 && !event.altKey && !event.ctrlKey && !event.metaKey) {
    const search = event.key.toLocaleLowerCase();
    const start = Math.max(index + 1, 0);
    const ordered = [...items.slice(start), ...items.slice(0, start)];
    ordered
      .find((item) => item.textContent?.trim().toLocaleLowerCase().startsWith(search))
      ?.focus();
  }
}
