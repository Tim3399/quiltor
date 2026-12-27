import { type Edge, getViewportForBounds, type ReactFlowInstance } from "@xyflow/react";
import { type RefObject, useEffect, useRef } from "react";
import type { PlaceMapFlowNode } from "./PlaceMapNode";
import type { PlaceFlowNode } from "./PlaceNode";

/** How long the camera travels: the medium motion of the design, none where less is asked for. */
function travelTime(): number {
  if (typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches)
    return 0;
  const token = getComputedStyle(document.documentElement)
    .getPropertyValue("--motion-medium")
    .trim();
  const milliseconds = Number.parseFloat(token) * (token.endsWith("ms") ? 1 : 1000);
  return Number.isFinite(milliseconds) ? milliseconds : 300;
}

/** Moves the view to a map the author has just laid out, once for each request. */
export function useMapReveal({
  request,
  maps,
  surface,
  minZoom,
  flow,
}: {
  request: { id: string; sequence: number } | undefined;
  maps: PlaceMapFlowNode[];
  surface: { width: number; height: number } | null;
  minZoom: number | undefined;
  flow: RefObject<ReactFlowInstance<PlaceFlowNode, Edge> | null>;
}) {
  const revealed = useRef<typeof request>(undefined);
  useEffect(() => {
    if (!request || revealed.current === request || !surface) return;
    const map = maps.find((node) => node.id === request.id);
    if (!map?.width || !map.height || !flow.current) return;
    const { width, height } = map;
    // Wait until the map and the inspector's new canvas width have landed. The
    // map already has its real size; only the camera travels to reveal it.
    const settle = window.setTimeout(() => {
      revealed.current = request;
      // fitBounds uses the canvas-wide maxZoom and has no per-call cap. The
      // public projection helper lets this one reveal stop at natural size.
      const viewport = getViewportForBounds(
        { ...map.position, width, height },
        surface.width,
        surface.height,
        minZoom ?? 0.08,
        1,
        0.18,
      );
      void flow.current?.setViewport(viewport, { duration: travelTime() });
    }, 60);
    return () => window.clearTimeout(settle);
  }, [request, maps, minZoom, surface, flow]);
}
