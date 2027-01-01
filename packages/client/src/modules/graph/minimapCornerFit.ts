import {
  type FitViewOptions,
  getViewportForBounds,
  type ReactFlowState,
  useStoreApi,
} from "@xyflow/react";
import { useCallback } from "react";
import { clearOfFloating } from "./floatingReserve";
import type { GraphRelationshipEdgeData } from "./GraphRelationshipEdge";
import { MINIMAP_GAP } from "./minimapFit";

type Padding = NonNullable<FitViewOptions["padding"]>;
type View = { x: number; y: number; zoom: number };
type Size = { width: number; height: number };
export type Box = { x: number; y: number; width: number; height: number };
/** A card on the board, as measured, with the id and the data of its node. */
export type FitCard = Box & { id?: string; data?: unknown };

/**
 * How a board draws its cards at a zoom, for a board whose cards change with it. The fit is
 * worked out from cards measured before it, and the new zoom gives them other sizes.
 */
export interface CardsAtZoom {
  /** The zooms at which a way of drawing the cards begins, from 0 up. */
  tiers: readonly number[];
  /** What a card covers at `zoom`, in board coordinates. */
  box(card: FitCard, zoom: number): Box;
  /** Whether the names of the relationships are drawn at `zoom`; always, where it is left out. */
  labelled?(zoom: number): boolean;
}

const AS_MEASURED: CardsAtZoom = { tiers: [0], box: (card) => card };

/** A fit as React Flow takes it. The zoom is fixed where the padding was worked out for it. */
type Fit = { padding: Padding; minZoom: number; maxZoom: number };

/** The room a moved board keeps from the canvas's edge. */
const EDGE = 10;
/** How finely the fit looks for the largest zoom that frees the cards. */
const ZOOM_STEP = 0.005;
/** How far a view held in a tier stays below the zoom at which the next one begins. */
const BELOW_NEXT_TIER = 0.001;

function boundsOf(cards: readonly Box[]): Box {
  const x = Math.min(...cards.map((card) => card.x));
  const y = Math.min(...cards.map((card) => card.y));
  return {
    x,
    y,
    width: Math.max(...cards.map((card) => card.x + card.width)) - x,
    height: Math.max(...cards.map((card) => card.y + card.height)) - y,
  };
}

const onCanvas = (box: Box, view: View): Box => ({
  x: box.x * view.zoom + view.x,
  y: box.y * view.zoom + view.y,
  width: box.width * view.zoom,
  height: box.height * view.zoom,
});

/** How far the board has to go left and up to clear the minimap; the shortest way of all. */
function smallestMove(
  cards: readonly Box[],
  minimap: Box,
  room: { left: number; up: number },
): { left: number; up: number } | null {
  // The minimap stands in the corner: each card is clear once it has gone far enough left, or
  // far enough up. So one of the cards' own ways left is the board's, or none.
  const ways = cards
    .map((card) => ({
      left: Math.max(0, card.x + card.width + MINIMAP_GAP - minimap.x),
      up: Math.max(0, card.y + card.height + MINIMAP_GAP - minimap.y),
    }))
    .filter((way) => way.left > 0 && way.up > 0)
    .sort((a, b) => b.left - a.left);
  let best: { left: number; up: number } | null = null;
  let up = 0;
  // From the farthest way left down: what is left out so far has to be cleared upwards.
  for (let index = 0; index <= ways.length && up <= room.up; index += 1) {
    const left = ways[index]?.left ?? 0;
    if (left <= room.left && (!best || Math.hypot(left, up) < Math.hypot(best.left, best.up))) {
      best = { left, up };
    }
    up = Math.max(up, ways[index]?.up ?? 0);
  }
  return best;
}

/**
 * The largest zoom at which the board fits the canvas with the cards as they are drawn there
 * (F-N4s5-1), and the smallest one of the same tier.
 *
 * The finest tier that holds its own cards is taken, so the answer does not depend on the tier
 * the cards were measured in. Where a tier's cards are too large for it and the next coarser
 * one's would fit at a finer zoom, the coarser one stands, just below its end: always the same.
 */
function largestFit(
  cards: readonly FitCard[],
  canvas: Size,
  zoom: { min: number; max: number },
  around: Padding,
  drawn: CardsAtZoom,
): { zoom: number; coarsest: number } {
  const fitOf = (at: number) =>
    getViewportForBounds(
      boundsOf(cards.map((card) => drawn.box(card, at))),
      canvas.width,
      canvas.height,
      zoom.min,
      zoom.max,
      around,
    ).zoom;
  for (let tier = drawn.tiers.length - 1; tier >= 0; tier -= 1) {
    const from = Math.max(zoom.min, drawn.tiers[tier]);
    const to = Math.min(zoom.max, (drawn.tiers[tier + 1] ?? Infinity) - BELOW_NEXT_TIER);
    // Cards that keep a size on the screen grow on the board as the zoom falls. So the fit of
    // the cards at one zoom is the next zoom to ask for, down to the one that holds its own.
    let at = to;
    for (let step = 0; step < 100 && at >= from; step += 1) {
      const next = Math.min(at, fitOf(at));
      const settled = at - next < 1e-9;
      at = next;
      if (settled) return { zoom: at, coarsest: from };
    }
  }
  return { zoom: zoom.min, coarsest: zoom.min };
}

/**
 * The fit with which React Flow ends in `view`: it takes the zoom as given, and moves the cards'
 * measured `bounds` from the middle of the canvas by whole pixels to where the paddings want them.
 */
function fitTo(view: View, bounds: Box, canvas: Size): Fit {
  const board = onCanvas(bounds, view);
  return {
    padding: {
      left: `${Math.floor(board.x)}px`,
      top: `${Math.floor(board.y)}px`,
      right: `${Math.floor(canvas.width - board.x - board.width)}px`,
      bottom: `${Math.floor(canvas.height - board.y - board.height)}px`,
    },
    minZoom: view.zoom,
    maxZoom: view.zoom,
  };
}

/**
 * The fit that keeps the cards clear of the minimap (T-684, D-811).
 *
 * The minimap takes a corner, not a strip: where the plain fit leaves it clear, the plain fit
 * stays. Otherwise the view gives way by the smallest amount: it moves, as far as the canvas has
 * room, and only where that is not enough it shrinks, never to a zoom that shows the cards in a
 * coarser way. If no card can be freed like that, the plain fit's zoom stays and the board moves
 * as far as it can.
 *
 * A name of a relationship can stand above or left of all cards. The move takes none off the
 * canvas that the board in the middle of the canvas shows.
 *
 * `cards` and `labels` are in board coordinates; `minimap` is where it stands on the canvas, in
 * screen pixels, null where there is none.
 */
export function cornerFit(
  cards: readonly FitCard[],
  canvas: Size,
  minimap: Box | null,
  zoom: { min: number; max: number },
  around: Padding,
  drawn: CardsAtZoom = AS_MEASURED,
  labels: readonly Box[] = [],
): Fit {
  const unchanged = { padding: around, minZoom: zoom.min, maxZoom: zoom.max };
  if (!cards.length || (!minimap && drawn === AS_MEASURED)) return unchanged;
  const measured = boundsOf(cards);
  const plain = largestFit(cards, canvas, zoom, around, drawn);
  /** The board in the middle of the canvas, and its cards there. */
  const centred = (at: number) => {
    const boxes = cards.map((card) => drawn.box(card, at));
    const bounds = boundsOf(boxes);
    // A padding given side by side places the board off the middle; React Flow knows where.
    const view: View =
      typeof around === "object"
        ? getViewportForBounds(bounds, canvas.width, canvas.height, at, at, around)
        : {
            x: canvas.width / 2 - (bounds.x + bounds.width / 2) * at,
            y: canvas.height / 2 - (bounds.y + bounds.height / 2) * at,
            zoom: at,
          };
    const named = drawn.labelled?.(at) === false ? [] : labels.map((box) => onCanvas(box, view));
    return { view, board: boxes.map((box) => onCanvas(box, view)), named };
  };
  const first = centred(plain.zoom);
  const covered =
    minimap &&
    first.board.some(
      (card) =>
        card.x < minimap.x + minimap.width &&
        card.x + card.width > minimap.x &&
        card.y < minimap.y + minimap.height &&
        card.y + card.height > minimap.y,
    );
  if (!covered) return drawn === AS_MEASURED ? unchanged : fitTo(first.view, measured, canvas);

  const roomIn = (board: readonly Box[], named: readonly Box[]) => {
    const seen = named.filter((label) => label.x + label.width > 0 && label.y + label.height > 0);
    const room = (side: "x" | "y") => {
      const shown = seen.map((label) => label[side]);
      // A side given its own padding keeps it: something floats over the board there.
      const asked =
        typeof around === "object" ? parseFloat(String(around[side === "x" ? "left" : "top"])) : 0;
      return Math.max(0, Math.min(...board.map((card) => card[side]), ...shown) - (asked || EDGE));
    };
    return { left: room("x"), up: room("y") };
  };
  const moved = (view: View, by: { left: number; up: number }) =>
    fitTo({ ...view, x: view.x - by.left, y: view.y - by.up }, measured, canvas);

  for (let at = plain.zoom; ; at = Math.max(plain.coarsest, at - ZOOM_STEP)) {
    const { view, board, named } = centred(at);
    const move = smallestMove(board, minimap, roomIn(board, named));
    if (move) return moved(view, move);
    // The smallest zoom of the tier is tried itself: it may be the only one that frees a card.
    if (at <= plain.coarsest) break;
  }
  return moved(first.view, roomIn(first.board, first.named));
}

/** Where the minimap stands on the canvas as drawn; null when it is hidden or not there. */
function minimapBox(canvas: HTMLElement | null): Box | null {
  const box = canvas?.querySelector(".react-flow__minimap")?.getBoundingClientRect();
  if (!canvas || !box?.width || !box.height) return null;
  const origin = canvas.getBoundingClientRect();
  return { x: box.x - origin.x, y: box.y - origin.y, width: box.width, height: box.height };
}

function currentFit(
  state: ReactFlowState,
  around: Padding,
  drawn?: (canvas: HTMLElement | null) => CardsAtZoom,
): Fit {
  const cards: FitCard[] = [];
  for (const { id, data, hidden, measured, internals } of state.nodeLookup.values()) {
    const { width, height } = measured;
    if (hidden || !width || !height) continue;
    cards.push({ ...internals.positionAbsolute, width, height, id, data });
  }
  const labels: Box[] = [];
  for (const { data, hidden } of state.edges) {
    const { labelPlacement: middle, labelSize: size } = (data ?? {}) as GraphRelationshipEdgeData;
    if (hidden || !middle || !size) continue;
    labels.push({ x: middle.x - size.width / 2, y: middle.y - size.height / 2, ...size });
  }
  return cornerFit(
    cards,
    state,
    minimapBox(state.domNode),
    { min: state.minZoom, max: state.maxZoom },
    clearOfFloating(state.domNode, around),
    drawn?.(state.domNode),
    labels,
  );
}

/**
 * Options for a fit that keeps every card clear of the minimap and of what else floats over the
 * canvas.
 *
 * The values are getters: the first fit runs inside React Flow, the moment it has measured the
 * cards, and only then is there anything to work them out from. React Flow reads them at each fit.
 * `drawn` has to keep its identity: a board passes a constant.
 */
export function useCornerFitOptions(drawn?: (canvas: HTMLElement | null) => CardsAtZoom) {
  const store = useStoreApi();
  return useCallback(
    (
      around: Padding,
      options: Omit<FitViewOptions, "padding" | "minZoom" | "maxZoom"> = {},
    ): FitViewOptions => {
      // A fit reads all three values in one go, so what is worked out for the first serves the others.
      let kept: { state: ReactFlowState; fit: Fit } | null = null;
      const now = () => {
        const state = store.getState();
        if (kept?.state !== state) {
          kept = { state, fit: currentFit(state, around, drawn) };
          queueMicrotask(() => {
            kept = null;
          });
        }
        return kept.fit;
      };
      return {
        ...options,
        get padding() {
          return now().padding;
        },
        get minZoom() {
          return now().minZoom;
        },
        get maxZoom() {
          return now().maxZoom;
        },
      };
    },
    [store, drawn],
  );
}
