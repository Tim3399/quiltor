import { useSyncExternalStore } from "react";

/**
 * How much of the canvas's lower edge the minimap covers, so a fit keeps what it frames out
 * from under it (T-379). The values mirror GraphViewportChrome.css: the minimap's block size
 * per width, as it stands on screen with its scale already in it, the inset it stands at and
 * the gap the other overlays keep from it.
 * Below 720px, or on a touch screen, the minimap steps aside and nothing is reserved.
 */
const MINIMAP_INSET = 14;
const MINIMAP_GAP = 10;
const STEPPED_ASIDE = "(max-width: 719px), (pointer: coarse)";
const SMALL = "(max-width: 820px)";

const hasMatchMedia = () =>
  typeof window !== "undefined" && typeof window.matchMedia === "function";

export function minimapFitReserve(
  matches: (query: string) => boolean = (query) =>
    hasMatchMedia() ? window.matchMedia(query).matches : false,
): number {
  if (matches(STEPPED_ASIDE)) return 0;
  const block = matches(SMALL) ? 105 : 150;
  return block + MINIMAP_INSET + MINIMAP_GAP;
}

function subscribe(change: () => void): () => void {
  if (!hasMatchMedia()) return () => undefined;
  const queries = [STEPPED_ASIDE, SMALL].map((query) => window.matchMedia(query));
  for (const query of queries) query.addEventListener("change", change);
  return () => {
    for (const query of queries) query.removeEventListener("change", change);
  };
}

const currentReserve = () => minimapFitReserve();

/** The reserve of the window as it is now: it follows a change of width or pointer (T-407). */
export function useMinimapFitReserve(): number {
  return useSyncExternalStore(subscribe, currentReserve, currentReserve);
}

/** The padding of a fit: `around` the canvas, and the minimap's strip at its lower edge. */
export function minimapFitPadding(reserve: number, around: number) {
  return reserve ? { x: around, top: around, bottom: `${reserve}px` as const } : around;
}
