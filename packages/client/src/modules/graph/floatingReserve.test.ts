import { describe, expect, it } from "vitest";
import { clearOfFloating } from "./floatingReserve";

type Rect = [x: number, y: number, width: number, height: number];

/** A canvas at the page's corner with what floats over it, each measured as given. */
function canvas([width, height]: [number, number], floating: Record<string, Rect>) {
  const measured = (element: Element, [x, y, w, h]: Rect) => {
    element.getBoundingClientRect = () => new DOMRect(x, y, w, h);
  };
  const root = document.createElement("div");
  measured(root, [0, 0, width, height]);
  for (const [name, rect] of Object.entries(floating)) {
    const element = root.appendChild(document.createElement("div"));
    element.className = name;
    measured(element, rect);
  }
  return root;
}

describe("clearOfFloating (D-859)", () => {
  it("keeps the height free under the row on an upright canvas", () => {
    const upright = canvas([390, 700], { "react-flow__controls": [14, 634, 240, 52] });
    expect(clearOfFloating(upright, 0.12)).toEqual({
      top: "37px",
      right: "20px",
      bottom: "76px",
      left: "20px",
    });
  });

  it("keeps the width free beside the tower on a wide canvas", () => {
    const wide = canvas([700, 300], { "react-flow__controls": [14, 40, 52, 240] });
    expect(clearOfFloating(wide, 0.12)).toMatchObject({ left: "76px", bottom: "16px" });
  });

  it("asks for nothing under a row on a canvas that is wide and high", () => {
    const desktop = canvas([1180, 750], { "react-flow__controls": [14, 694, 180, 42] });
    expect(clearOfFloating(desktop, 0.12)).toBe(0.12);
  });

  it.each([
    [267, "54px"],
    [420, undefined],
  ])("on a wide canvas %d high, keeps %s free under a row", (height, bottom) => {
    const row = { "react-flow__controls": [14, height - 49, 156, 35] as Rect };
    const fit = clearOfFloating(canvas([584, height], row), 0.12);
    expect(typeof fit === "object" ? fit.bottom : undefined).toBe(bottom);
  });

  it("keeps the breadcrumbs above the board, on any canvas", () => {
    const boards = canvas([1180, 750], { "storyboard-breadcrumbs": [14, 14, 300, 50] });
    expect(clearOfFloating(boards, 0.12)).toMatchObject({ top: "74px", left: "63px" });
  });

  it("gives no side more than a fifth of a low canvas", () => {
    const low = canvas([667, 160], {
      "react-flow__controls": [14, 94, 240, 52],
      "storyboard-breadcrumbs": [14, 14, 200, 50],
    });
    expect(clearOfFloating(low, 0.12)).toMatchObject({ top: "32px", bottom: "32px" });
  });

  it("leaves a padding per side that already holds them", () => {
    const upright = canvas([390, 700], { "react-flow__controls": [14, 634, 240, 52] });
    const around = { x: 0.12, top: 0.12, bottom: "174px" } as const;
    expect(clearOfFloating(upright, around)).toBe(around);
  });

  it("changes nothing before the canvas has a size", () => {
    expect(clearOfFloating(null, 0.18)).toBe(0.18);
    expect(clearOfFloating(canvas([0, 0], {}), 0.18)).toBe(0.18);
  });
});
