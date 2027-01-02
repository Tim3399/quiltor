import { describe, expect, it } from "vitest";
import { measureOverlaps, NO_OVERLAPS } from "./boardOverlaps";

const card = (id: string, x: number, y: number) => ({
  id,
  rect: { x, y, width: 200, height: 96 },
});
const line = (
  id: string,
  source: string,
  target: string,
  pathData: string,
  at?: [number, number],
) => ({
  id,
  source,
  target,
  data: {
    pathData,
    ...(at ? { labelPlacement: { x: at[0], y: at[1] }, labelSize: { width: 60, height: 24 } } : {}),
  },
});
const A = card("a", 0, 0);
const B = card("b", 600, 0);

describe("the measure of overlaps on a board (T-663)", () => {
  it("counts nothing on a board where nothing covers anything", () => {
    const edges = [line("ab", "a", "b", "M200 48L600 48", [400, 48])];
    expect(measureOverlaps([A, B], edges)).toEqual(NO_OVERLAPS);
  });

  it("counts two cards on each other once", () => {
    expect(measureOverlaps([A, card("c", 150, 50)], []).cardCard).toBe(1);
    expect(measureOverlaps([A, card("c", 200, 0)], []).cardCard).toBe(0);
  });

  it("tells a line under a foreign card from one that runs back under its own", () => {
    const between = card("c", 300, 0);
    const through = line("ab", "a", "b", "M200 48L600 48");
    expect(measureOverlaps([A, B, between], [through])).toEqual({ ...NO_OVERLAPS, lineCard: 1 });
    const back = line("ab", "a", "b", "M0 48L600 48");
    expect(measureOverlaps([A, B], [back])).toEqual({ ...NO_OVERLAPS, lineOwnCard: 1 });
  });

  it("counts a label on a card, on another label and on a foreign line", () => {
    const edges = [
      line("ab", "a", "b", "M200 48L600 48", [220, 48]),
      line("cd", "c", "d", "M230 0L230 300", [230, 200]),
      line("ef", "e", "f", "M0 205L220 205", [205, 205]),
    ];
    expect(measureOverlaps([A, B], edges)).toEqual({
      ...NO_OVERLAPS,
      labelCard: 1,
      labelLabel: 1,
      labelLine: 3,
    });
  });

  it("counts two lines that hide each other, unless they share a card", () => {
    const first = line("ab", "a", "b", "M200 48L600 48");
    const hidden = "M300 49L400 49";
    expect(measureOverlaps([], [first, line("cd", "c", "d", hidden)]).lineLine).toBe(1);
    expect(measureOverlaps([], [first, line("ad", "a", "d", hidden)]).lineLine).toBe(0);
    expect(measureOverlaps([], [first, line("cd", "c", "d", "M300 0L300 99")]).lineLine).toBe(0);
  });

  it("refuses a line that carries no path", () => {
    expect(() => measureOverlaps([], [{ id: "ab", source: "a", target: "b" }])).toThrow("ab");
  });
});
