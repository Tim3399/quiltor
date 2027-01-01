import { type CardsAtZoom, cornerFit, type FitCard } from "../../graph";

/** Where the tiers that name a card and that draw it in full begin. */
const COMPACT = 0.34;
const DETAIL = 0.68;

type Around = NonNullable<Parameters<typeof cornerFit>[4]>;

/** The sides given up where the names would else be lost; a side held for the dock stays. */
function narrowed(around: Around): Around {
  if (typeof around !== "object") return { x: "4px", y: around };
  if (around.left === undefined) return { ...around, x: "4px" };
  return { ...around, right: "4px", ...(around.left === around.right ? { left: "4px" } : {}) };
}

/**
 * The places' fit with the size a card has at the zoom it arrives at (T-373, D-869): a place
 * card keeps a size on the screen below the detail tier, so it grows on the board as the zoom
 * falls, and a fit reckoned with the size measured before leaves it past the edge. Where the
 * cards would lose their names, it is reckoned once more with narrow sides (D-811). Where that
 * does not keep them either, the markers stand where the full cards would fit, so that every fit
 * ends in the same view and the markers stay apart. From the detail tier up the cards are the
 * measured ones, and React Flow's own fit stands.
 */
export function placesFit(
  cards: readonly FitCard[],
  canvas: { width: number; height: number },
  minZoom: number,
  around: Around,
  drawn: CardsAtZoom,
) {
  const reckoned = (padding: Around, as = drawn) =>
    cornerFit(cards, canvas, null, { min: minZoom, max: 1 }, padding, as);
  const first = reckoned(around);
  if (first.maxZoom >= DETAIL) return { padding: around, minZoom, maxZoom: 1 };
  if (first.maxZoom >= COMPACT) return first;
  const narrow = reckoned(narrowed(around));
  if (narrow.maxZoom >= COMPACT) return narrow;
  return reckoned(around, { tiers: [0], box: (card) => drawn.box(card, 1) });
}
