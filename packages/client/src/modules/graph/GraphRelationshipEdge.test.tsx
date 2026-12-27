import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, render, screen } from "@testing-library/react";
import { type Edge, type EdgeProps, Position } from "@xyflow/react";
import { type ComponentProps, Profiler, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { distanceToPolyline } from "../../test/routeGeometry";

const xyflow = vi.hoisted(() => {
  const listeners = new Set<(state: { transform: [number, number, number] }) => void>();
  const state = () => ({ transform: [0, 0, xyflow.zoom] as [number, number, number] });
  const xyflow = {
    baseEdge: vi.fn(),
    zoom: 1,
    listeners,
    /** Moves the viewport the way React Flow's store does: listeners, no React render. */
    setZoom(zoom: number) {
      xyflow.zoom = zoom;
      for (const listener of listeners) listener(state());
    },
    store: {
      getState: state,
      subscribe: (listener: (state: { transform: [number, number, number] }) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
  return xyflow;
});

vi.mock("@xyflow/react", async (importOriginal) => {
  const original = await importOriginal<typeof import("@xyflow/react")>();
  return {
    ...original,
    BaseEdge: (props: Record<string, unknown>) => {
      xyflow.baseEdge(props);
      return (
        <svg aria-hidden="true">
          <path data-testid="base-edge" />
        </svg>
      );
    },
    EdgeLabelRenderer: ({ children }: { children: ReactNode }) => (
      <div data-testid="edge-label-renderer">{children}</div>
    ),
    useStoreApi: () => xyflow.store,
  };
});

import { graphEdgeLabelMinZoom, sampleGraphSmoothStepPath } from "./edgeLabelPlacement";
import { GRAPH_RELATIONSHIP_EDGE_TYPE } from "./edgePresentation";
import {
  GraphRelationshipEdge,
  type GraphRelationshipFlowEdge,
  graphEdgeLabelSize,
  graphRelationshipEdgePropsEqual,
  positionGraphRelationshipEdgeLabels,
} from "./GraphRelationshipEdge";

function edgeProps(
  overrides: Partial<ComponentProps<typeof GraphRelationshipEdge>> = {},
): EdgeProps<GraphRelationshipFlowEdge> {
  return {
    id: "edge",
    source: "source",
    target: "target",
    sourceX: 0,
    sourceY: 0,
    targetX: 320,
    targetY: 0,
    sourcePosition: Position.Right,
    targetPosition: Position.Left,
    label: "führt zu",
    selected: false,
    data: {
      labelPlacement: { x: 180, y: 0 },
      labelSize: { width: 84, height: 24 },
      labelPathRatio: 0.5625,
      pathData: "M 0 0 L 320 0",
    },
    ...overrides,
  } as EdgeProps<GraphRelationshipFlowEdge>;
}

describe("GraphRelationshipEdge", () => {
  afterEach(() => {
    xyflow.zoom = 1;
  });

  it("renders its label in the foreground portal and never delegates a duplicate SVG label", () => {
    xyflow.baseEdge.mockClear();
    const { container } = render(<GraphRelationshipEdge {...edgeProps({ selected: true })} />);

    expect(screen.getByTestId("edge-label-renderer")).toBeInTheDocument();
    const label = container.querySelector<HTMLElement>(".graph-edge-label");
    expect(label).toHaveTextContent("führt zu");
    expect(label).toHaveClass("is-selected");
    expect(label).toHaveStyle({
      width: "84px",
      height: "24px",
      transform: "translate(-50%, -50%) translate(180px, 0px)",
    });
    expect(xyflow.baseEdge).toHaveBeenCalledOnce();
    expect(xyflow.baseEdge.mock.calls[0]?.[0]).not.toHaveProperty("label");
    expect(xyflow.baseEdge.mock.calls[0]?.[0]).toHaveProperty("path", "M 0 0 L 320 0");
    expect(container.querySelector(".react-flow__edge-text")).toBeNull();
  });

  it("renders semantic badges without turning meaning into a line style", () => {
    const { container } = render(
      <GraphRelationshipEdge
        {...edgeProps({
          label: "",
          data: {
            labelBadges: ["kinship", "temporal"],
            labelTitle: "Verwandtschaft · Zeitlicher Verlauf",
          },
        })}
      />,
    );

    const label = container.querySelector<HTMLElement>(".graph-edge-label");
    expect(label).toBeInTheDocument();
    expect(label).toHaveAttribute("title", "Verwandtschaft · Zeitlicher Verlauf");
    expect(label?.querySelectorAll("[data-edge-label-badge]")).toHaveLength(2);
    expect(label?.querySelector('[data-edge-label-badge="kinship"]')).toBeInTheDocument();
    expect(label?.querySelector('[data-edge-label-badge="temporal"]')).toBeInTheDocument();
    expect(graphEdgeLabelSize("", 2).width).toBeGreaterThan(graphEdgeLabelSize("", 0).width);
  });

  it("exposes an interactive edge label as a native keyboard button", () => {
    const onLabelClick = vi.fn();
    render(
      <GraphRelationshipEdge
        {...edgeProps({
          data: {
            labelTitle: "Beziehung öffnen",
            onLabelClick,
          },
        })}
      />,
    );

    screen.getByRole("button", { name: "Beziehung öffnen" }).click();
    expect(onLabelClick).toHaveBeenCalledWith("edge");
  });

  it("listens to viewport zoom only while rendering an interactive label", () => {
    const { rerender } = render(<GraphRelationshipEdge {...edgeProps()} />);

    expect(xyflow.listeners.size).toBe(0);

    rerender(
      <GraphRelationshipEdge
        {...edgeProps({
          data: {
            labelSize: { width: 84, height: 24 },
            onLabelClick: vi.fn(),
          },
        })}
      />,
    );

    // One for the size of the hit area, one for whether the label takes the pointer.
    expect(xyflow.listeners.size).toBe(2);

    rerender(<GraphRelationshipEdge {...edgeProps({ label: "", data: {} })} />);
    expect(xyflow.listeners.size).toBe(0);
  });

  it("follows a zoom step without rendering the label again", () => {
    const onRender = vi.fn();
    render(
      <Profiler id="edge" onRender={onRender}>
        <GraphRelationshipEdge
          {...edgeProps({
            label: "sucht",
            data: {
              labelPlacement: { x: 180, y: 0 },
              labelSize: { width: 44, height: 24 },
              onLabelClick: vi.fn(),
            },
          })}
        />
      </Profiler>,
    );
    onRender.mockClear();
    const hitTarget = screen.getByRole("button", { name: "sucht" });
    expect(hitTarget).toHaveStyle({ width: "44px", height: "44px" });

    // A render per step would render all labels of the board on every step of the wheel (T-372).
    for (const zoom of [0.95, 0.9, 0.8]) act(() => xyflow.setZoom(zoom));
    expect(onRender).not.toHaveBeenCalled();
    expect(hitTarget).toHaveStyle({
      width: "55px",
      height: "55px",
      minWidth: "55px",
      minHeight: "55px",
    });

    // Crossing the threshold renders once, the steps below it do not.
    act(() => xyflow.setZoom(0.7));
    expect(onRender).toHaveBeenCalledOnce();
    for (const zoom of [0.6, 0.5, 0.4]) act(() => xyflow.setZoom(zoom));
    expect(onRender).toHaveBeenCalledOnce();
  });

  it("keeps a 44px interactive hit area through graph zoom without enlarging the label card", () => {
    xyflow.zoom = 0.8;
    render(
      <GraphRelationshipEdge
        {...edgeProps({
          label: "sucht",
          data: {
            labelPlacement: { x: 180, y: 0 },
            labelSize: { width: 44, height: 24 },
            onLabelClick: vi.fn(),
          },
        })}
      />,
    );

    const hitTarget = screen.getByRole("button", { name: "sucht" });
    const labelCard = hitTarget.querySelector<HTMLElement>(".graph-edge-label__card");
    expect(hitTarget).toHaveStyle({
      width: "55px",
      height: "55px",
      minWidth: "55px",
      minHeight: "55px",
    });
    expect(hitTarget).toHaveAttribute("data-label-overflow", "visible");
    expect(labelCard).toHaveStyle({ width: "44px", height: "24px" });
  });

  // The placement keeps room for the target down to this zoom, edgeLabelPlacement.test.ts holds it.
  const threshold = graphEdgeLabelMinZoom(44);

  it.each([0.4, 0.55, threshold - 0.001])(
    "gives up only the pointer target at zoom %s, where it would reach into a card",
    (zoom) => {
      const onLabelClick = vi.fn();
      render(
        <GraphRelationshipEdge
          {...edgeProps({
            label: "sucht",
            data: {
              labelPlacement: { x: 180, y: 0 },
              labelSize: { width: 44, height: 24 },
              onLabelClick,
            },
          })}
        />,
      );
      const label = screen.getByRole("button", { name: "sucht" });
      expect(label).toHaveClass("is-interactive");
      label.focus();

      act(() => xyflow.setZoom(zoom));

      // The class carries the pointer events, the size is the visible card's.
      expect(label).not.toHaveClass("is-interactive");
      expect(label).toHaveStyle({
        width: "44px",
        height: "24px",
        minWidth: "44px",
        minHeight: "24px",
      });
      // The same button: still focused, still a tab stop, still opens the relationship.
      expect(screen.getByRole("button", { name: "sucht" })).toBe(label);
      expect(label).toHaveFocus();
      expect(label.tabIndex).toBe(0);
      label.click();
      expect(onLabelClick).toHaveBeenCalledExactlyOnceWith("edge");

      act(() => xyflow.setZoom(threshold));

      expect(label).toHaveClass("is-interactive");
      expect(Number.parseFloat(label.style.height)).toBeCloseTo(60, 6);
      expect(label).toHaveFocus();
    },
  );

  it("renders without a pointer target when it first appears below the threshold", () => {
    xyflow.zoom = 0.55;
    render(<GraphRelationshipEdge {...edgeProps({ data: { onLabelClick: vi.fn() } })} />);
    const label = screen.getByRole("button", { name: "führt zu" });
    expect(label).not.toHaveClass("is-interactive");
    expect(label).toHaveStyle({ height: "24px" });
  });

  it("keeps the shared label portal above selected nodes and the connection preview", () => {
    const css = readFileSync(
      join(process.cwd(), "packages/client/src/modules/graph/GraphRelationshipEdge.css"),
      "utf8",
    );
    const tokens = readFileSync(
      join(process.cwd(), "packages/client/src/design/tokens.css"),
      "utf8",
    );
    const rendererRule = css.match(
      /\.graph-edge-surface\s+\.react-flow__edgelabel-renderer\s*\{(?<body>[^}]*)\}/s,
    );
    const token = rendererRule?.groups?.body.match(/z-index:\s*var\((?<name>--[a-z0-9-]+)\)/)
      ?.groups?.name;
    const tokenValue = token
      ? tokens.match(new RegExp(`${token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:\\s*(\\d+)`))?.[1]
      : undefined;

    expect(rendererRule).not.toBeNull();
    expect(token).toBe("--z-graph-edge-label");
    expect(Number(tokenValue)).toBeGreaterThan(1001);
    expect(css).toMatch(/\.graph-edge-label\s*\{[^}]*position:\s*absolute/s);
    expect(css).not.toContain(".ui-button");
  });

  it("projects all relationship labels through one collision pass before rendering", () => {
    const nodes = [
      { id: "source", position: { x: 0, y: 0 }, measured: { width: 200, height: 96 } },
      { id: "target", position: { x: 520, y: 0 }, measured: { width: 200, height: 96 } },
      { id: "obstacle", position: { x: 300, y: 16 }, measured: { width: 120, height: 64 } },
    ];
    const edges: Edge[] = [
      {
        id: "parallel-b",
        source: "source",
        target: "target",
        type: GRAPH_RELATIONSHIP_EDGE_TYPE,
        label: "kennt",
      },
      {
        id: "parallel-a",
        source: "source",
        target: "target",
        type: GRAPH_RELATIONSHIP_EDGE_TYPE,
        label: "folgt",
      },
    ];

    const positioned = positionGraphRelationshipEdgeLabels(nodes, edges);
    const placements = positioned.map((edge) => edge.data?.labelPlacement);

    expect(placements.every(Boolean)).toBe(true);
    expect(placements[0]).not.toEqual(placements[1]);
    expect(positioned.every((edge) => edge.data?.labelCollisionFallback === false)).toBe(true);
    for (const edge of positioned) {
      const placement = edge.data?.labelPlacement;
      const pathData = edge.data?.pathData;
      expect(placement).toBeDefined();
      expect(pathData).toBeTypeOf("string");
      expect(edge.data?.labelPathRatio).toBeGreaterThanOrEqual(0);
      expect(edge.data?.labelPathRatio).toBeLessThanOrEqual(1);
      expect(
        distanceToPolyline(
          placement as { x: number; y: number },
          sampleGraphSmoothStepPath(pathData as string),
        ),
      ).toBeLessThanOrEqual(0.001);
    }
  });

  it("places an icon-only semantic label on its rendered edge path", () => {
    const nodes = [
      { id: "source", position: { x: 0, y: 0 }, measured: { width: 200, height: 96 } },
      { id: "target", position: { x: 520, y: 0 }, measured: { width: 200, height: 96 } },
    ];
    const edge: Edge = {
      id: "kinship",
      source: "source",
      target: "target",
      type: GRAPH_RELATIONSHIP_EDGE_TYPE,
      data: { labelBadges: ["kinship"] },
    };

    const positioned = positionGraphRelationshipEdgeLabels(nodes, [edge])[0];
    const placement = positioned.data?.labelPlacement;
    const pathData = positioned.data?.pathData;

    expect(placement).toBeDefined();
    expect(pathData).toBeTypeOf("string");
    expect(
      distanceToPolyline(
        placement as { x: number; y: number },
        sampleGraphSmoothStepPath(pathData as string),
      ),
    ).toBeLessThanOrEqual(0.001);
  });

  it("includes visible guest overflow in card obstacles", () => {
    const baseNodes = [
      {
        id: "source",
        position: { x: 0, y: 72 },
        measured: { width: 200, height: 96 },
        data: {},
      },
      {
        id: "target",
        position: { x: 520, y: 72 },
        measured: { width: 200, height: 96 },
        data: {},
      },
      {
        id: "place",
        position: { x: 300, y: 0 },
        measured: { width: 120, height: 96 },
        data: {},
      },
    ];
    const edge: Edge = {
      id: "presence-overflow",
      source: "source",
      target: "target",
      type: GRAPH_RELATIONSHIP_EDGE_TYPE,
      label: "kennt",
    };
    const withoutGuests = positionGraphRelationshipEdgeLabels(baseNodes, [edge])[0];
    const withGuests = positionGraphRelationshipEdgeLabels(
      baseNodes.map((node) =>
        node.id === "place" ? { ...node, data: { guests: [{ id: "guest" }] } } : node,
      ),
      [edge],
    )[0];

    expect(withoutGuests.data?.labelPlacement).toEqual({ x: 360, y: 120 });
    expect(withGuests.data?.labelPlacement).not.toEqual(withoutGuests.data?.labelPlacement);
    expect(withGuests.data?.labelCollisionFallback).toBe(false);
  });

  it("treats a Storyboard group as a container and avoids only its visible header", () => {
    const nodes = [
      {
        id: "source",
        position: { x: 0, y: 200 },
        measured: { width: 200, height: 96 },
        data: { item: { kind: "note" } },
      },
      {
        id: "target",
        position: { x: 520, y: 200 },
        measured: { width: 200, height: 96 },
        data: { item: { kind: "note" } },
      },
      {
        id: "group",
        position: { x: 300, y: 0 },
        measured: { width: 200, height: 360 },
        data: { item: { kind: "group" } },
      },
    ];
    const edge: Edge = {
      id: "inside-group",
      source: "source",
      target: "target",
      type: GRAPH_RELATIONSHIP_EDGE_TYPE,
      label: "innerhalb",
    };

    const positioned = positionGraphRelationshipEdgeLabels(nodes, [edge])[0];

    expect(positioned.data?.labelPlacement).toEqual({ x: 360, y: 248 });
    expect(positioned.data?.labelCollisionFallback).toBe(false);
  });

  it("draws again for whatever it shows, and for its ends only where no label is placed (T-393)", () => {
    const placed = edgeProps({
      data: { pathData: "M0 0L320 0", labelPlacement: { x: 160, y: 0 } },
    });
    const ends = [
      { sourceX: 8 },
      { sourceY: 8 },
      { targetX: 8 },
      { targetY: 8 },
      { sourcePosition: Position.Top },
      { targetPosition: Position.Top },
    ];
    for (const moved of ends) {
      const name = Object.keys(moved)[0];
      expect(graphRelationshipEdgePropsEqual(placed, { ...placed, ...moved }), name).toBe(true);
      const free = { ...placed, data: undefined };
      expect(graphRelationshipEdgePropsEqual(free, { ...free, ...moved }), name).toBe(false);
    }
    for (const shown of [
      { id: "other" },
      { data: { ...placed.data } },
      { selected: true },
      { label: "kennt" },
      { style: { stroke: "red" } },
      { labelStyle: { fill: "red" } },
      { labelBgStyle: { fill: "red" } },
      { markerStart: "url(#a)" },
      { markerEnd: "url(#a)" },
      { interactionWidth: 44 },
    ]) {
      const name = Object.keys(shown)[0];
      expect(graphRelationshipEdgePropsEqual(placed, { ...placed, ...shown }), name).toBe(false);
    }
  });

  it("is the shared label renderer and placement owner for Figures and Storyboard", () => {
    const figures = readFileSync(
      join(process.cwd(), "packages/client/src/modules/story-world/figures/FigureCanvas.tsx"),
      "utf8",
    );
    const storyboard = readFileSync(
      join(process.cwd(), "packages/client/src/modules/storyboard/StoryboardWorkspace.tsx"),
      "utf8",
    );

    expect(figures).toContain("positionGraphRelationshipEdgeLabels(nodes, edges");
    expect(figures).toContain("edgeTypes: graphRelationshipEdgeTypes");
    expect(storyboard).toContain("positionGraphRelationshipEdgeLabels(");
    expect(storyboard).toContain("edgeTypes={graphRelationshipEdgeTypes}");
  });
});
