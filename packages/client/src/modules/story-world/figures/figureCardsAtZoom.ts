import type { CardsAtZoom, CourseCard, FitCard } from "../../graph";
import { storyNodeCompactLayoutHeight, storyNodeCompactLayoutWidth } from "../StoryNodeCard";
import type { FigureCardData, FigureFlowNode } from "./FigureNode";
import { SEMANTIC_ZOOM_TIER_STARTS, semanticZoomTier } from "./relationships";

/** The card sizes of StoryGraph.css; the test beside this file holds them to it. */
const CARD = { width: 200, height: 96 };
const FAVOURITE = { width: 240, height: 112 };
/** The line of guests below a place's card. */
const GUESTS_HEIGHT = 22;
/** Screen pixels: the overview's marker, as high as a favourite's pill, and the pill's most. */
const MARKER = { mouse: 32, touch: 44 };
const PILL_MAX_WIDTH = 140;
/** Where StoryGraph.css draws the cards for fingers. */
const TOUCH = "(max-width: 640px), (pointer: coarse)";

/** The cards as the lines go round them: at their full size, whatever the zoom (T-663). */
export function figureCourseCards(
  nodes: readonly Pick<FigureFlowNode, "id" | "position" | "data">[],
): CourseCard[] {
  return nodes.map(({ id, position, data }) => ({
    id,
    rect: { ...position, ...(data.figure.important ? FAVOURITE : CARD) },
    below: data.guests.length ? GUESTS_HEIGHT : 0,
  }));
}

/** What a figure's card covers at a zoom, whatever tier it was measured in (T-684). */
export function cardsAtZoom(touch: boolean, pillWidth: (card: FitCard) => number): CardsAtZoom {
  const marker = touch ? MARKER.touch : MARKER.mouse;
  return {
    tiers: SEMANTIC_ZOOM_TIER_STARTS,
    labelled: (zoom) => semanticZoomTier(zoom) !== "overview",
    box(card, zoom) {
      const { x, y } = card;
      const important = !!(card.data as Partial<FigureCardData> | undefined)?.figure?.important;
      const tier = semanticZoomTier(zoom);
      if (tier === "detail") return { x, y, ...(important ? FAVOURITE : CARD) };
      if (tier === "compact") {
        // The values StoryGraphCanvas hands the surface (storyNodeZoomStyle).
        const width = storyNodeCompactLayoutWidth(zoom, 98);
        return { x, y, width, height: storyNodeCompactLayoutHeight(zoom, touch ? 45 : 32.5) };
      }
      // The marker keeps its size on the screen: it is scaled round the middle of its node.
      const width = important ? pillWidth(card) : marker;
      return {
        x: x + width / 2 - width / zoom / 2,
        y: y + marker / 2 - marker / zoom / 2,
        width: width / zoom,
        height: marker / zoom,
      };
    },
  };
}

/**
 * How wide a favourite's pill is: as wide as its name. In the overview React Flow has measured
 * it. In another tier a copy of the card is drawn as a pill, out of sight, for the measurement:
 * a guess would give another view than the next press of the fit button, which knows the width.
 */
function drawnPillWidth(node: HTMLElement | undefined, card: FitCard, marker: number): number {
  if (card.height === marker) return card.width;
  const drawn = node?.querySelector<HTMLElement>(".story-node");
  if (!node || !drawn) return PILL_MAX_WIDTH;
  const pill = drawn.cloneNode(true) as HTMLElement;
  pill.classList.remove("zoom-detail", "zoom-compact");
  pill.classList.add("zoom-overview");
  Object.assign(pill.style, { position: "absolute", visibility: "hidden" });
  node.append(pill);
  const width = pill.offsetWidth;
  pill.remove();
  return width || PILL_MAX_WIDTH;
}

/** The cards of the figure board on `canvas`, as the page draws them now. */
export function figureCardsAtZoom(canvas: HTMLElement | null): CardsAtZoom {
  const touch = window.matchMedia?.(TOUCH).matches ?? false;
  const widths = new Map<string | undefined, number>();
  let nodes: Map<string | undefined, HTMLElement> | undefined;
  const nodeOf = (card: FitCard) => {
    nodes ??= new Map(
      [...(canvas?.querySelectorAll<HTMLElement>(".react-flow__node") ?? [])].map((element) => [
        element.dataset.id,
        element,
      ]),
    );
    return nodes.get(card.id);
  };
  return cardsAtZoom(touch, (card) => {
    const known = widths.get(card.id);
    if (known !== undefined) return known;
    const width = drawnPillWidth(nodeOf(card), card, touch ? MARKER.touch : MARKER.mouse);
    widths.set(card.id, width);
    return width;
  });
}
