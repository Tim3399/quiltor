import { getViewportForBounds } from "@xyflow/react";
import { describe, expect, it } from "vitest";
import { type Box, cornerFitPadding } from "./minimapCornerFit";

const ZOOM = { min: 0.08, max: 2.2 };
const card = (x: number, y: number): Box => ({ x, y, width: 200, height: 100 });

/** The wide window's minimap, 14px from the canvas's lower right corner. */
const minimapOn = (canvas: { width: number; height: number }): Box => ({
  x: canvas.width - 14 - 202,
  y: canvas.height - 14 - 152,
  width: 202,
  height: 152,
});

/** The view a padding gives, and how many cards lie under the minimap in it. */
function view(cards: Box[], canvas: { width: number; height: number }, padding: unknown) {
  const x = Math.min(...cards.map((c) => c.x));
  const y = Math.min(...cards.map((c) => c.y));
  const width = Math.max(...cards.map((c) => c.x + c.width)) - x;
  const height = Math.max(...cards.map((c) => c.y + c.height)) - y;
  const at = getViewportForBounds(
    { x, y, width, height },
    canvas.width,
    canvas.height,
    ZOOM.min,
    ZOOM.max,
    padding as number,
  );
  const map = minimapOn(canvas);
  const under = cards.filter(
    (c) =>
      (c.x + c.width) * at.zoom + at.x > map.x &&
      c.x * at.zoom + at.x < map.x + map.width &&
      (c.y + c.height) * at.zoom + at.y > map.y &&
      c.y * at.zoom + at.y < map.y + map.height,
  ).length;
  return { zoom: at.zoom, under };
}

const canvas = { width: 700, height: 500 };
const paddingFor = (cards: Box[], on = canvas) =>
  cornerFitPadding(cards, on, minimapOn(on), ZOOM, 0.1);

describe("the fit that keeps clear of the minimap's corner (T-684)", () => {
  it("is the plain fit where no card lies under the minimap", () => {
    // The lower right corner of the board is empty.
    const cards = [card(0, 0), card(600, 0), card(0, 500)];
    expect(view(cards, canvas, 0.1).under).toBe(0);
    expect(paddingFor(cards)).toBe(0.1);
  });

  it("gives way where a card lies in the corner, and takes the larger of the two ways", () => {
    const cards = [card(0, 0), card(600, 500)];
    const plain = view(cards, canvas, 0.1);
    expect(plain.under).toBe(1);
    const found = view(cards, canvas, paddingFor(cards));
    expect(found.under).toBe(0);
    expect(found.zoom).toBeLessThan(plain.zoom);
    const above = view(cards, canvas, { x: 0.1, top: 0.1, bottom: "176px" });
    const beside = view(cards, canvas, { y: 0.1, left: 0.1, right: "226px" });
    expect(found.zoom).toBe(Math.max(above.zoom, beside.zoom));
  });

  it("keeps above the minimap in a wide world, at the plain fit's zoom", () => {
    const cards = [card(0, 0), card(700, 120), card(1400, 300)];
    const low = { width: 700, height: 420 };
    expect(view(cards, low, 0.1).under).toBe(1);
    expect(paddingFor(cards, low)).toEqual({ x: 0.1, top: 0.1, bottom: "176px" });
    const found = view(cards, low, paddingFor(cards, low));
    expect(found.under).toBe(0);
    expect(found.zoom).toBeCloseTo(view(cards, low, 0.1).zoom);
  });

  it("keeps beside the minimap in a tall world, at the plain fit's zoom", () => {
    const cards = [card(0, 0), card(600, 700), card(1300, 1300)];
    const broad = { width: 900, height: 500 };
    expect(view(cards, broad, 0.1).under).toBe(1);
    expect(paddingFor(cards, broad)).toEqual({ y: 0.1, left: 0.1, right: "226px" });
    const found = view(cards, broad, paddingFor(cards, broad));
    expect(found.under).toBe(0);
    expect(found.zoom).toBeCloseTo(view(cards, broad, 0.1).zoom);
  });

  it("holds for a world of one card, and for one without any", () => {
    const only = [card(300, 300)];
    expect(view(only, canvas, 0.1).under).toBe(1);
    expect(view(only, canvas, paddingFor(only)).under).toBe(0);
    expect(paddingFor([])).toBe(0.1);
  });

  it("is the plain fit without a minimap", () => {
    expect(cornerFitPadding([card(0, 0), card(600, 500)], canvas, null, ZOOM, 0.1)).toBe(0.1);
  });
});
