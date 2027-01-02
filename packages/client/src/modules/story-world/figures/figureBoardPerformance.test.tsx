import { act, renderHook } from "@testing-library/react";
import type { Edge, NodeProps } from "@xyflow/react";
import { ReactFlowProvider } from "@xyflow/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../../i18n";
import { GRAPH_RELATIONSHIP_EDGE_TYPE, positionGraphRelationshipEdgeLabels } from "../../graph";
import type { FigureState } from "../model";
import { useFigureEdgeLabels } from "./FigureCanvas";
import { type FigureFlowNode, storyNodePropsEqual } from "./FigureNode";
import { NO_HIDDEN_KINDS } from "./figureTypeFilter";
import { semanticZoomTier } from "./relationships";
import { useFigureCanvas } from "./useFigureCanvas";

const EMPTY: never[] = [];

function flowNode(id: string, x: number, extra: Partial<FigureFlowNode> = {}): FigureFlowNode {
  return {
    id,
    type: "story",
    position: { x, y: 0 },
    measured: { width: 200, height: 96 },
    data: {
      figure: { id, x, y: 0, name: id, type: "person" },
      deceased: false,
      guests: EMPTY,
    },
    ...extra,
  };
}

function labelled(id: string, source: string, target: string): Edge {
  return { id, source, target, type: GRAPH_RELATIONSHIP_EDGE_TYPE, label: "kennt" };
}

/** The canvas hook over a board with one figure. */
function renderFigureCanvas() {
  const state: FigureState = {
    nodes: [{ id: "a", x: 0, y: 0, name: "Ada", type: "person" }],
    edges: [],
  };
  return renderHook(
    () =>
      useFigureCanvas({
        state,
        onChange: vi.fn(),
        selected: null,
        timeline: EMPTY,
        presence: EMPTY,
        activeMomentId: null,
        journeyOverlayOpen: false,
        relationshipsVisible: true,
        hiddenKinds: NO_HIDDEN_KINDS,
        selectedEdgeId: null,
        onSelectNode: vi.fn(),
        onDeselectNode: vi.fn(),
        onSelectEdge: vi.fn(),
        onStopConnecting: vi.fn(),
        onEnsureRelationshipsVisible: vi.fn(),
        onConnectionError: vi.fn(),
      }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <I18nProvider>
          <ReactFlowProvider>{children}</ReactFlowProvider>
        </I18nProvider>
      ),
    },
  );
}

describe("figure board performance", () => {
  it("keeps the labels of edges away from the moved nodes and places only the others", () => {
    const nodes = [flowNode("a", 0), flowNode("b", 520), flowNode("c", 1040), flowNode("d", 1560)];
    const edges = [labelled("ab", "a", "b"), labelled("cd", "c", "d")];
    const settled = positionGraphRelationshipEdgeLabels(nodes, edges);

    const moved = nodes.map((node) =>
      node.id === "a" ? { ...node, position: { x: 40, y: 200 } } : node,
    );
    const next = positionGraphRelationshipEdgeLabels(moved, edges, {
      keep: { positioned: settled, movedNodeIds: new Set(["a"]) },
    });

    expect(next[1]).toBe(settled[1]);
    expect(next[0]).not.toBe(settled[0]);
    expect(next[0].data?.labelPlacement).not.toEqual(settled[0].data?.labelPlacement);
  });

  it("does not place the labels again when only selection or data of a node changes", () => {
    const edges = [labelled("ab", "a", "b")];
    const onSelectEdge = vi.fn();
    const { result, rerender } = renderHook(
      ({ nodes }) => useFigureEdgeLabels(nodes, edges, onSelectEdge),
      { initialProps: { nodes: [flowNode("a", 0), flowNode("b", 520)] } },
    );
    const first = result.current;

    rerender({ nodes: [flowNode("a", 0, { selected: true }), flowNode("b", 520)] });

    expect(result.current).toBe(first);
  });

  it("keeps unaffected labels while a card is dragged and settles all of them after", () => {
    const edges = [labelled("ab", "a", "b"), labelled("cd", "c", "d")];
    const onSelectEdge = vi.fn();
    const still = [flowNode("b", 520), flowNode("c", 1040), flowNode("d", 1560)];
    const { result, rerender } = renderHook(
      ({ nodes }) => useFigureEdgeLabels(nodes, edges, onSelectEdge),
      { initialProps: { nodes: [flowNode("a", 0), ...still] } },
    );
    const settledCd = result.current[1];

    rerender({ nodes: [flowNode("a", 60, { dragging: true }), ...still] });
    expect(result.current[1]).toBe(settledCd);

    const dropped = [flowNode("a", 60, { dragging: false }), ...still];
    rerender({ nodes: dropped });
    expect(result.current).toEqual(
      positionGraphRelationshipEdgeLabels(dropped, edges, { onLabelClick: onSelectEdge }),
    );
  });

  it("hands on the same edge where nothing about it changed in a full pass (F-393s6-1)", () => {
    const nodes = [flowNode("a", 0), flowNode("b", 520), flowNode("c", 1040), flowNode("d", 1560)];
    const onSelectEdge = vi.fn();
    const known = [labelled("ab", "a", "b"), labelled("cd", "c", "d")];
    const { result, rerender } = renderHook(
      ({ edges, shown }) => useFigureEdgeLabels(shown, edges, onSelectEdge),
      { initialProps: { edges: known, shown: nodes } },
    );
    const [ab, cd] = result.current;

    // As a journey does that is drawn once its figure is chosen.
    rerender({ edges: [...known, labelled("bc", "b", "c")], shown: nodes });
    expect(result.current).toHaveLength(3);
    expect(result.current[0]).toBe(ab);
    expect(result.current[1]).toBe(cd);

    rerender({
      edges: known,
      shown: [{ ...nodes[0], position: { x: 40, y: 200 } }, ...nodes.slice(1)],
    });
    expect(result.current[0]).not.toBe(ab);
    expect(result.current[0].data?.labelPlacement).not.toEqual(ab.data?.labelPlacement);
    expect(result.current[1]).toBe(cd);
  });

  it("does not rebuild the cards for a zoom step inside the detail tier", () => {
    const { result } = renderFigureCanvas();
    const before = result.current.nodes;

    act(() => result.current.onMove({ x: 0, y: 0, zoom: 1.25 }));

    expect(result.current.nodes).toBe(before);
  });

  it("does not rebuild the cards for a zoom step inside the overview tier", () => {
    const { result } = renderFigureCanvas();
    act(() => result.current.onMove({ x: 0, y: 0, zoom: 0.19 }));
    const before = result.current;

    act(() => result.current.onMove({ x: 0, y: 0, zoom: 0.22 }));

    // Not even the board renders: the zoom inside a tier is no React state (T-372).
    expect(result.current).toBe(before);
    expect(result.current.zoomTier).toBe("overview");
  });

  it("keeps the cards, their measured size and their selection when the zoom tier changes", () => {
    const { result } = renderFigureCanvas();
    act(() =>
      result.current.onNodesChange([
        { id: "a", type: "dimensions", dimensions: { width: 200, height: 96 } },
        { id: "a", type: "select", selected: true },
      ]),
    );
    const before = result.current.nodes;

    act(() => result.current.onMove({ x: 0, y: 0, zoom: 0.5 }));

    expect(result.current.zoomTier).toBe("compact");
    // The same nodes: one without its size makes React Flow take down its edges (T-393).
    expect(result.current.nodes).toBe(before);
    expect(before[0]).toMatchObject({ measured: { width: 200, height: 96 }, selected: true });
  });

  it("sizes the cards by the tier they show when the view opens just under a tier boundary", () => {
    const { result } = renderFigureCanvas();

    // 0.337 lies nearer to 0.34, where the compact tier begins; the view is still the overview.
    act(() =>
      result.current.onInit({ getZoom: () => 0.337 } as unknown as Parameters<
        typeof result.current.onInit
      >[0]),
    );

    expect(result.current.zoomTier).toBe("overview");
    expect(result.current.nodeZoom.current).toBe(0.337);
    expect(semanticZoomTier(result.current.nodeZoom.current)).toBe(result.current.zoomTier);
  });

  it("skips rendering a card again when only its position or drag state changes", () => {
    const node = flowNode("a", 0);
    const props = {
      id: "a",
      data: node.data,
      selected: false,
      dragging: false,
      positionAbsoluteX: 0,
      positionAbsoluteY: 0,
    } as unknown as NodeProps<FigureFlowNode>;

    expect(
      storyNodePropsEqual(props, {
        ...props,
        dragging: true,
        positionAbsoluteX: 40,
        positionAbsoluteY: 12,
      }),
    ).toBe(true);
    expect(storyNodePropsEqual(props, { ...props, selected: true })).toBe(false);
  });
});
