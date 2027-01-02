import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { Edge } from "@xyflow/react";
import type { MouseEvent as ReactMouseEvent, ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../../i18n";
import { createBoardZoom } from "../boardZoom";
import { FigureCanvas } from "./FigureCanvas";
import type { FigureFlowNode } from "./FigureNode";
import type { FigureCanvasController } from "./useFigureCanvas";

/** What the last render handed to React Flow, for the test of its identity. */
const handed = vi.hoisted(() => ({ last: {} as Record<string, unknown> }));

vi.mock("../StoryGraphCanvas", () => ({
  StoryGraphCanvas: ({
    nodes,
    edges,
    flowProps,
    minimapProps,
    flowChildren,
    children,
  }: {
    nodes: FigureFlowNode[];
    edges: Edge[];
    flowProps: {
      onNodeContextMenu?: (event: ReactMouseEvent<HTMLElement>, node: FigureFlowNode) => void;
      onEdgeClick?: (event: ReactMouseEvent<HTMLElement>, edge: Edge) => void;
      onNodeClick?: unknown;
      connectionLineType?: string;
      defaultEdgeOptions?: { type?: string };
      nodeTypes?: unknown;
      edgeTypes?: unknown;
    };
    minimapProps?: { nodeColor?: unknown; nodeComponent?: unknown };
    flowChildren?: ReactNode;
    children?: ReactNode;
  }) => {
    handed.last = {
      nodeTypes: flowProps.nodeTypes,
      edgeTypes: flowProps.edgeTypes,
      defaultEdgeOptions: flowProps.defaultEdgeOptions,
      onEdgeClick: flowProps.onEdgeClick,
      onNodeClick: flowProps.onNodeClick,
      onNodeContextMenu: flowProps.onNodeContextMenu,
      minimapNodeColor: minimapProps?.nodeColor,
      minimapNodeComponent: minimapProps?.nodeComponent,
    };
    return (
      <div
        className="flow-area"
        data-testid="figure-flow-contract"
        data-connection-line-type={flowProps.connectionLineType}
        data-default-edge-type={flowProps.defaultEdgeOptions?.type}
      >
        {nodes.map((node) => (
          // biome-ignore lint/a11y/useSemanticElements: React Flow exposes its focusable node wrapper as a div with button semantics.
          <div
            className="react-flow__node"
            data-id={node.id}
            key={node.id}
            role="button"
            tabIndex={0}
            onContextMenu={(event) => flowProps.onNodeContextMenu?.(event, node)}
          >
            {node.id}
          </div>
        ))}
        {edges.map((edge) => (
          <button
            type="button"
            key={edge.id}
            onClick={(event) => flowProps.onEdgeClick?.(event, edge)}
          >
            Edge {edge.id}
          </button>
        ))}
        {flowChildren}
        {children}
      </div>
    );
  },
}));

const node: FigureFlowNode = {
  id: "ada",
  type: "story",
  position: { x: 0, y: 0 },
  data: {
    figure: { id: "ada", x: 0, y: 0, name: "Ada", type: "person" },
    deceased: false,
    guests: [],
  },
};

function controller(edges: Edge[] = []): FigureCanvasController {
  return {
    nodes: [node],
    edges,
    plan: undefined,
    planWaiting: false,
    selectedEdgeId: null,
    zoomTier: "detail",
    nodeZoom: createBoardZoom(),
    fitViewOptions: { padding: 0.1 },
    snapToGrid: true,
    gridOverride: false,
    setSnapToGrid: vi.fn(),
    addNode: vi.fn(),
    alignAllNodes: vi.fn(),
    centerOnNode: vi.fn(),
    shiftViewport: vi.fn(),
    onConnect: vi.fn(),
    onInit: vi.fn(),
    onMove: vi.fn(),
    onNodesChange: vi.fn(),
    onNodeClick: vi.fn(),
    onNodeKey: vi.fn(),
    onNodeDragStop: vi.fn(),
    onSelectionEnd: vi.fn(),
  };
}

function renderCanvas(
  onOpenNodeMenu = vi.fn(),
  canvasController = controller(),
  onSelectEdge = vi.fn(),
) {
  render(
    <I18nProvider>
      <section className="figure-workspace">
        <FigureCanvas
          controller={canvasController}
          connecting={false}
          playing={false}
          onCancelConnecting={vi.fn()}
          onSelectEdge={onSelectEdge}
          onOpenNodeMenu={onOpenNodeMenu}
          onClearSelection={vi.fn()}
        />
      </section>
    </I18nProvider>,
  );
  const trigger = screen.getByRole("button", { name: "ada" });
  vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
    x: 100,
    y: 60,
    left: 100,
    top: 60,
    right: 300,
    bottom: 156,
    width: 200,
    height: 96,
    toJSON: () => ({}),
  });
  return { onOpenNodeMenu, onSelectEdge, trigger };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("FigureCanvas props React Flow keeps in its store", () => {
  // Each new one makes React Flow render every edge, every card's frame or every minimap node
  // again, on every step of the zoom (T-372, T-396, F-393s6-3).
  it("stay the same objects while the zoom, the nodes and the callbacks change", () => {
    const board = (zoomTier: FigureCanvasController["zoomTier"]) => (
      <I18nProvider>
        <FigureCanvas
          controller={{ ...controller(), zoomTier }}
          connecting={false}
          playing={false}
          onCancelConnecting={vi.fn()}
          onSelectEdge={vi.fn()}
          onOpenNodeMenu={vi.fn()}
          onClearSelection={vi.fn()}
        />
      </I18nProvider>
    );
    const { rerender } = render(board("detail"));
    const first = handed.last;
    rerender(board("compact"));

    expect(handed.last).not.toBe(first);
    for (const [name, value] of Object.entries(first)) {
      expect(value, name).toBeDefined();
      expect(handed.last[name], name).toBe(value);
    }
  });
});

describe("FigureCanvas node menu interactions", () => {
  it("uses orthogonal smooth-step geometry for edges and the connection preview", () => {
    renderCanvas();

    expect(screen.getByTestId("figure-flow-contract")).toHaveAttribute(
      "data-connection-line-type",
      "smoothstep",
    );
    expect(screen.getByTestId("figure-flow-contract")).toHaveAttribute(
      "data-default-edge-type",
      "smoothstep",
    );
  });

  it("selects relationship edges but ignores journey and presence projections", () => {
    const onSelectEdge = vi.fn();
    renderCanvas(
      vi.fn(),
      controller([
        { id: "bond", source: "ada", target: "bela", data: { kind: "relationship" } },
        { id: "journey:ada:0", source: "ada", target: "place", data: { kind: "journey" } },
        { id: "presence:ada", source: "ada", target: "place", data: { kind: "presence" } },
      ]),
      onSelectEdge,
    );

    fireEvent.click(screen.getByRole("button", { name: "Edge bond" }));
    fireEvent.click(screen.getByRole("button", { name: "Edge journey:ada:0" }));
    fireEvent.click(screen.getByRole("button", { name: "Edge presence:ada" }));

    expect(onSelectEdge).toHaveBeenCalledTimes(1);
    expect(onSelectEdge).toHaveBeenCalledWith("bond");
  });

  it("opens the focused node from ContextMenu and Shift+F10 at its visual center", () => {
    const { onOpenNodeMenu, trigger } = renderCanvas();
    trigger.focus();

    fireEvent.keyDown(trigger, { key: "ContextMenu" });
    fireEvent.keyDown(trigger, { key: "F10", shiftKey: true });

    expect(onOpenNodeMenu).toHaveBeenNthCalledWith(1, node, 200, 108, trigger);
    expect(onOpenNodeMenu).toHaveBeenNthCalledWith(2, node, 200, 108, trigger);
  });

  it("falls back to node geometry for a keyboard-generated contextmenu event", () => {
    const { onOpenNodeMenu, trigger } = renderCanvas();
    fireEvent.contextMenu(trigger, { clientX: 0, clientY: 0 });
    expect(onOpenNodeMenu).toHaveBeenCalledWith(node, 200, 108, trigger);
  });

  it("offers touch long-press without firing after a drag gesture", () => {
    vi.useFakeTimers();
    const { onOpenNodeMenu, trigger } = renderCanvas();

    fireEvent.pointerDown(trigger, { pointerType: "touch", clientX: 140, clientY: 90 });
    vi.advanceTimersByTime(550);
    expect(onOpenNodeMenu).toHaveBeenCalledWith(node, 140, 90, trigger);

    onOpenNodeMenu.mockClear();
    fireEvent.pointerDown(trigger, { pointerType: "touch", clientX: 140, clientY: 90 });
    fireEvent.pointerMove(trigger, { pointerType: "touch", clientX: 160, clientY: 110 });
    vi.advanceTimersByTime(600);
    expect(onOpenNodeMenu).not.toHaveBeenCalled();
  });
});
