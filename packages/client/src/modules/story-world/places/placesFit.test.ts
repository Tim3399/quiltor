import { getViewportForBounds } from "@xyflow/react";
import { describe, expect, it } from "vitest";
import { cardsAtZoom } from "../figures/figureCardsAtZoom";
import { semanticZoomTier } from "../figures/relationships";
import { placesFit } from "./placesFit";

const drawn = cardsAtZoom(true, () => 44);
const FULL = { width: 200, height: 96 };

/** Two places side by side, `apart` from each other, measured as `size`. */
const places = (apart: number, size = FULL) => [
  { id: "a", x: 0, y: 0, ...size },
  { id: "b", x: apart, y: 200, ...size },
];

/** Where React Flow ends with the fit, and where each card then lies from left to right. */
function arrive(cards: ReturnType<typeof places>, canvas: { width: number; height: number }) {
  const fit = placesFit(cards, canvas, 0.08, 0.12, drawn);
  const [first, last] = cards;
  const bounds = {
    x: 0,
    y: 0,
    width: last.x + last.width,
    height: last.y + first.height,
  };
  const { x, zoom } = getViewportForBounds(
    bounds,
    canvas.width,
    canvas.height,
    fit.minZoom,
    fit.maxZoom,
    fit.padding,
  );
  const sides = cards.map((card) => {
    const box = drawn.box(card, zoom);
    return [box.x * zoom + x, (box.x + box.width) * zoom + x];
  });
  return { zoom, sides };
}

describe("placesFit", () => {
  const phone = { width: 320, height: 410 };

  it("keeps every card whole and named on a narrow canvas", () => {
    const { zoom, sides } = arrive(places(560), phone);
    expect(semanticZoomTier(zoom)).toBe("compact");
    for (const [left, right] of sides) {
      expect(left).toBeGreaterThanOrEqual(0);
      expect(right).toBeLessThanOrEqual(phone.width);
    }
  });

  it("ends in the same view whatever tier the cards were measured in", () => {
    const first = arrive(places(560), phone);
    const again = arrive(places(560, { width: 98 / 0.36, height: 45 / 0.36 }), phone);
    expect(again.zoom).toBeCloseTo(first.zoom, 6);
    expect(Math.abs(again.sides[1][1] - first.sides[1][1])).toBeLessThanOrEqual(1);
  });

  it("leaves React Flow's own fit where the cards are drawn in full", () => {
    expect(placesFit(places(560), { width: 1400, height: 900 }, 0.08, 0.12, drawn)).toEqual({
      padding: 0.12,
      minZoom: 0.08,
      maxZoom: 1,
    });
  });

  it("ends in the same view of markers where no named view holds the cards", () => {
    const first = arrive(places(1500), phone);
    const again = arrive(places(1500, { width: 44 / first.zoom, height: 44 / first.zoom }), phone);
    expect(semanticZoomTier(first.zoom)).toBe("overview");
    expect(again.zoom).toBeCloseTo(first.zoom, 6);
    expect(first.sides[1][1]).toBeLessThanOrEqual(phone.width);
  });

  it("does not push the markers together on a low canvas under the minimap's strip", () => {
    const low = { width: 844, height: 235 };
    const strip = { x: 0.12, top: 0.12, bottom: "174px" } as const;
    const fit = placesFit(places(560), low, 0.08, strip, drawn);
    // The zoom at which the full cards, 296px high in all, fit what the strip leaves.
    expect(fit.maxZoom).toBeCloseTo((235 - 12 - 174) / 296, 2);
  });

  it("keeps the side of the dock when it narrows the others", () => {
    const around = { top: "20px", right: "40px", bottom: "20px", left: "76px" } as const;
    const canvas = { width: 390, height: 300 };
    const fit = placesFit(places(560), canvas, 0.08, around, drawn);
    expect(semanticZoomTier(fit.maxZoom)).toBe("compact");
    const { left } = fit.padding as { left: `${number}px` };
    expect(Number.parseFloat(left)).toBeGreaterThanOrEqual(75);
  });
});
