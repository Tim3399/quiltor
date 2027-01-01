import type { Locator } from "@playwright/test";

export interface HitSize {
  label: string;
  width: number;
  height: number;
  /** What answers at the middle of the control instead of it, or null. */
  cover: string | null;
}

/**
 * The size a pointer really hits, per control: how far `elementFromPoint` keeps answering with
 * the control (its own pseudo-elements included) from its middle, sideways and up and down.
 * What a neighbour covers, or a clipping canvas cuts off, does not count. Disabled, inert and
 * hidden controls, and those taking no pointer, are left out. `reach` ends each walk, per
 * direction.
 *
 * `cover` is what answers at the middle of the control, once it is scrolled into view, so a
 * finger does not reach it however large it is (T-229). Only boxes a person can scroll bring
 * it into view here: a script also scrolls one that is `overflow: hidden`.
 */
export async function hitSizes(controls: Locator, reach: number): Promise<HitSize[]> {
  return controls.evaluateAll((elements, reach) => {
    const root = document.documentElement;
    /** Whether a finger scrolls the box in this direction. */
    const scrolls = (box: Element, axis: "overflowX" | "overflowY") => {
      if (box !== root) return ["auto", "scroll"].includes(getComputedStyle(box)[axis]);
      // The window takes its overflow from the page's root, or from the body where that says nothing.
      const own = getComputedStyle(root)[axis];
      const said = own === "visible" ? getComputedStyle(document.body)[axis] : own;
      return said !== "hidden" && said !== "clip";
    };
    /** Scrolls the middle of the target to the middle of the box, as far as the box goes. */
    const bringToMiddle = (box: Element, target: Element) => {
      const from = target.getBoundingClientRect();
      const to =
        box === root
          ? { left: 0, top: 0, width: innerWidth, height: innerHeight }
          : box.getBoundingClientRect();
      const left = from.left + from.width / 2 - to.left - to.width / 2;
      const top = from.top + from.height / 2 - to.top - to.height / 2;
      box.scrollBy({
        left: scrolls(box, "overflowX") ? left : 0,
        top: scrolls(box, "overflowY") ? top : 0,
        behavior: "instant",
      });
    };
    /** What answers at the middle of the target instead of it, or nothing. */
    const coverOf = (target: Element) => {
      // The canvas is panned, not scrolled: a card may lie on another or outside the canvas.
      const canvas = target.closest(".react-flow__viewport") && target.closest(".react-flow");
      const scrolled: [Element, number, number][] = [];
      if (!canvas) {
        for (let above = target.parentElement; above; above = above.parentElement) {
          scrolled.push([above, above.scrollLeft, above.scrollTop]);
          bringToMiddle(above, target);
        }
      }
      const box = target.getBoundingClientRect();
      const [x, y] = [box.left + box.width / 2, box.top + box.height / 2];
      const hit = document.elementFromPoint(x, y);
      for (const [above, left, top] of scrolled) {
        above.scrollTo({ left, top, behavior: "instant" });
      }
      if (canvas) {
        const pane = canvas.getBoundingClientRect();
        const outside = x < pane.left || x > pane.right || y < pane.top || y > pane.bottom;
        if (outside || (hit && canvas.contains(hit))) return null;
      }
      if (!hit) return "nothing, it lies outside the window";
      if (target.contains(hit) || hit.closest("label")?.control === target) return null;
      return `${hit.tagName.toLowerCase()}.${hit.getAttribute("class") ?? ""}`;
    };
    return [...new Set(elements)].flatMap((control) => {
      if (
        control.closest('[aria-hidden="true"], [inert]') ||
        control.getAttribute("aria-disabled") === "true" ||
        control.matches(":disabled")
      ) {
        return [];
      }
      // Not a target while it takes no pointer, like the chapter turn before its gesture.
      if (getComputedStyle(control).pointerEvents === "none") return [];
      const cover = coverOf(control);
      const hits = (x: number, y: number) => {
        const hit = document.elementFromPoint(x, y);
        return !!hit && control.contains(hit);
      };
      const middle = () => {
        const box = control.getBoundingClientRect();
        return [box.left + box.width / 2, box.top + box.height / 2] as const;
      };
      // A control out of sight, or cut by the edge of a list, is scrolled to, as a user would, and
      // everything is put back. A canvas is not scrolled: there only what is out of sight is.
      const scrolled: [Element, number, number][] = [];
      let [x, y] = middle();
      if (!hits(x, y) || !control.closest(".react-flow")) {
        for (let element = control.parentElement; element; element = element.parentElement) {
          scrolled.push([element, element.scrollLeft, element.scrollTop]);
        }
        control.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        [x, y] = middle();
      }
      const walk = (fromX: number, fromY: number, stepX: number, stepY: number) => {
        const at = (distance: number) => hits(fromX + stepX * distance, fromY + stepY * distance);
        let inside = 0;
        while (inside < reach && at(inside + 1)) inside += 1;
        if (inside === reach) return inside;
        let outside = inside + 1;
        for (let step = 0; step < 5; step += 1) {
          const half = (inside + outside) / 2;
          if (at(half)) inside = half;
          else outside = half;
        }
        return inside;
      };
      const extent = (fromX: number, fromY: number, stepX: number, stepY: number) =>
        hits(fromX, fromY)
          ? walk(fromX, fromY, stepX, stepY) + walk(fromX, fromY, -stepX, -stepY)
          : 0;
      const width = extent(x, y, 1, 0);
      const height = extent(x, y, 0, 1);
      for (const [element, left, top] of scrolled) {
        element.scrollLeft = left;
        element.scrollTop = top;
      }
      const label = control.getAttribute("aria-label") ?? control.textContent?.trim() ?? "";
      return [{ label: `${control.tagName.toLowerCase()}[${label}]`, width, height, cover }];
    });
  }, reach);
}
