import type { CoordinateExtent } from "@xyflow/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { atMapEdge } from "./placeCanvasModel";
import type { LevelRect } from "./placeLevels";

/** How long the map-edge hint stays before it goes by itself. */
const MAP_EDGE_HINT_MS = 6000;

/**
 * How far the view may go while it is held to `ground`, and the hint when a zoom runs into that
 * limit. Without a ground nothing holds the view.
 */
export function useMapBounds(ground: LevelRect | undefined) {
  const [surface, setSurface] = useState<{ width: number; height: number } | null>(null);
  /**
   * The furthest out the view may go.
   *
   * The scale at which the sheet fills the surface it is drawn on, so zooming
   * out stops where the sheet stops -- but never above life size. A sheet smaller
   * than the surface opens at life size with a margin round it (D-782); a floor
   * above that would make the first zoom gesture jump, even one that zooms out.
   * Measured from the surface rather than assumed, and re-measured when it
   * changes size, because the answer is different on a phone and on a wide window.
   */
  const minZoom = useMemo(() => {
    if (!ground || !surface) return undefined;
    if (!(ground.width > 0) || !(ground.height > 0)) return undefined;
    const fills = Math.max(surface.width / ground.width, surface.height / ground.height);
    return Number.isFinite(fills) && fills > 0 ? Math.min(fills, 1) : undefined;
  }, [ground, surface]);

  /**
   * How far the view may travel while standing inside a map.
   *
   * A map is the ground of the level it opens onto, so the sheet is the world
   * down here and there is nothing beyond its edges to go and look at. The
   * extent is the sheet exactly -- no slack, because slack is somewhere past
   * the edge to end up, and not ending up there is the whole of what this is
   * for. Nothing needs reaching out there either: the ground is not something
   * that gets dragged or resized, it is what everything else stands on.
   *
   * Only where there is a picture. A level without one is the open grid it has
   * always been, and holding a view to nothing would just be a smaller canvas.
   */
  const translateExtent = useMemo<CoordinateExtent | undefined>(
    () =>
      ground && [
        [ground.x, ground.y],
        [ground.x + ground.width, ground.y + ground.height],
      ],
    [ground],
  );

  // The hint belongs to the moment of arriving at the edge, not to the edge:
  // a view that opens on it, or rests there, has nothing new to say.
  const [edgeArrival, setEdgeArrival] = useState(false);
  const wasAtEdge = useRef(false);
  // True while the fit that frames an entered level moves the view: landing on the edge that way
  // is where the view opens, not an arrival the user made (T-572).
  const fitting = useRef(false);
  // Without a bound there is no edge: the hint is derived away rather than reset
  // from an effect, and the arrival memory starts over.
  const edgeExists = minZoom !== undefined;
  useEffect(() => {
    if (!edgeExists) wasAtEdge.current = false;
  }, [edgeExists]);
  useEffect(() => {
    if (!edgeArrival) return undefined;
    // An arrival outlives a lost bound only until the next tick, so rebinding
    // does not bring back a hint from before.
    const timer = window.setTimeout(() => setEdgeArrival(false), edgeExists ? MAP_EDGE_HINT_MS : 0);
    return () => window.clearTimeout(timer);
  }, [edgeArrival, edgeExists]);

  return {
    surface,
    setSurface,
    minZoom,
    translateExtent,
    edgeReached: edgeArrival && edgeExists,
    /** The zoom the view opens with. */
    openedAt: (zoom: number) => {
      wasAtEdge.current = atMapEdge(zoom, minZoom);
    },
    /** The zoom a gesture, or a fit, has brought the view to. */
    zoomReached: (zoom: number) => {
      const atEdge = atMapEdge(zoom, minZoom);
      if (atEdge && !wasAtEdge.current && !fitting.current) setEdgeArrival(true);
      if (!atEdge) setEdgeArrival(false);
      wasAtEdge.current = atEdge;
    },
    /** Runs a fit whose landing on the edge is no arrival. */
    whileFitting: (moveView: () => Promise<boolean> | undefined) => {
      fitting.current = true;
      void Promise.resolve(moveView()).finally(() => {
        fitting.current = false;
      });
    },
  };
}
