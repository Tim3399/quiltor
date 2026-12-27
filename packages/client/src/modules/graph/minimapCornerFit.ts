import {
  type FitViewOptions,
  getViewportForBounds,
  type ReactFlowState,
  useStoreApi,
} from "@xyflow/react";
import { useCallback } from "react";

type Padding = NonNullable<FitViewOptions["padding"]>;
export type Box = { x: number; y: number; width: number; height: number };

/** The room a card keeps from the minimap once the fit has to give way to it. */
const MINIMAP_GAP = 10;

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

/**
 * The padding of the largest view in which no card lies under the minimap (T-684, D-807).
 *
 * The minimap takes a corner, not a strip: where the plain fit leaves it clear, the plain fit
 * stays, so the cards are no smaller than they have to be. Otherwise it is the larger of the
 * two fits that keep above the minimap and beside it.
 *
 * `cards` are in board coordinates; `minimap` is where it stands on the canvas, in screen
 * pixels, null where there is none.
 */
export function cornerFitPadding(
  cards: readonly Box[],
  canvas: { width: number; height: number },
  minimap: Box | null,
  zoom: { min: number; max: number },
  around: number,
): Padding {
  if (!minimap || !cards.length) return around;
  const bounds = boundsOf(cards);
  const viewFor = (padding: Padding) =>
    getViewportForBounds(bounds, canvas.width, canvas.height, zoom.min, zoom.max, padding);
  const plain = viewFor(around);
  const covered = cards.some((card) => {
    const left = card.x * plain.zoom + plain.x;
    const top = card.y * plain.zoom + plain.y;
    return (
      left < minimap.x + minimap.width &&
      left + card.width * plain.zoom > minimap.x &&
      top < minimap.y + minimap.height &&
      top + card.height * plain.zoom > minimap.y
    );
  });
  if (!covered) return around;
  const above: Padding = {
    x: around,
    top: around,
    bottom: `${Math.ceil(canvas.height - minimap.y + MINIMAP_GAP)}px`,
  };
  const beside: Padding = {
    y: around,
    left: around,
    right: `${Math.ceil(canvas.width - minimap.x + MINIMAP_GAP)}px`,
  };
  return viewFor(above).zoom >= viewFor(beside).zoom ? above : beside;
}

/** Where the minimap stands on the canvas as drawn; null when it is hidden or not there. */
function minimapBox(canvas: HTMLElement | null): Box | null {
  const box = canvas?.querySelector(".react-flow__minimap")?.getBoundingClientRect();
  if (!canvas || !box?.width || !box.height) return null;
  const origin = canvas.getBoundingClientRect();
  return { x: box.x - origin.x, y: box.y - origin.y, width: box.width, height: box.height };
}

function currentPadding(state: ReactFlowState, around: number): Padding {
  const cards: Box[] = [];
  for (const node of state.nodeLookup.values()) {
    const { width, height } = node.measured;
    if (node.hidden || !width || !height) continue;
    cards.push({ ...node.internals.positionAbsolute, width, height });
  }
  return cornerFitPadding(
    cards,
    state,
    minimapBox(state.domNode),
    { min: state.minZoom, max: state.maxZoom },
    around,
  );
}

/**
 * Options for a fit that keeps every card clear of the minimap.
 *
 * The padding is a getter: the first fit runs inside React Flow, the moment it has measured the
 * cards, and only then is there anything to work it out from. React Flow reads it at each fit.
 */
export function useCornerFitOptions() {
  const store = useStoreApi();
  return useCallback(
    (around: number, options: Omit<FitViewOptions, "padding"> = {}): FitViewOptions => ({
      ...options,
      get padding() {
        return currentPadding(store.getState(), around);
      },
    }),
    [store],
  );
}
