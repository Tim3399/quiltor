import { renderHook } from "@testing-library/react";
import { getViewportForBounds, ReactFlowProvider, useStoreApi } from "@xyflow/react";
import { createElement, type PropsWithChildren } from "react";
import { describe, expect, it, vi } from "vitest";
import {
  type Box,
  type CardsAtZoom,
  cornerFit,
  type FitCard,
  useCornerFitOptions,
} from "./minimapCornerFit";

const ZOOM = { min: 0.08, max: 2.2 };
type Size = { width: number; height: number };
const asMeasured: CardsAtZoom = { tiers: [0], box: (card) => card };
const PLAIN = { padding: 0.1, minZoom: ZOOM.min, maxZoom: ZOOM.max };
type Fit = ReturnType<typeof cornerFit>;
const card = (x: number, y: number): Box => ({ x, y, width: 200, height: 100 });

/** The wide window's minimap, 14px from the canvas's lower right corner. */
const minimapOn = (canvas: { width: number; height: number }): Box => ({
  x: canvas.width - 14 - 202,
  y: canvas.height - 14 - 152,
  width: 202,
  height: 152,
});

/** The view React Flow makes of a fit, and the cards that lie under the minimap in it. */
function view(cards: FitCard[], canvas: Size, fit: Fit = PLAIN, drawn = asMeasured) {
  const x = Math.min(...cards.map((c) => c.x));
  const y = Math.min(...cards.map((c) => c.y));
  const width = Math.max(...cards.map((c) => c.x + c.width)) - x;
  const height = Math.max(...cards.map((c) => c.y + c.height)) - y;
  const at = getViewportForBounds(
    { x, y, width, height },
    canvas.width,
    canvas.height,
    fit.minZoom,
    fit.maxZoom,
    fit.padding,
  );
  const boxes = cards.map((c) => {
    const box = drawn.box(c, at.zoom);
    return {
      left: box.x * at.zoom + at.x,
      top: box.y * at.zoom + at.y,
      right: (box.x + box.width) * at.zoom + at.x,
      bottom: (box.y + box.height) * at.zoom + at.y,
    };
  });
  const map = minimapOn(canvas);
  const under = boxes.filter(
    (box) =>
      box.right > map.x &&
      box.left < map.x + map.width &&
      box.bottom > map.y &&
      box.top < map.y + map.height,
  ).length;
  return {
    ...at,
    under,
    left: Math.min(...boxes.map((box) => box.left)),
    top: Math.min(...boxes.map((box) => box.top)),
  };
}

const canvas = { width: 700, height: 500 };
const fitted = (cards: FitCard[], on: Size = canvas, drawn = asMeasured) =>
  view(cards, on, cornerFit(cards, on, minimapOn(on), ZOOM, 0.1, drawn), drawn);

describe("the fit that keeps clear of the minimap's corner (T-684, D-811)", () => {
  it("is the plain fit where no card lies under the minimap", () => {
    // The lower right corner of the board is empty.
    const cards = [card(0, 0), card(600, 0), card(0, 500)];
    expect(view(cards, canvas).under).toBe(0);
    expect(cornerFit(cards, canvas, minimapOn(canvas), ZOOM, 0.1)).toEqual(PLAIN);
  });

  it("moves the board and keeps its size where the canvas has the room", () => {
    // A wide world: the last card lies partly under the minimap, and there is room above.
    const cards = [card(0, 0), card(700, 120), card(1400, 300)];
    const low = { width: 700, height: 420 };
    const plain = view(cards, low);
    expect(plain.under).toBe(1);
    const found = fitted(cards, low);
    expect(found.under).toBe(0);
    expect(Math.abs(found.zoom - plain.zoom)).toBeLessThan(0.002);
    // No further than the card needs: it ends the gap above the minimap.
    const bottom = 400 * found.zoom + found.y;
    expect(Math.abs(minimapOn(low).y - 10 - bottom)).toBeLessThanOrEqual(2);
    expect(Math.abs(found.x - plain.x)).toBeLessThanOrEqual(2);
  });

  it("moves to the left where that is the shorter way", () => {
    const cards = [card(0, 0), card(600, 700), card(800, 1300)];
    const broad = { width: 900, height: 500 };
    const crowded = { ...minimapOn(broad), x: 560, width: 326 };
    const plain = view(cards, broad);
    const found = view(cards, broad, cornerFit(cards, broad, crowded, ZOOM, 0.1));
    expect(1000 * plain.zoom + plain.x).toBeGreaterThan(crowded.x);
    expect(Math.abs(1000 * found.zoom + found.x - (crowded.x - 10))).toBeLessThanOrEqual(2);
    expect(Math.abs(found.y - plain.y)).toBeLessThanOrEqual(2);
    expect(Math.abs(found.zoom - plain.zoom)).toBeLessThan(0.002);
  });

  it("shrinks where a move is not enough, no more than it has to, and stays on the canvas", () => {
    const cards = [card(0, 0), card(600, 500)];
    const plain = view(cards, canvas);
    expect(plain.under).toBe(1);
    const found = fitted(cards);
    expect(found.under).toBe(0);
    expect(found.zoom).toBeLessThan(plain.zoom);
    expect(found.left).toBeGreaterThanOrEqual(8);
    expect(found.top).toBeGreaterThanOrEqual(8);
    // Larger than what a strip across the canvas leaves, above the minimap or beside it.
    const above = view(cards, canvas, { ...PLAIN, padding: { x: 0.1, top: 0.1, bottom: "176px" } });
    const beside = view(cards, canvas, {
      ...PLAIN,
      padding: { y: 0.1, left: 0.1, right: "226px" },
    });
    expect(found.zoom).toBeGreaterThanOrEqual(Math.max(above.zoom, beside.zoom));
  });

  it("does not shrink into a coarser way of drawing the cards, but moves as far as it can", () => {
    const cards = [card(0, 0), card(600, 500)];
    const plain = view(cards, canvas);
    const free = fitted(cards);
    // The cards change just above the zoom that would free the last of them.
    const drawn: CardsAtZoom = { ...asMeasured, tiers: [0, free.zoom + 0.02] };
    const found = fitted(cards, canvas, drawn);
    expect(found.under).toBe(1);
    expect(Math.abs(found.zoom - plain.zoom)).toBeLessThan(0.002);
    expect(found.left).toBeLessThanOrEqual(11);
    expect(found.top).toBeLessThanOrEqual(11);
    expect(Math.min(found.left, found.top)).toBeGreaterThanOrEqual(8);
  });

  it("tries the smallest zoom of the tier itself (F-N4s5-2)", () => {
    const cards = [card(0, 0), card(600, 500)];
    // Wide enough that the cards come free between two of the zooms the fit tries one after the
    // other: at 0.5825, between 0.585 and 0.58.
    const on = { width: 702, height: 500 };
    expect(fitted(cards, on).zoom).toBeCloseTo(0.58, 9);
    // The tier begins between the two: only its own start is left to free them.
    const drawn: CardsAtZoom = { ...asMeasured, tiers: [0, 0.581] };
    const found = fitted(cards, on, drawn);
    expect(found.under).toBe(0);
    expect(found.zoom).toBeCloseTo(0.581, 9);
  });

  it("reckons with the size the cards have at the new zoom, not with the measured one", () => {
    // Measured, the last card stays clear beside the minimap; drawn at the new zoom it does not.
    const cards = [card(0, 0), card(100, 700)];
    const wider: CardsAtZoom = {
      tiers: [0],
      box: (c) => ({ x: c.x, y: c.y, width: c.width + 200, height: c.height }),
    };
    expect(view(cards, canvas).under).toBe(0);
    expect(view(cards, canvas, PLAIN, wider).under).toBe(1);
    expect(fitted(cards, canvas, wider).under).toBe(0);
  });

  it("holds for a world of one card, and for one without any", () => {
    const only = [card(300, 300)];
    expect(view(only, canvas).under).toBe(1);
    const found = fitted(only);
    expect(found.under).toBe(0);
    expect(found.zoom).toBeCloseTo(view(only, canvas).zoom, 1);
    expect(cornerFit([], canvas, minimapOn(canvas), ZOOM, 0.1)).toEqual(PLAIN);
  });

  describe("a name of a relationship above the cards", () => {
    // The two lines of graph-edge-presentation.spec.ts: one of their names stands above the row.
    const cards = [card(0, 0), card(520, 0), card(310, 0), card(0, 300), card(520, 300)];
    const wide = { width: 1160, height: 780 };
    const at = (label: Box, drawn = asMeasured) => {
      const fit = cornerFit(cards, wide, minimapOn(wide), ZOOM, 0.1, drawn, [label]);
      const found = view(cards, wide, fit);
      return { ...found, label: label.y * found.zoom + found.y };
    };
    const above: Box = { x: 220, y: -32, width: 80, height: 24 };

    it("stays on the canvas, and the cards stay clear of the minimap", () => {
      const free = fitted(cards, wide);
      expect(above.y * free.zoom + free.y).toBeLessThan(0);
      const found = at(above);
      expect(found.label).toBeGreaterThanOrEqual(0);
      expect(found.under).toBe(0);
    });

    it("does not count where it is not drawn", () => {
      const free = fitted(cards, wide);
      const unnamed = at(above, { ...asMeasured, labelled: () => false });
      expect([unnamed.y, unnamed.zoom]).toEqual([free.y, free.zoom]);
    });
  });

  it("is the plain fit without a minimap", () => {
    expect(cornerFit([card(0, 0), card(600, 500)], canvas, null, ZOOM, 0.1)).toEqual(PLAIN);
  });

  it("is worked out once for the three values a fit reads, and anew for the next (F-393s6-2)", async () => {
    const drawn = vi.fn(() => asMeasured);
    const { result } = renderHook(() => useCornerFitOptions(drawn), {
      wrapper: ({ children }: PropsWithChildren) =>
        createElement(ReactFlowProvider, null, children),
    });
    const options = result.current(0.1);
    const read = () => [options.minZoom, options.maxZoom, options.padding];
    read();
    expect(drawn).toHaveBeenCalledOnce();
    await Promise.resolve();
    read();
    expect(drawn).toHaveBeenCalledTimes(2);
  });

  it("reckons with the names as the board has placed them (F-393s7-2)", () => {
    const wide = { width: 1160, height: 780 };
    const cards = [card(0, 0), card(520, 0), card(310, 0), card(0, 300), card(520, 300)];
    const nodes = cards.map(({ x, y, width, height }, index) => ({
      id: `n${index}`,
      position: { x, y },
      measured: { width, height },
      data: {},
    }));
    const data = { labelPlacement: { x: 260, y: -20 }, labelSize: { width: 80, height: 24 } };
    const edges = [{ id: "e", source: "n0", target: "n1", data }];
    const { result } = renderHook(
      () => ({ store: useStoreApi(), options: useCornerFitOptions(() => asMeasured) }),
      {
        wrapper: ({ children }: PropsWithChildren) =>
          createElement(ReactFlowProvider, {
            initialNodes: nodes,
            initialEdges: edges,
            initialWidth: wide.width,
            initialHeight: wide.height,
            initialMinZoom: ZOOM.min,
            initialMaxZoom: ZOOM.max,
            children,
          }),
      },
    );
    const domNode = document.createElement("div");
    const minimap = domNode.appendChild(document.createElement("div"));
    minimap.className = "react-flow__minimap";
    minimap.getBoundingClientRect = () => minimapOn(wide) as DOMRect;
    result.current.store.setState({ domNode });
    const { padding, minZoom, maxZoom } = result.current.options(0.1);

    const label = { x: 220, y: -32, width: 80, height: 24 };
    const worked = (labels: Box[]) =>
      cornerFit(cards, wide, minimapOn(wide), ZOOM, 0.1, asMeasured, labels);
    expect({ padding, minZoom, maxZoom }).toEqual(worked([label]));
    expect(worked([label])).not.toEqual(worked([]));
  });
});
