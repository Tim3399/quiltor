import type { Page } from "@playwright/test";

/**
 * Every visible label of the page that cannot be read in full (T-373), one line each.
 *
 * A label is an element with text of its own (a direct text node), outside text a person
 * types into. Three faults count:
 *
 * - `truncated` -- the element's content is wider or taller than its box and its overflow
 *   hides the rest (scrollWidth/Height against clientWidth/Height), ellipsis included.
 * - `cut` -- the text's own box reaches past an ancestor that clips it (`overflow` hidden or
 *   clip). A scroll container and the canvas pane are viewports, not clips: a label that
 *   half leaves them has been scrolled or panned there, so it is skipped rather than counted.
 * - A `truncated` or `cut` label whose whole text is its own tooltip (`title`), or that of the
 *   element around it (a card's name beside its symbol), is a shortening by intent, as T-373 allows it: the text stays a pointer away, and in the page for a screen
 *   reader. It is not counted.
 * - `overlap` -- two labels' text boxes intersect and, at the middle of the intersection,
 *   the page shows one of them: the other lies underneath. When neither is on top, something
 *   else (a dialog, a menu) covers both, and that is not a fault of the labels. A canvas panel
 *   (controls, attribution) lies over the canvas like that: what is under it can be panned out.
 */
export async function labelFindings(page: Page, { tolerance = 1 } = {}): Promise<string[]> {
  return page.evaluate((tol) => {
    const found: string[] = [];
    const typed = "input, textarea, select, [contenteditable='true'], [contenteditable='']";
    const name = (element: Element) => {
      const classes = (element.getAttribute("class") ?? "")
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 2)
        .join(".");
      return `${element.tagName.toLowerCase()}${classes ? `.${classes}` : ""}`;
    };
    const shown = (element: Element) => {
      if (element.closest("[aria-hidden='true'], [hidden], .sr-only, .visually-hidden")) {
        return false;
      }
      for (let node: Element | null = element; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.display === "none" || style.visibility === "hidden") return false;
        if (Number(style.opacity) === 0) return false;
        // The visually hidden pattern: text for a screen reader, clipped to nothing on purpose.
        if (style.clip !== "auto" && style.position === "absolute") return false;
        if (/inset\(50%/.test(style.clipPath)) return false;
        const rect = node.getBoundingClientRect();
        if (style.position === "absolute" && rect.width <= 1 && rect.height <= 1) return false;
      }
      return true;
    };
    const textBox = (element: Element): DOMRect | null => {
      const range = document.createRange();
      let union: DOMRect | null = null;
      for (const child of element.childNodes) {
        if (child.nodeType !== Node.TEXT_NODE || !child.textContent?.trim()) continue;
        range.selectNodeContents(child);
        const rect = range.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        union = union
          ? new DOMRect(
              Math.min(union.left, rect.left),
              Math.min(union.top, rect.top),
              Math.max(union.right, rect.right) - Math.min(union.left, rect.left),
              Math.max(union.bottom, rect.bottom) - Math.min(union.top, rect.top),
            )
          : rect;
      }
      return union;
    };
    const ownText = (element: Element) =>
      [...element.childNodes]
        .filter((child) => child.nodeType === Node.TEXT_NODE)
        .map((child) => child.textContent ?? "")
        .join("")
        .replace(/\s+/g, " ")
        .trim();

    const labels: { element: Element; text: string; box: DOMRect }[] = [];
    for (const element of document.querySelectorAll("body *")) {
      if (element.closest(typed) || element.closest("script, style, title")) continue;
      const text = ownText(element);
      if (!text) continue;
      const box = textBox(element);
      if (!box || !shown(element)) continue;
      // Under a dialog or drawer that lies over the page -- a full-screen sheet on a phone,
      // the assistant beside the work -- it is not in view. Only those count: a label under
      // anything else is a fault this reports.
      const hit = document.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2);
      const cover = hit?.closest(
        "[role='dialog'], [role='alertdialog'], [role='complementary'], aside",
      );
      if (cover && !cover.contains(element)) continue;
      // Off the window entirely: nobody sees it, so nobody misreads it.
      if (box.right <= 0 || box.bottom <= 0 || box.left >= innerWidth || box.top >= innerHeight) {
        continue;
      }
      labels.push({ element, text, box });
    }

    // A menu, dialog, listbox or tooltip lies over the page on purpose; a label under it is
    // covered, not overlapped.
    const layer = (element: Element) =>
      element.closest(
        "[role='menu'], [role='dialog'], [role='alertdialog'], [role='listbox'], [role='tooltip'], [data-radix-popper-content-wrapper], .react-flow__panel",
      );
    // The canvas pane or scroll container a label moves with. Canvas content panned under a
    // panel is out of view there, not overlapped; only labels in one viewport can collide.
    const viewportOf = (element: Element): Element | null => {
      for (
        let node = element.parentElement;
        node && node !== document.body;
        node = node.parentElement
      ) {
        if (node.classList.contains("react-flow")) return node;
        const style = getComputedStyle(node);
        if (/auto|scroll/.test(`${style.overflowX} ${style.overflowY}`)) return node;
      }
      return null;
    };
    const intended = (element: Element, text: string) =>
      (element.closest("[title]")?.getAttribute("title") ?? "").replace(/\s+/g, " ").trim() ===
      text;
    const quote = (text: string) => `"${text.length > 40 ? `${text.slice(0, 39)}…` : text}"`;
    for (const { element, text } of labels) {
      if (!(element instanceof HTMLElement) || intended(element, text)) continue;
      const style = getComputedStyle(element);
      const hidesX = style.overflowX !== "visible";
      const hidesY = style.overflowY !== "visible";
      if (
        (hidesX && element.scrollWidth > element.clientWidth + tol) ||
        (hidesY && element.scrollHeight > element.clientHeight + tol)
      ) {
        found.push(`truncated: ${quote(text)} in ${name(element)}`);
      }
    }

    for (const { element, text, box } of labels) {
      if (intended(element, text)) continue;
      let viewport = false;
      for (
        let node = element.parentElement;
        node && node !== document.body;
        node = node.parentElement
      ) {
        const style = getComputedStyle(node);
        const flags = `${style.overflowX} ${style.overflowY}`;
        if (/auto|scroll/.test(flags) || node.classList.contains("react-flow")) {
          const rect = node.getBoundingClientRect();
          const partly =
            box.left < rect.left - tol ||
            box.right > rect.right + tol ||
            box.top < rect.top - tol ||
            box.bottom > rect.bottom + tol;
          if (partly) viewport = true;
          break;
        }
        if (/hidden|clip/.test(flags)) {
          const rect = node.getBoundingClientRect();
          if (
            box.left < rect.left - tol ||
            box.right > rect.right + tol ||
            box.top < rect.top - tol ||
            box.bottom > rect.bottom + tol
          ) {
            found.push(`cut: ${quote(text)} in ${name(element)} by ${name(node)}`);
            break;
          }
        }
      }
      // Canvas content past the window's edge has been panned or zoomed there, like content a
      // scroll container holds out of view (F-373-9).
      if (viewport || element.closest(".react-flow")) continue;
      if (box.left < -tol || box.right > innerWidth + tol) {
        found.push(`cut: ${quote(text)} in ${name(element)} by the window`);
      }
    }

    for (let a = 0; a < labels.length; a += 1) {
      for (let b = a + 1; b < labels.length; b += 1) {
        const one = labels[a];
        const two = labels[b];
        if (one.element.contains(two.element) || two.element.contains(one.element)) continue;
        if (layer(one.element) !== layer(two.element)) continue;
        if (viewportOf(one.element) !== viewportOf(two.element)) continue;
        const left = Math.max(one.box.left, two.box.left);
        const right = Math.min(one.box.right, two.box.right);
        const top = Math.max(one.box.top, two.box.top);
        const bottom = Math.min(one.box.bottom, two.box.bottom);
        if (right - left <= 2 || bottom - top <= 2) continue;
        const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
        if (!hit) continue;
        const onTop =
          one.element.contains(hit) || hit.contains(one.element)
            ? one
            : two.element.contains(hit) || hit.contains(two.element)
              ? two
              : null;
        if (!onTop) continue;
        found.push(
          `overlap: ${quote(one.text)} in ${name(one.element)} and ${quote(two.text)} in ${name(two.element)}`,
        );
      }
    }
    return [...new Set(found)].sort();
  }, tolerance);
}
