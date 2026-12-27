import type { Edge } from "@xyflow/react";
import { useMemo } from "react";
import { useI18n } from "../../../i18n";
import type { FigureNode, MapScale } from "../model";
import type { PlaceFlowNode } from "./PlaceNode";
import {
  createMeasurementPoints,
  createMeasurePointNodes,
  MEASURE_POINT_PREFIX,
} from "./placeCanvasModel";
import { type MeasureEndpoint, scaleForPoints } from "./placeLevels";
import { mapDistance } from "./placeMap";
import { createPlaceMeasurementEdges } from "./placeMeasurementGraph";

/** The lines a measurement draws between places and free points, and the points themselves. */
export function useMeasuredStretches({
  measuring,
  selection,
  points,
  nearest,
  places,
  drawn,
  maps,
  levelScale,
}: {
  measuring: boolean;
  selection: string[];
  /** Free points; point n is the node `measure-point:n`. */
  points: readonly { x: number; y: number }[];
  /** The nearest lines per place too, not only the picked stretch. */
  nearest: boolean;
  /** Every place of the world. */
  places: readonly FigureNode[];
  /** The cards and pins on the canvas. */
  drawn: PlaceFlowNode[];
  /** The maps laid out on the open level. */
  maps: FigureNode[];
  levelScale: MapScale | undefined;
}) {
  const { t, locale } = useI18n();
  const measurePointNodes = useMemo(
    () => (measuring ? (createMeasurePointNodes(points) as PlaceFlowNode[]) : []),
    [measuring, points],
  );
  const measurable = useMemo(
    () => [
      ...createMeasurementPoints(drawn, maps),
      ...points.map((point, index) => ({
        id: `${MEASURE_POINT_PREFIX}${index}`,
        name: t("measurePointName"),
        mapX: point.x,
        mapY: point.y,
        free: true,
      })),
    ],
    [drawn, maps, points, t],
  );

  const edges = useMemo<Edge[]>(() => {
    if (!measuring) return [];
    const endpoint = (id: string): MeasureEndpoint | undefined => {
      if (id.startsWith(MEASURE_POINT_PREFIX)) {
        const point = points[Number(id.slice(MEASURE_POINT_PREFIX.length))];
        return point ? { point } : undefined;
      }
      const place = places.find((node) => node.id === id);
      return place ? { place } : undefined;
    };
    return createPlaceMeasurementEdges({
      points: measurable,
      selection,
      nearest,
      scaleFor: (from, to) => {
        const first = endpoint(from);
        const second = endpoint(to);
        // Two ends on the same laid-out map are read in that map's own
        // units; anything else in the units of the level they are on.
        return first && second
          ? scaleForPoints(places, maps, first, second, levelScale)
          : levelScale;
      },
      t,
      locale,
    });
  }, [measuring, measurable, selection, nearest, points, places, maps, levelScale, t, locale]);

  // The stretch between the two picked ends, in flow units, for a scale taken from it.
  const targetedLength = useMemo(() => {
    if (selection.length !== 2) return undefined;
    const [from, to] = selection.map((id) => measurable.find((point) => point.id === id));
    return from && to ? mapDistance(from, to) : undefined;
  }, [selection, measurable]);

  return { measurePointNodes, edges, targetedLength };
}
