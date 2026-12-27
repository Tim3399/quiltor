import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../../i18n";
import type { FigureState } from "../model";
import { PlacesWorkspace } from "./PlacesWorkspace";

// A drag in progress, driven the way React Flow drives it: drag start, then position
// changes through onNodesChange, which applyNodeChanges applies to the list it is given.
// PlacesWorkspace.test.tsx keeps its own lighter mock; this one only needs these paths.

type MockNode = {
  id: string;
  position: { x: number; y: number };
  selected?: boolean;
  measured?: { width: number; height: number };
};
type PositionChange = {
  type: "position";
  id: string;
  position?: { x: number; y: number };
  dragging?: boolean;
};
type SelectChange = { type: "select"; id: string; selected: boolean };
type FlowProps = {
  onInit: (instance: {
    getZoom: () => number;
    screenToFlowPosition: (point: { x: number; y: number }) => { x: number; y: number };
    fitView: () => Promise<boolean>;
  }) => void;
  nodes: MockNode[];
  onNodeDragStart: (event: MouseEvent, node: MockNode) => void;
  onNodesChange: (changes: (PositionChange | SelectChange)[]) => void;
  onNodeDragStop: (event: MouseEvent, node: MockNode, dragged?: MockNode[]) => void;
};

const flow = vi.hoisted(() => ({ props: null as FlowProps | null }));

vi.mock("./PlaceMapChromeOverlay", () => ({ PlaceMapChromeOverlay: () => null }));
vi.mock("@xyflow/react", () => ({
  ReactFlowProvider: ({ children }: { children: ReactNode }) => children,
  ReactFlow: (props: FlowProps) => {
    flow.props = props;
    return (
      <div data-testid="flow">
        {props.nodes.map((node) => (
          <span key={node.id} data-testid={`node-${node.id}`}>
            {node.position.x}
          </span>
        ))}
      </div>
    );
  },
  Background: () => null,
  Controls: () => null,
  Handle: () => null,
  MiniMap: () => null,
  BackgroundVariant: { Lines: "lines" },
  Position: { Bottom: "bottom", Top: "top" },
  applyNodeChanges: (changes: PositionChange[], nodes: MockNode[]) =>
    nodes.map((node) => {
      const change = changes.find(
        (item) => item.type === "position" && item.id === node.id && item.position,
      );
      return change?.position ? { ...node, position: change.position } : node;
    }),
  useUpdateNodeInternals: () => vi.fn(),
}));

afterEach(cleanup);

function props(): FlowProps {
  if (!flow.props) throw new Error("ReactFlow was not rendered");
  return flow.props;
}

function places(ids: string[]): FigureState {
  return {
    nodes: ids.map((id, index) => ({
      id,
      x: index * 100,
      y: 0,
      mapX: index * 100,
      mapY: 0,
      name: id.toUpperCase(),
      type: "ort" as const,
    })),
    edges: [],
  };
}

function content(state: FigureState, onChange: (next: FigureState) => void = vi.fn()) {
  return (
    <I18nProvider>
      <PlacesWorkspace state={state} onChange={onChange} onOpen={vi.fn()} />
    </I18nProvider>
  );
}

function move(id: string, x: number) {
  act(() =>
    props().onNodesChange([{ type: "position", id, position: { x, y: 0 }, dragging: true }]),
  );
}

const pointer = { clientX: 10, clientY: 10 } as unknown as MouseEvent;

describe("PlacesWorkspace drag", () => {
  it("ends the preview and the drag when the dragged place vanishes", () => {
    const view = render(content(places(["a", "b"])));
    const dragged = props().nodes.find((node) => node.id === "a");
    if (!dragged) throw new Error("place a missing");
    act(() => props().onNodeDragStart(pointer, dragged));
    expect(document.querySelector(".place-drag-preview")).not.toBeNull();
    move("a", 50);
    expect(screen.getByTestId("node-a")).toHaveTextContent(/^50$/);

    view.rerender(content(places(["b"])));
    expect(document.querySelector(".place-drag-preview")).toBeNull();
    expect(screen.queryByTestId("node-a")).toBeNull();

    // Back by redo: the session was cancelled, so its position changes are dropped.
    view.rerender(content(places(["a", "b"])));
    move("a", 70);
    expect(screen.getByTestId("node-a")).toHaveTextContent(/^0$/);
  });

  it("builds a second position change before any render on the first", () => {
    render(content(places(["a", "b"])));
    act(() => {
      props().onNodesChange([
        { type: "position", id: "a", position: { x: 20, y: 0 }, dragging: true },
      ]);
      props().onNodesChange([
        { type: "position", id: "b", position: { x: 500, y: 0 }, dragging: true },
      ]);
    });
    expect(screen.getByTestId("node-a")).toHaveTextContent(/^20$/);
    expect(screen.getByTestId("node-b")).toHaveTextContent(/^500$/);
  });
});

describe("places that come to rest (T-698)", () => {
  const stored = (onChange: ReturnType<typeof vi.fn>) =>
    (onChange.mock.calls[0][0] as FigureState).nodes.map(({ id, mapX, mapY }) => [id, mapX, mapY]);
  const step = (id: string, x: number) =>
    props().onNodesChange([{ type: "position", id, position: { x, y: 0 }, dragging: false }]);

  it("are stored in one change once the arrow key is let go", () => {
    const onChange = vi.fn();
    render(content(places(["a", "b"]), onChange));
    act(() => {
      for (const x of [20, 40]) {
        fireEvent.keyDown(window, { key: "ArrowRight", repeat: x > 20 });
        step("a", x);
        step("b", 100 + x);
      }
    });
    expect(onChange).not.toHaveBeenCalled();
    act(() => void fireEvent.keyUp(window, { key: "ArrowRight" }));
    expect(onChange).toHaveBeenCalledOnce();
    expect(stored(onChange)).toEqual([
      ["a", 40, 0],
      ["b", 140, 0],
    ]);
  });

  // React Flow names the place under the pointer, or the first one where the frame was dragged.
  it.each([
    ["one of them at its edge", "b", 135],
    ["their common frame between them", "a", 115],
  ])("are stored as they are drawn for a dragged selection, held by %s", (_, held, clientX) => {
    const onChange = vi.fn();
    render(content(places(["a", "b"]), onChange));
    act(() => {
      props().onInit({
        getZoom: () => 1,
        screenToFlowPosition: (point) => point,
        fitView: async () => true,
      });
      const at = (id: string, x: number) => ({
        id,
        position: { x, y: 0 },
        measured: { width: 80, height: 40 },
      });
      const dragged = [at("a", 30), at("b", 130)];
      const node = dragged.find(({ id }) => id === held) ?? dragged[0];
      props().onNodeDragStop({ clientX, clientY: 5 } as MouseEvent, node, dragged);
    });
    expect(onChange).toHaveBeenCalledOnce();
    expect(stored(onChange)).toEqual([
      ["a", 30, 0],
      ["b", 130, 0],
    ]);
  });

  it("are no change where a place comes back to where it was", () => {
    const onChange = vi.fn();
    render(content(places(["a", "b"]), onChange));
    act(() => step("a", 40));
    act(() => {
      const event = { clientX: Number.NaN, clientY: Number.NaN } as MouseEvent;
      const node = { id: "a", position: { x: 0, y: 0 } };
      props().onNodeDragStop(event, node, [node]);
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByTestId("node-a")).toHaveTextContent(/^0$/);
  });

  it("leave an opened-out map and a pin on it where they are under the arrow keys", () => {
    const onChange = vi.fn();
    const state = places(["map", "pin"]);
    const [map, pin] = state.nodes;
    const mapped: FigureState = {
      ...state,
      nodes: [
        { ...map, mapImageId: "image", mapExpanded: true, mapWidth: 480, mapHeight: 480 },
        { ...pin, parentPlaceId: "map", mapU: 0.5, mapV: 0.5, placeDisplay: "pin" },
      ],
    };
    render(content(mapped, onChange));
    const shown = (id: string) => {
      const node = props().nodes.find((candidate) => candidate.id === id);
      if (!node) throw new Error(`${id} is not drawn`);
      return node;
    };
    for (const id of ["map", "pin"]) {
      act(() => props().onNodesChange([{ type: "select", id, selected: true }]));
      const before = shown(id);
      act(() => {
        fireEvent.keyDown(window, { key: "ArrowRight" });
        step(id, before.position.x + 5);
      });
      // React Flow has moved its own copy: only a new node puts it back.
      expect(shown(id)).not.toBe(before);
      expect(shown(id)).toMatchObject({ position: before.position, selected: true });
      act(() => void fireEvent.keyUp(window, { key: "ArrowRight" }));
      act(() => props().onNodesChange([{ type: "select", id, selected: false }]));
      expect(shown(id).selected).toBe(false);
    }
    expect(onChange).not.toHaveBeenCalled();
  });
});
