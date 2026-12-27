import { GRAPH_EDGE_LINE_STYLES, type GraphEdgeLineStyle } from "./edgeLineStyle";
import {
  GraphEdgeAppearanceSelect,
  type GraphEdgeAppearanceSelectProps,
} from "./GraphEdgeAppearanceSelect";
import "./GraphEdgeLineStyleSelect.css";

export type GraphEdgeLineStyleSelectProps = GraphEdgeAppearanceSelectProps<GraphEdgeLineStyle>;

/** One shared, previewable line-style field for every editable graph edge. */
export function GraphEdgeLineStyleSelect(props: GraphEdgeLineStyleSelectProps) {
  return (
    <GraphEdgeAppearanceSelect
      {...props}
      className="graph-edge-line-style-select"
      values={GRAPH_EDGE_LINE_STYLES}
      swatch={(lineStyle) => (
        <span
          className="graph-edge-line-style-swatch"
          data-edge-line-style={lineStyle}
          aria-hidden="true"
        />
      )}
    />
  );
}
