import {
  type FitViewOptions,
  getViewportForBounds,
  type ReactFlowState,
  useStoreApi,
} from "@xyflow/react";
import { useCallback } from "react";
import { MINIMAP_GAP } from "./minimapFit";

type Padding = NonNullable<FitViewOptions["padding"]>;
type View = { x: number; y: number; zoom: number };
type Size = { width: number; height: number };
export type Box = { x: number; y: number; width: number; height: number };
/** A card on the board, as measured, with the data of its node. */
export type FitCard = Box & { data?: unknown };

/**
 * How a board draws its cards at a zoom, for a board whose cards change with it. The fit is
 * worked out from cards measured before it, and the new zoom gives them other sizes.
 */
export interface CardsAtZoom {
  /** The smallest zoom that still shows the cards the way `zoom` does. */
  coarsest(zoom: number): number;
  /** What a card covers at `zoom`, in board coordinates. */
  box(card: FitCard, zoom: number): Box;
}

const AS_MEASURED: CardsAtZoom = { coarsest: () => 0, box: (card) => card };

/** The room a moved board keeps from the canvas's edge. */
const EDGE = 10;
/** How finely the fit looks for the largest zoom that frees the cards. */
const ZOOM_STEP = 0.005;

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
 * The padding with which React Flow's own fit of `bounds` ends in `view`. It rounds paddings down
 * to whole pixels, so the zoom comes out up to a pixel smaller than asked for, or, where it must
 * not fall below `coarsest`, up to a pixel larger.
 */
function paddingFor(view: View, bounds: Box, canvas: Size, coarsest: number): Padding {
  const board = onCanvas(bounds, view);
  const [left, top] = [Math.floor(board.x), Math.floor(board.y)];
  const pixel = 1 / Math.min(bounds.width, bounds.height);
  const round = view.zoom - pixel < coarsest ? Math.floor : Math.ceil;
  return {
    left: `${left}px`,
    top: `${top}px`,
    right: `${round(canvas.width - board.width - left)}px`,
    bottom: `${round(canvas.height - board.height - top)}px`,
  };
}

/**
 * The padding of a fit that keeps the cards clear of the minimap (T-684, D-811).
 *
 * The minimap takes a corner, not a strip: where the plain fit leaves it clear, the plain fit
 * stays. Otherwise the view gives way by the smallest amount: it moves, as far as the canvas has
 * room, and only where that is not enough it shrinks, never to a zoom that shows the cards in a
 * coarser way. If no card can be freed like that, the plain fit's zoom stays and the board moves
 * as far as it can.
 *
 * `cards` are in board coordinates; `minimap` is where it stands on the canvas, in screen
 * pixels, null where there is none.
 */
export function cornerFitPadding(
  cards: readonly FitCard[],
  canvas: Size,
  minimap: Box | null,
  zoom: { min: number; max: number },
  around: number,
  drawn: CardsAtZoom = AS_MEASURED,
): Padding {
  if (!minimap || !cards.length) return around;
  const bounds = boundsOf(cards);
  const plain = getViewportForBounds(
    bounds,
    canvas.width,
    canvas.height,
    zoom.min,
    zoom.max,
    around,
  );
  const cardsIn = (view: View) => cards.map((card) => onCanvas(drawn.box(card, view.zoom), view));
  const covered = cardsIn(plain).some(
    (card) =>
      card.x < minimap.x + minimap.width &&
      card.x + card.width > minimap.x &&
      card.y < minimap.y + minimap.height &&
      card.y + card.height > minimap.y,
  );
  if (!covered) return around;

  const center = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
  const viewAt = (at: number): View => ({
    x: canvas.width / 2 - center.x * at,
    y: canvas.height / 2 - center.y * at,
    zoom: at,
  });
  const coarsest = Math.max(zoom.min, drawn.coarsest(plain.zoom));
  const roomIn = (board: readonly Box[]) => ({
    left: Math.max(0, Math.min(...board.map((card) => card.x)) - EDGE),
    up: Math.max(0, Math.min(...board.map((card) => card.y)) - EDGE),
  });
  const moved = (view: View, by: { left: number; up: number }) =>
    paddingFor({ ...view, x: view.x - by.left, y: view.y - by.up }, bounds, canvas, coarsest);

  for (let at = plain.zoom; at >= coarsest; at -= ZOOM_STEP) {
    const view = viewAt(at);
    const board = cardsIn(view);
    const move = smallestMove(board, minimap, roomIn(board));
    if (move) return moved(view, move);
  }
  const view = viewAt(plain.zoom);
  return moved(view, roomIn(cardsIn(view)));
}

/** Where the minimap stands on the canvas as drawn; null when it is hidden or not there. */
function minimapBox(canvas: HTMLElement | null): Box | null {
  const box = canvas?.querySelector(".react-flow__minimap")?.getBoundingClientRect();
  if (!canvas || !box?.width || !box.height) return null;
  const origin = canvas.getBoundingClientRect();
  return { x: box.x - origin.x, y: box.y - origin.y, width: box.width, height: box.height };
}

function currentPadding(state: ReactFlowState, around: number, drawn?: CardsAtZoom): Padding {
  const cards: FitCard[] = [];
  for (const node of state.nodeLookup.values()) {
    const { width, height } = node.measured;
    if (node.hidden || !width || !height) continue;
    cards.push({ ...node.internals.positionAbsolute, width, height, data: node.data });
  }
  return cornerFitPadding(
    cards,
    state,
    minimapBox(state.domNode),
    { min: state.minZoom, max: state.maxZoom },
    around,
    drawn,
  );
}

/**
 * Options for a fit that keeps every card clear of the minimap.
 *
 * The padding is a getter: the first fit runs inside React Flow, the moment it has measured the
 * cards, and only then is there anything to work it out from. React Flow reads it at each fit.
 * `drawn` has to keep its identity: a board passes a constant.
 */
export function useCornerFitOptions(drawn?: CardsAtZoom) {
  const store = useStoreApi();
  return useCallback(
    (around: number, options: Omit<FitViewOptions, "padding"> = {}): FitViewOptions => ({
      ...options,
      get padding() {
        return currentPadding(store.getState(), around, drawn);
      },
    }),
    [store, drawn],
  );
}
