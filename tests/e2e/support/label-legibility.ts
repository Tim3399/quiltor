import type { Page } from "@playwright/test";

/**
 * The only places where a label may be shortened or faded on purpose (T-373). Each names itself
 * as shortened: the whole text is its own tooltip, or that of the element around it, and it
 * ends in an ellipsis or a fade. A select still shows four letters of it (D-859). A tab is never one of them, and of the selects only the two below
 * on a phone.
 */
const SHORTENED_ON_PURPOSE: readonly {
  selector: string;
  reason: string;
  maxWidth?: number;
  letters?: number;
}[] = [
  {
    selector: ".story-node .node-name",
    reason: "a card of a figure or place has no room for a long name (T-124)",
  },
  {
    selector: ".storyboard-node__note[data-overflowing] .cm-line",
    reason: "a storyboard card grows up to its cap; past it the note fades out (D-263, D-849)",
  },
  {
    selector: ".storyboard-board-select .ui-select-option__label",
    reason: "a phone's toolbar is one row (T-104); the list names every board in full (D-854)",
    maxWidth: 719,
    letters: 4,
  },
  {
    selector: ".timeline-time-system-select .ui-select-option__label",
    reason: "a phone's toolbar is one row (T-104); the list names every calendar in full (D-854)",
    maxWidth: 719,
    letters: 4,
  },
];

/**
 * Every visible label of the page that cannot be read in full (T-373), one line each.
 *
 * A label is an element with text of its own (a direct text node), outside a field a person
 * is typing into. Five faults count:
 *
 * - `truncated` -- the element's content is wider or taller than its box and its overflow
 *   hides the rest, ellipsis included.
 * - `cut` -- the text's own box reaches past an ancestor that clips it, or past the window. An
 *   axis that really scrolls, and the canvas pane, are viewports, not clips.
 * - `covered` -- near the start, at the middle or near the end of the first or last line the
 *   page shows something else: not the label, not what holds it, and not a menu, dialog or
 *   tooltip that lies over the page on purpose.
 * - `overlap` -- two labels' text boxes intersect and one of them lies underneath.
 * - `empty` -- the view holds no label at all, so nothing was checked.
 *
 * `panelsCover`: at a fitted or unzoomed canvas its panels (controls, minimap, attribution) may
 * lie over nothing, and a label or its card past the canvas edge is `cut`; zoomed, content runs
 * under the panels and past the edge and can be panned out again.
 * `cardsPile`: zoomed all the way out, the cards of a canvas lie on one another.
 */
export async function labelFindings(
  page: Page,
  { tolerance = 1, panelsCover = true, cardsPile = false } = {},
): Promise<string[]> {
  const options = {
    tol: tolerance,
    panels: panelsCover,
    pile: cardsPile,
    onPurpose: SHORTENED_ON_PURPOSE.filter(
      ({ maxWidth }) => !maxWidth || (page.viewportSize()?.width ?? Infinity) <= maxWidth,
    ).map(({ selector, letters = 0 }) => ({ selector, letters })),
  };
  return page.evaluate(({ tol, panels, pile, onPurpose }) => {
    const found: string[] = [];
    const fields = "input, textarea, select";
    // A note that is only read is text on the page; the one being typed into is not.
    const typing = (element: Element) =>
      element.closest(fields) !== null ||
      (element
        .closest("[contenteditable='true'], [contenteditable='']")
        ?.contains(document.activeElement) ??
        false);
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

    // Under a dialog, or a drawer that floats over the page -- a full-screen sheet on a phone,
    // the assistant beside the work -- it is not in view. A column of the layout is no drawer,
    // and the backdrop of a dialog is part of it.
    const coverAt = (x: number, y: number) => {
      const hit = document.elementFromPoint(x, y);
      const dialog = hit?.closest(
        "[role='dialog'], [role='alertdialog'], .ui-sheet-backdrop, .ui-dialog-backdrop",
      );
      let drawer = hit?.closest("[role='complementary'], aside") ?? null;
      if (drawer && !/fixed|absolute/.test(getComputedStyle(drawer).position)) drawer = null;
      return dialog ?? drawer;
    };

    const labels: { element: Element; text: string; box: DOMRect }[] = [];
    for (const element of document.querySelectorAll("body *")) {
      if (typing(element) || element.closest("script, style, title, [inert]")) continue;
      const text = ownText(element);
      if (!text) continue;
      const box = textBox(element);
      if (!box || !shown(element)) continue;
      const cover = coverAt((box.left + box.right) / 2, (box.top + box.bottom) / 2);
      if (cover && !cover.contains(element)) continue;
      // Above or below the window: the page or a box scrolls there.
      if (box.bottom <= 0 || box.top >= innerHeight) continue;
      labels.push({ element, text, box });
    }

    // A menu, dialog, listbox or tooltip lies over the page on purpose; a label under it is
    // covered, not overlapped.
    const layers = [
      "[role='menu']",
      "[role='dialog']",
      "[role='alertdialog']",
      "[role='listbox']",
      "[role='tooltip']",
      ".ui-sheet-backdrop",
      ".ui-dialog-backdrop",
      "[data-radix-popper-content-wrapper]",
      // A card's connection points are translucent and belong to the card under them.
      ".react-flow__handle",
      ...(panels ? [] : [".react-flow__panel"]),
    ].join(", ");
    const layer = (element: Element) => element.closest(layers);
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
    /** Whether the box still shows that many letters and the ellipsis. */
    const readable = (element: Element, letters: number) => {
      const child = [...element.childNodes].find((node) => node.textContent?.trim());
      if (!letters || !child) return true;
      const range = document.createRange();
      range.setStart(child, 0);
      range.setEnd(child, Math.min(letters, child.textContent?.length ?? 0));
      const ellipsis = parseFloat(getComputedStyle(element).fontSize);
      return element.clientWidth + tol >= range.getBoundingClientRect().width + ellipsis;
    };
    const intended = (element: Element, text: string) =>
      onPurpose.some(
        ({ selector, letters }) => element.matches(selector) && readable(element, letters),
      ) &&
      (element.closest("[title]")?.getAttribute("title") ?? "").replace(/\s+/g, " ").includes(text);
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

    // Out of view because a box scrolls there, on the axis where it really does.
    const scrolledAway = new Set<Element>();
    for (const { element, text, box } of labels) {
      let canvas = false;
      let away = false;
      let reported = false;
      let freeX = false;
      let freeY = false;
      for (
        let node = element.parentElement;
        node && node !== document.body && !canvas && !away && !reported;
        node = node.parentElement
      ) {
        const style = getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        const offX = box.left < rect.left - tol || box.right > rect.right + tol;
        const offY = box.top < rect.top - tol || box.bottom > rect.bottom + tol;
        if (node.classList.contains("react-flow")) {
          canvas = true;
          if (offX || offY) away = true;
          // In a fitted view nothing has been panned there: a label or its card is cut.
          // A card is judged by its own box: the text of an ellipsis runs past it unseen.
          const card = element.closest(".react-flow__node")?.getBoundingClientRect() ?? box;
          if (
            panels &&
            (card.left < rect.left - tol ||
              card.right > rect.right + tol ||
              card.top < rect.top - tol ||
              card.bottom > rect.bottom + tol)
          ) {
            found.push(`cut: ${quote(text)} in ${name(element)} by the canvas edge`);
          }
          continue;
        }
        const scrollsX =
          /auto|scroll/.test(style.overflowX) && node.scrollWidth > node.clientWidth + tol;
        const scrollsY =
          /auto|scroll/.test(style.overflowY) && node.scrollHeight > node.clientHeight + tol;
        if ((offX && scrollsX) || (offY && scrollsY)) {
          away = true;
          continue;
        }
        // Past a box that scrolls this axis, what lies further out no longer clips it.
        const clipsX = !freeX && style.overflowX !== "visible" && !scrollsX && offX;
        const clipsY = !freeY && style.overflowY !== "visible" && !scrollsY && offY;
        freeX ||= scrollsX;
        freeY ||= scrollsY;
        if ((clipsX || clipsY) && !intended(element, text)) {
          found.push(`cut: ${quote(text)} in ${name(element)} by ${name(node)}`);
          reported = true;
        }
      }
      if (away) scrolledAway.add(element);
      // Canvas content past the window's edge has been panned or zoomed there.
      if (away || freeX || element.closest(".react-flow__viewport")) continue;
      if (box.left < -tol || box.right > innerWidth + tol) {
        found.push(`cut: ${quote(text)} in ${name(element)} by the window`);
      }
    }

    // Where the text is meant to be seen: inside the window and every box that clips it.
    const inView = (element: Element, line: DOMRect) => {
      let { left, right, top, bottom } = line;
      for (
        let node: Element | null = element;
        node && node !== document.body;
        node = node.parentElement
      ) {
        const style = getComputedStyle(node);
        if (style.overflowX === "visible" && style.overflowY === "visible") continue;
        const rect = node.getBoundingClientRect();
        if (style.overflowX !== "visible") {
          left = Math.max(left, rect.left);
          right = Math.min(right, rect.right);
        }
        if (style.overflowY !== "visible") {
          top = Math.max(top, rect.top);
          bottom = Math.min(bottom, rect.bottom);
        }
      }
      return { left: Math.max(left, 0), right: Math.min(right, innerWidth), top, bottom };
    };
    const probes = (element: Element) => {
      const range = document.createRange();
      const lines = [...element.childNodes]
        .filter((child) => child.nodeType === Node.TEXT_NODE && child.textContent?.trim())
        .flatMap((child) => {
          range.selectNodeContents(child);
          return [...range.getClientRects()].filter((line) => line.width > 0 && line.height > 0);
        });
      return [...new Set([lines[0], lines.at(-1)])].flatMap((line) => {
        if (!line) return [];
        const { left, right, top, bottom } = inView(element, line);
        if (right - left < 4 || bottom - top < 2) return [];
        const y = (top + bottom) / 2;
        return [left + 2, (left + right) / 2, right - 2].map((x) => ({ x, y }));
      });
    };

    const faded = (element: Element) => {
      for (let node: Element | null = element; node; node = node.parentElement) {
        if (Number(getComputedStyle(node).opacity) === 0) return true;
      }
      return false;
    };
    const overlapping: Set<Element>[] = [];
    for (let a = 0; a < labels.length; a += 1) {
      for (let b = a + 1; b < labels.length; b += 1) {
        const one = labels[a];
        const two = labels[b];
        if (one.element.contains(two.element) || two.element.contains(one.element)) continue;
        if (layer(one.element) !== layer(two.element)) continue;
        // A scroller inside a card of the canvas shares the canvas with the card's title.
        const first = viewportOf(one.element);
        const second = viewportOf(two.element);
        if (
          first !== second &&
          !(first && second && (first.contains(second) || second.contains(first)))
        )
          continue;
        if (scrolledAway.has(one.element) || scrolledAway.has(two.element)) continue;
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
        overlapping.push(new Set([one.element, two.element]));
        found.push(
          `overlap: ${quote(one.text)} in ${name(one.element)} and ${quote(two.text)} in ${name(two.element)}`,
        );
      }
    }
    // What lets the pointer through still covers what lies under it: while probing, all take it.
    const pointer = document.head.appendChild(document.createElement("style"));
    pointer.textContent = "*, *::before, *::after { pointer-events: auto !important; }";
    // Whether something is painted between the hit element and the label's surroundings.
    const paints = (hit: Element, label: Element, x: number, y: number) => {
      for (
        let node: Element | null = hit;
        node && !node.contains(label);
        node = node.parentElement
      ) {
        if (node instanceof SVGElement) {
          if (node instanceof SVGSVGElement) continue;
          const { fill, stroke, strokeOpacity } = getComputedStyle(node);
          if (fill !== "none" || (stroke !== "none" && Number(strokeOpacity) > 0)) return true;
          continue;
        }
        const { backgroundColor, backgroundImage } = getComputedStyle(node);
        if (backgroundImage !== "none" || !/^transparent$|^rgba\(.*, 0\)$/.test(backgroundColor))
          return true;
        if (/^(img|canvas|video)$/i.test(node.nodeName)) return true;
        const text = textBox(node);
        if (text && x >= text.left && x <= text.right && y >= text.top && y <= text.bottom) {
          return true;
        }
      }
      return false;
    };
    for (const { element, text } of labels) {
      if (scrolledAway.has(element)) continue;
      for (const { x, y } of probes(element)) {
        const hit = document.elementFromPoint(x, y);
        if (!hit || element.contains(hit) || hit.contains(element)) continue;
        if (layer(hit) && layer(hit) !== layer(element)) continue;
        // What is faded out, as a format bar at rest, or paints nothing hides nothing.
        if (faded(hit) || !paints(hit, element, x, y)) continue;
        if (coverAt(x, y) && !coverAt(x, y)?.contains(element)) continue;
        const card = element.closest(".react-flow__node");
        const other = hit.closest(".react-flow__node");
        if (pile && card && other && card !== other) continue;
        // Circles of the overview tier lie on one another by design, their names with them.
        const marker = ".story-node.zoom-overview, .place-node-pin.zoom-overview";
        if (element.closest(marker) && hit.closest(marker)) continue;
        // Another label on top of it that was told as an overlap is not told twice.
        if (
          labels.some(
            (one) =>
              one.element !== element &&
              one.element.contains(hit) &&
              overlapping.some((pair) => pair.has(element) && pair.has(one.element)),
          )
        )
          continue;
        found.push(`covered: ${quote(text)} in ${name(element)} by ${name(hit)}`);
        break;
      }
    }
    pointer.remove();
    if (labels.length === 0) found.push("empty: no label in view");
    return [...new Set(found)].sort();
  }, options);
}
