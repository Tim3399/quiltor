import { cornerFit, type FitCard } from "../../graph";
import type { CardsAtZoom } from "../../graph/minimapCornerFit";

/** Where the tier that draws a card as it is measured in full begins. */
const DETAIL = 0.68;

/**
 * The places' fit with the size a card has at the zoom it arrives at (T-373, D-869): a place
 * card keeps a size on the screen below the detail tier, so it grows on the board as the zoom
 * falls, and a fit reckoned with the size measured before leaves it past the edge. From the
 * detail tier up the cards are the measured ones, and React Flow's own fit stands.
 */
export function placesFit(
  cards: readonly FitCard[],
  canvas: { width: number; height: number },
  minZoom: number,
  around: Parameters<typeof cornerFit>[4],
  drawn: CardsAtZoom,
) {
  const plain = { padding: around, minZoom, maxZoom: 1 };
  const fit = cornerFit(cards, canvas, null, { min: minZoom, max: 1 }, around, drawn);
  return fit.maxZoom < DETAIL ? fit : plain;
}
