import { describe, expect, it } from "vitest";
import { roundedBoardZoom } from "./boardZoom";
import { semanticZoomTier } from "./figures/relationships";

describe("the zoom a board keeps after a move", () => {
  it.each([
    [0.3351, 0.33],
    [0.3399, 0.33],
    [0.6751, 0.67],
    [0.6799, 0.67],
  ])("stays in the tier of %s, just under a boundary (T-398)", (zoom, kept) => {
    expect(roundedBoardZoom(zoom)).toBe(kept);
    expect(semanticZoomTier(roundedBoardZoom(zoom))).toBe(semanticZoomTier(zoom));
  });

  it("stays in the tier with the finer steps of the places board, too", () => {
    expect(roundedBoardZoom(0.67996, 10_000)).toBe(0.6799);
    expect(roundedBoardZoom(0.33996, 10_000)).toBe(0.3399);
    expect(roundedBoardZoom(0.67994, 10_000)).toBe(0.6799);
    expect(roundedBoardZoom(1.23456, 10_000)).toBe(1.2346);
  });

  it.each([
    [0.34, 0.34],
    [0.68, 0.68],
    [0.5049, 0.5],
    [0.5051, 0.51],
    [0.6849, 0.68],
    [1.236, 1.24],
  ])("rounds %s to hundredths everywhere else", (zoom, kept) => {
    expect(roundedBoardZoom(zoom)).toBe(kept);
  });
});
