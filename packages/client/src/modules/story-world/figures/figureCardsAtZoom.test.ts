import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { figureCardsAtZoom } from "./figureCardsAtZoom";
import { semanticZoomTier } from "./relationships";

const css = readFileSync(
  join(process.cwd(), "packages/client/src/modules/story-world/StoryGraph.css"),
  "utf8",
);
/** What the first rule with exactly this selector says. */
const rule = (selector: string) => css.split(`\n${selector} {`)[1]?.split("}")[0] ?? "";
const pixels = (text: string, property: string) =>
  Number(text.match(new RegExp(`(?:^|\\s)${property}:\\s*(\\d+)px;`))?.[1]);

const at = { x: 40, y: 80, width: 1, height: 1 };
const box = (zoom: number, important = false) =>
  figureCardsAtZoom.box({ ...at, data: { figure: { important } } }, zoom);

describe("the size of a figure's card at a zoom (T-684)", () => {
  it("is the stylesheet's in the detail tier", () => {
    for (const [selector, important] of [
      [".story-node", false],
      [".story-node.is-important", true],
    ] as const) {
      const { width, height } = box(1, important);
      expect([width, height]).toEqual([
        pixels(rule(selector), "width"),
        pixels(rule(selector), "height"),
      ]);
    }
  });

  it("is the compact card's, for favourites too, and grows on the board as the view shrinks", () => {
    expect(box(0.6)).toEqual({ x: 40, y: 80, width: 200, height: 68 });
    expect(box(0.6, true)).toEqual(box(0.6));
    expect(box(0.4).width).toBeCloseTo(245);
    expect(box(0.4).height).toBeCloseTo(81.25);
  });

  it("is a marker of the stylesheet's size on the screen in the overview", () => {
    const marker = pixels(rule(".story-node.zoom-overview:not(.is-important)"), "width");
    const pill = pixels(rule(".story-node.zoom-overview.is-important"), "max-width");
    const plain = box(0.25);
    expect([plain.width * 0.25, plain.height * 0.25]).toEqual([marker, marker]);
    // Scaled round the middle of the node, which stands at its corner.
    expect(plain.x + plain.width / 2).toBe(40 + marker / 2);
    expect(plain.y + plain.height / 2).toBe(80 + marker / 2);
    expect(box(0.25, true).width * 0.25).toBe(pill);
  });

  it.each([0.1, 0.34, 0.5, 0.68, 1.4])("knows the smallest zoom of the tier at %s", (zoom) => {
    const start = figureCardsAtZoom.coarsest(zoom);
    expect(start).toBeLessThanOrEqual(zoom);
    expect(semanticZoomTier(start)).toBe(semanticZoomTier(zoom));
    if (start) expect(semanticZoomTier(start - 0.001)).not.toBe(semanticZoomTier(zoom));
  });
});
