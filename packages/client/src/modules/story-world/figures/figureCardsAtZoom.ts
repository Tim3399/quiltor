import type { CardsAtZoom } from "../../graph";
import { storyNodeCompactLayoutHeight, storyNodeCompactLayoutWidth } from "../StoryNodeCard";
import type { FigureCardData } from "./FigureNode";
import { semanticZoomTier, semanticZoomTierStart } from "./relationships";

/** The card sizes of StoryGraph.css; the test beside this file holds them to it. */
const CARD = { width: 200, height: 96 };
const FAVOURITE = { width: 240, height: 112 };
/** Screen pixels: the overview's marker, and the most a favourite's pill takes. */
const MARKER = 32;
const PILL_MAX_WIDTH = 140;

/**
 * What a figure's card covers at a zoom, whatever tier it was measured in (T-684). Every canvas
 * with a minimap is a desktop one -- it steps aside on touch and below 720px -- so the touch
 * sizes are not needed here.
 */
export const figureCardsAtZoom: CardsAtZoom = {
  coarsest: semanticZoomTierStart,
  box({ x, y, data }, zoom) {
    const important = !!(data as Partial<FigureCardData> | undefined)?.figure?.important;
    const tier = semanticZoomTier(zoom);
    if (tier === "detail") return { x, y, ...(important ? FAVOURITE : CARD) };
    if (tier === "compact") {
      // The values StoryGraphCanvas hands the surface (storyNodeZoomStyle).
      const width = storyNodeCompactLayoutWidth(zoom, 98);
      return { x, y, width, height: storyNodeCompactLayoutHeight(zoom, 32.5) };
    }
    // The marker keeps its size on the screen: it is scaled round the middle of its node.
    const width = important ? PILL_MAX_WIDTH : MARKER;
    return {
      x: x + width / 2 - width / zoom / 2,
      y: y + MARKER / 2 - MARKER / zoom / 2,
      width: width / zoom,
      height: MARKER / zoom,
    };
  },
};
