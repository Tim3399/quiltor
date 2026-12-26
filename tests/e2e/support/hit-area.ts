import type { Locator } from "@playwright/test";

export interface HitSize {
  label: string;
  width: number;
  height: number;
}

/**
 * The size a pointer really hits, per control: how far `elementFromPoint` keeps answering with
 * the control (its own pseudo-elements included) from its middle, sideways and up and down.
 * What a neighbour covers, or a clipping canvas cuts off, does not count. Each axis is walked
 * along three lines 2px apart and the shortest counts, so a hairline drawn by a pseudo-element
 * adds nothing. Disabled, inert and hidden controls, and those taking no pointer, are
 * left out. `reach` ends each walk, per
 * direction.
 */
export async function hitSizes(controls: Locator, reach: number): Promise<HitSize[]> {
  return controls.evaluateAll((elements, reach) => {
    return [...new Set(elements)].flatMap((control) => {
      if (
        control.closest('[aria-hidden="true"], [inert]') ||
        control.getAttribute("aria-disabled") === "true" ||
        control.matches(":disabled")
      ) {
        return [];
      }
      const wrappingLabel =
        control instanceof HTMLInputElement && ["checkbox", "radio"].includes(control.type)
          ? control.closest("label")
          : null;
      const target = wrappingLabel ?? control;
      // Not a target while it takes no pointer, like the chapter turn before its gesture.
      if (getComputedStyle(target).pointerEvents === "none") return [];
      const hits = (x: number, y: number) => {
        const hit = document.elementFromPoint(x, y);
        return !!hit && target.contains(hit);
      };
      const middle = () => {
        const box = target.getBoundingClientRect();
        return [box.left + box.width / 2, box.top + box.height / 2] as const;
      };
      // A control out of sight is scrolled to, as a user would, and everything is put back.
      const scrolled: [Element, number, number][] = [];
      let [x, y] = middle();
      if (!hits(x, y)) {
        for (let element = target.parentElement; element; element = element.parentElement) {
          scrolled.push([element, element.scrollLeft, element.scrollTop]);
        }
        target.scrollIntoView({ block: "center", inline: "center" });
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
      const width = Math.min(...[-2, 0, 2].map((offset) => extent(x, y + offset, 1, 0)));
      const height = Math.min(...[-2, 0, 2].map((offset) => extent(x + offset, y, 0, 1)));
      for (const [element, left, top] of scrolled) {
        element.scrollLeft = left;
        element.scrollTop = top;
      }
      const label = control.getAttribute("aria-label") ?? control.textContent?.trim() ?? "";
      return [{ label: `${control.tagName.toLowerCase()}[${label}]`, width, height }];
    });
  }, reach);
}
