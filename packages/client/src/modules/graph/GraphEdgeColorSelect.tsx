import { GRAPH_EDGE_COLORS, type GraphEdgeColor } from "../../shared";
import {
  GraphEdgeAppearanceSelect,
  type GraphEdgeAppearanceSelectProps,
} from "./GraphEdgeAppearanceSelect";
import "./GraphEdgeColorSelect.css";

export type GraphEdgeColorSelectProps = GraphEdgeAppearanceSelectProps<GraphEdgeColor>;

/** Compact shared edge-color field for every graph relationship editor. */
export function GraphEdgeColorSelect(props: GraphEdgeColorSelectProps) {
  return (
    <GraphEdgeAppearanceSelect
      {...props}
      className="graph-edge-color-select"
      values={GRAPH_EDGE_COLORS}
      swatch={(color) => (
        <span className="graph-edge-color-swatch" data-edge-color={color} aria-hidden="true" />
      )}
    />
  );
}
