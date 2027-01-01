import type { FitViewOptions } from "@xyflow/react";
import { MINIMAP_GAP } from "./minimapFit";

type Padding = NonNullable<FitViewOptions["padding"]>;
type Side = "top" | "right" | "bottom" | "left";

/** A wide canvas below this height has no room for a row of controls under a board (D-859). */
const LOW_CANVAS = 500;

/** No side gives up more than this share of the canvas: on a low one the board would else fit at
 * its smallest zoom, and what floats may then lie over a card that panning frees. */
const MOST = 0.2;

/** The room a padding asks for on one side, in pixels, as React Flow reckons it. */
function asked(around: Padding, side: Side, size: number): number {
  const value =
    typeof around === "object"
      ? (around[side] ?? around[side === "left" || side === "right" ? "x" : "y"] ?? 0)
      : around;
  if (typeof value === "number") return Math.floor((size - size / (1 + value)) / 2);
  return value.endsWith("%") ? (size * parseFloat(value)) / 100 : parseFloat(value);
}

/**
 * The padding of a fit that keeps what it frames out from under what floats over the canvas
 * (T-373, D-859): the storyboard's breadcrumbs at the top and the dock of the viewport, at its
 * side where it stands as a tower, else at the bottom of a canvas that is upright or low.
 *
 * Both are measured where they stand, so a fit after the screen was turned asks again. Where
 * nothing needs more room than `around` gives anyway, `around` is returned as it is.
 */
export function clearOfFloating(canvas: HTMLElement | null, around: Padding): Padding {
  const frame = canvas?.getBoundingClientRect();
  if (!canvas || !frame?.width || !frame.height) return around;
  const box = (selector: string) => canvas.querySelector(selector)?.getBoundingClientRect();
  const taken: Partial<Record<Side, number>> = {};
  const crumbs = box(".storyboard-breadcrumbs");
  if (crumbs?.height) taken.top = crumbs.bottom - frame.top + MINIMAP_GAP;
  const dock = box(".react-flow__controls");
  if (dock?.height) {
    if (dock.height > dock.width) taken.left = dock.right - frame.left + MINIMAP_GAP;
    else if (frame.height > frame.width || frame.height < LOW_CANVAS) {
      taken.bottom = frame.bottom - dock.top + MINIMAP_GAP;
    }
  }
  const size = (side: Side) => (side === "left" || side === "right" ? frame.width : frame.height);
  const sides = ["top", "right", "bottom", "left"] as const;
  for (const side of sides) {
    const wanted = taken[side];
    if (wanted !== undefined) taken[side] = Math.min(wanted, size(side) * MOST);
  }
  if (sides.every((side) => (taken[side] ?? 0) <= asked(around, side, size(side)))) return around;
  const [top, right, bottom, left] = sides.map(
    (side) =>
      `${Math.ceil(Math.max(taken[side] ?? 0, asked(around, side, size(side))))}px` as const,
  );
  return { top, right, bottom, left };
}

/** Whether a card of the board lies past the edge of its canvas. */
export function cardPastCanvas(canvas: HTMLElement | null | undefined): boolean {
  const frame = canvas?.getBoundingClientRect();
  if (!canvas || !frame) return false;
  return [...canvas.querySelectorAll(".react-flow__node")].some((card) => {
    const box = card.getBoundingClientRect();
    return (
      box.left < frame.left - 1 ||
      box.right > frame.right + 1 ||
      box.top < frame.top - 1 ||
      box.bottom > frame.bottom + 1
    );
  });
}
