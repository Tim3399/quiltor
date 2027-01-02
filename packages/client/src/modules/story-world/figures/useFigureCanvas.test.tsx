import { act, fireEvent, renderHook } from "@testing-library/react";
import { type Edge, type ReactFlowInstance, ReactFlowProvider } from "@xyflow/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../../i18n";
import { arrangeCards } from "../../graph";
import type { BoardPlanRequest } from "../../graph/boardPlan.worker";
import type { FigureKind, FigureNode, FigureState, TimelineMoment } from "../model";
import type { FigureFlowNode } from "./FigureNode";
import { type HiddenKinds, NO_HIDDEN_KINDS } from "./figureTypeFilter";
import { useFigureCanvas } from "./useFigureCanvas";

afterEach(() => vi.restoreAllMocks());

const NO_MOMENTS: never[] = [];

const state: FigureState = {
  nodes: [
    { id: "a", x: 0, y: 0, name: "Ada", type: "person" },
    { id: "b", x: 100, y: 0, name: "Bela", type: "person" },
  ],
  edges: [],
};

function wrapper({ children }: { children: ReactNode }) {
  return (
    <I18nProvider>
      <ReactFlowProvider>{children}</ReactFlowProvider>
    </I18nProvider>
  );
}

function setup(
  onChange: (next: FigureState) => void,
  initialProps: { shown: FigureState; selected: FigureNode | null } = {
    shown: state,
    selected: null,
  },
  onSelectNode: (id: string) => void = vi.fn(),
  moment: { timeline: TimelineMoment[]; activeMomentId: string | null } = {
    timeline: NO_MOMENTS,
    activeMomentId: null,
  },
  hiddenKinds: HiddenKinds = NO_HIDDEN_KINDS,
) {
  return renderHook(
    ({ shown, selected }) =>
      useFigureCanvas({
        state: shown,
        onChange,
        selected,
        ...moment,
        presence: NO_MOMENTS,
        journeyOverlayOpen: false,
        relationshipsVisible: true,
        hiddenKinds,
        selectedEdgeId: null,
        onSelectNode,
        onDeselectNode: vi.fn(),
        onSelectEdge: vi.fn(),
        onStopConnecting: vi.fn(),
        onEnsureRelationshipsVisible: vi.fn(),
        onConnectionError: vi.fn(),
      }),
    { wrapper, initialProps },
  );
}

const dragEnd = (id: string, x: number, y: number) =>
  ({ id, position: { x, y } }) as unknown as FigureFlowNode;

describe("useFigureCanvas", () => {
  it("frames a tidied-up board like the first view, with more room round it (T-684)", () => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((run) => {
      run(0);
      return 0;
    });
    const { result } = setup(vi.fn());
    const fitView = vi.fn();
    act(() =>
      result.current.onInit({ getZoom: () => 1, fitView } as unknown as ReactFlowInstance<
        FigureFlowNode,
        Edge
      >),
    );
    act(() => result.current.alignAllNodes());

    // No card is measured here, so both are their plain padding.
    expect(result.current.fitViewOptions.padding).toBe(0.1);
    expect(fitView).toHaveBeenCalledTimes(1);
    expect(fitView.mock.calls[0][0]).toMatchObject({ duration: 350, padding: 0.2 });
    // Worked out at the fit, not when the options are made: only then are the cards measured.
    for (const options of [result.current.fitViewOptions, fitView.mock.calls[0][0]]) {
      expect(Object.getOwnPropertyDescriptor(options, "padding")?.get).toBeTypeOf("function");
    }
  });

  it("arranges anew when a card was moved while a large board was worked out (T-663)", () => {
    const workers: {
      onmessage?: (event: { data: unknown }) => void;
      asked: BoardPlanRequest[];
    }[] = [];
    vi.stubGlobal(
      "Worker",
      class {
        asked: BoardPlanRequest[] = [];
        constructor() {
          workers.push(this);
        }
        postMessage(request: BoardPlanRequest) {
          this.asked.push(request);
        }
        terminate() {}
      },
    );
    const large: FigureState = {
      nodes: [
        { id: "a", x: 10, y: 0, name: "Ada", type: "person" },
        { id: "b", x: 480, y: 0, name: "Bela", type: "person" },
      ],
      edges: Array.from({ length: 41 }, (_, index) => ({
        id: `e${index}`,
        from: "a",
        to: "b",
        directed: true,
      })),
    };
    const onChange = vi.fn();
    const { result, rerender } = setup(onChange, { shown: large, selected: null });
    const answer = () => {
      const worker = workers.at(-1);
      const request = worker?.asked[0];
      if (request?.kind !== "arrange") throw new Error("No arranging was asked for");
      act(() => worker?.onmessage?.({ data: arrangeCards(request) }));
    };
    act(() => result.current.alignAllNodes());
    const moved = { ...large, nodes: large.nodes.map((node) => ({ ...node, y: 490 })) };
    rerender({ shown: moved, selected: null });
    answer();
    expect(onChange).not.toHaveBeenCalled();
    answer();
    expect(onChange).toHaveBeenCalledOnce();
    expect((onChange.mock.calls[0][0] as FigureState).nodes[0]).toMatchObject({ x: 0, y: 480 });
    vi.unstubAllGlobals();
  });

  describe("arranging the example world (T-716)", () => {
    async function exampleFigures() {
      const { buildExampleWorld } = await import("../../../../../../tests/world/index.mjs");
      return (buildExampleWorld("de") as { figures: FigureState }).figures;
    }

    function arranged(shown: FigureState, hiddenKinds = NO_HIDDEN_KINDS) {
      vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 0);
      const onChange = vi.fn();
      const { result } = setup(
        onChange,
        { shown, selected: null },
        undefined,
        undefined,
        hiddenKinds,
      );
      act(() => result.current.alignAllNodes());
      expect(onChange).toHaveBeenCalledTimes(1);
      const { nodes } = onChange.mock.calls[0][0] as FigureState;
      return (id: string) => {
        const node = nodes.find((candidate) => candidate.id === id);
        if (!node) throw new Error(`no node "${id}"`);
        return { x: node.x, y: node.y };
      };
    }

    it("makes no room for a map sheet, which the board does not show", async () => {
      const figures = await exampleFigures();
      const sheet = figures.nodes.find((node) => node.id === "nordhafen");
      expect(sheet?.mapImageId).toBeTruthy();
      const place = arranged(figures);

      // Bela stands where the sheet has its place, and goes to the nearest grid cell only.
      expect(place("bela")).toEqual({ x: 480, y: 768 });
      expect(place("nordhafen")).toEqual({ x: sheet?.x, y: sheet?.y });
    });

    it("leaves a pinned card where it is and lays no other card under it", async () => {
      const figures = await exampleFigures();
      const pinned = { x: 130, y: 110 };
      // Lower than Oda, whom it covers: the order from top to bottom alone would not spare it.
      const place = arranged({
        ...figures,
        nodes: figures.nodes.map((node) =>
          node.id === "salzmarkt" ? { ...node, ...pinned, pinned: true } : node,
        ),
      });

      expect(place("salzmarkt")).toEqual(pinned);
      for (const { id, mapImageId } of figures.nodes) {
        if (id === "salzmarkt" || mapImageId) continue;
        const { x, y } = place(id);
        const apart = Math.abs(x - pinned.x) >= 240 || Math.abs(y - pinned.y) >= 112;
        expect(apart, `${id} lies under the pinned card`).toBe(true);
      }
    });

    it("leaves the cards of a hidden type and lays no other card on them (T-663)", async () => {
      const figures = await exampleFigures();
      const place = arranged(figures, new Set<FigureKind>(["ort"]));
      const places = figures.nodes.filter((node) => node.type === "ort" && !node.mapImageId);
      expect(places.length).toBeGreaterThan(1);
      for (const hidden of places) {
        expect(place(hidden.id)).toEqual({ x: hidden.x, y: hidden.y });
        for (const { id, type, mapImageId } of figures.nodes) {
          if (type === "ort" || mapImageId) continue;
          const { x, y } = place(id);
          const apart = Math.abs(x - hidden.x) >= 240 || Math.abs(y - hidden.y) >= 112;
          expect(apart, `${id} lies on the hidden ${hidden.id}`).toBe(true);
        }
      }
    });

    it("is one change that leaves the state before it whole, so one undo takes it back", async () => {
      const figures = await exampleFigures();
      const before = structuredClone(figures);

      // `arranged` holds that the board reports a single change: one step of the history.
      const place = arranged(figures);
      const bela = before.nodes.find((node) => node.id === "bela");
      expect(place("bela")).not.toEqual({ x: bela?.x, y: bela?.y });
      expect(figures).toEqual(before);
    });
  });

  it("builds a second drag end on the first when both land before the next commit", () => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 0);
    const onChange = vi.fn();
    const { result } = setup(onChange);

    act(() => {
      result.current.onNodeDragStop(dragEnd("a", 10, 20));
      result.current.onNodeDragStop(dragEnd("b", 30, 40));
    });

    const last = onChange.mock.calls.at(-1)?.[0] as FigureState;
    expect(last.nodes.map(({ id, x, y }) => ({ id, x, y }))).toEqual([
      { id: "a", x: 10, y: 20 },
      { id: "b", x: 30, y: 40 },
    ]);
  });

  it.each([
    [0.676, "compact"],
    [0.336, "overview"],
  ])("shows the same tier at zoom %s after opening and after a move (T-398)", (zoom, tier) => {
    const { result } = setup(vi.fn());
    const instance = { getZoom: () => zoom } as unknown as ReactFlowInstance<FigureFlowNode, Edge>;

    act(() => result.current.onInit(instance));
    expect(result.current.zoomTier).toBe(tier);
    act(() => result.current.onMove({ x: 0, y: 0, zoom }));
    expect(result.current.zoomTier).toBe(tier);
  });

  it("saves a relationship drawn at a moment as one that begins there", () => {
    const onChange = vi.fn();
    const timeline = [{ id: "m1", title: "Sturm" }] as TimelineMoment[];
    const { result } = setup(onChange, undefined, undefined, { timeline, activeMomentId: "m1" });
    act(() =>
      result.current.onConnect({
        source: "a",
        target: "b",
        sourceHandle: "out",
        targetHandle: "in",
      }),
    );
    expect(onChange).toHaveBeenCalledOnce();
    const look = { label: "", lineStyle: "solid", relationshipKind: "general", color: "auto" };
    expect((onChange.mock.calls[0][0] as FigureState).edges).toEqual([
      {
        id: expect.any(String),
        from: "a",
        to: "b",
        fromHandle: "out",
        toHandle: "in",
        directed: true,
        ...look,
        active: false,
        versions: [{ momentId: "m1", ...look, directed: true, active: true }],
      },
    ]);
  });

  describe("the ring follows the selected figure (F-393s2-1)", () => {
    const [ada, bela] = state.nodes;
    const ringed = (nodes: FigureFlowNode[]) =>
      nodes.filter((node) => node.selected).map((node) => node.id);
    /** Ada, clicked on the board: React Flow says so, and the workspace selects her. */
    const clicked = () => {
      const hook = setup(vi.fn());
      act(() =>
        hook.result.current.onNodesChange([
          { id: "a", type: "dimensions", dimensions: { width: 200, height: 96 } },
          { id: "a", type: "select", selected: true },
        ]),
      );
      hook.rerender({ shown: state, selected: ada });
      expect(ringed(hook.result.current.nodes)).toEqual(["a"]);
      return hook;
    };

    it.each([1, 0.5, 0.2])("to one selected in a list, going to zoom %s", (zoom) => {
      const { result, rerender } = clicked();
      act(() => result.current.onMove({ x: 0, y: 0, zoom }));
      rerender({ shown: state, selected: bela });
      expect(ringed(result.current.nodes)).toEqual(["b"]);
      act(() => result.current.onMove({ x: 0, y: 0, zoom: 1.2 }));
      expect(ringed(result.current.nodes)).toEqual(["b"]);
      rerender({ shown: state, selected: null });
      expect(ringed(result.current.nodes)).toEqual([]);
    });

    it("and stays with its size when the document changes", () => {
      const { result, rerender } = clicked();
      const renamed = { ...ada, name: "Ada Lovelace" };
      rerender({ shown: { ...state, nodes: [renamed, bela] }, selected: renamed });
      expect(result.current.nodes[0].data.figure.name).toBe("Ada Lovelace");
      expect(result.current.nodes[0]).toMatchObject({
        selected: true,
        measured: { width: 200, height: 96 },
      });
    });

    it("to a figure that comes with the same change", () => {
      const { result, rerender } = clicked();
      const cleo: FigureNode = { id: "c", x: 300, y: 0, name: "Cleo", type: "person" };
      rerender({ shown: { ...state, nodes: [...state.nodes, cleo] }, selected: cleo });
      expect(ringed(result.current.nodes)).toEqual(["c"]);
    });

    it("and leaves cards selected together as they are", () => {
      const { result, rerender } = clicked();
      act(() => result.current.onNodesChange([{ id: "b", type: "select", selected: true }]));
      rerender({ shown: state, selected: bela });
      expect(ringed(result.current.nodes)).toEqual(["a", "b"]);
    });
  });

  describe("a drop chooses no figure (F-393s3-1)", () => {
    const [ada] = state.nodes;
    const ringed = (nodes: FigureFlowNode[]) =>
      nodes.filter((node) => node.selected).map((node) => node.id);
    /** React Flow selects the card under the pointer alone when its drag begins. */
    const dragBela = (selected: FigureNode | null, onSelectNode?: (id: string) => void) => {
      vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 0);
      const { result } = setup(vi.fn(), { shown: state, selected }, onSelectNode);
      act(() =>
        result.current.onNodesChange([
          { id: "a", type: "select", selected: false },
          { id: "b", type: "select", selected: true },
        ]),
      );
      return result;
    };

    it.each([
      ["the one the inspector shows", ada, ["a"]],
      ["none, where no figure is chosen", null, []],
    ])("the ring goes back to %s", (_name, selected, ring) => {
      const result = dragBela(selected);
      act(() => result.current.onNodeDragStop(dragEnd("b", 30, 40)));
      expect(ringed(result.current.nodes)).toEqual(ring);
    });

    it.each([
      ["a drag", [true, false]],
      ["one that moved its card by less than a grid step (F-706s2-1)", [false]],
    ])("the ring goes back where a second finger ends %s (F-393s4-1)", (_name, reports) => {
      const result = dragBela(ada);
      // React Flow reports the end of such a drag as a change alone.
      for (const dragging of reports)
        act(() =>
          result.current.onNodesChange([
            { id: "b", type: "position", position: { x: 30, y: 40 }, dragging },
          ]),
        );
      expect(ringed(result.current.nodes)).toEqual(["a"]);
    });

    it("the inspector goes on when the drag took its card out of several (F-393s4-1)", () => {
      // Both were chosen; pressing Ada with Command took her out before the pointer slipped.
      const onSelectNode = vi.fn();
      const result = dragBela(ada, onSelectNode);
      const dragged = [dragEnd("a", 0, 0), dragEnd("b", 100, 0)];
      act(() => result.current.onNodeDragStop(dragged[0], dragged));
      expect(onSelectNode).toHaveBeenCalledExactlyOnceWith("b");
      expect(ringed(result.current.nodes)).toEqual(["b"]);
    });

    it("the inspector goes on when the card was taken out and let go at once (F-393s5-1)", () => {
      const onSelectNode = vi.fn();
      vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 0);
      const { result } = setup(vi.fn(), { shown: state, selected: ada }, onSelectNode);
      act(() => result.current.onNodesChange([{ id: "b", type: "select", selected: true }]));
      const dragged = [dragEnd("a", 0, 0), dragEnd("b", 100, 0)];
      // Movement and release in one batch: the board has not rendered in between.
      act(() => {
        result.current.onNodesChange([{ id: "a", type: "select", selected: false }]);
        result.current.onNodeDragStop(dragged[0], dragged);
      });
      expect(onSelectNode).toHaveBeenCalledExactlyOnceWith("b");
      expect(ringed(result.current.nodes)).toEqual(["b"]);
    });

    it("cards dragged together open no inspector where none was open (F-393s7-1)", () => {
      const onSelectNode = vi.fn();
      const result = dragBela(null, onSelectNode);
      act(() => result.current.onNodesChange([{ id: "a", type: "select", selected: true }]));
      const dragged = [dragEnd("b", 30, 40), dragEnd("a", 10, 20)];
      act(() => result.current.onNodeDragStop(dragged[0], dragged));
      expect(onSelectNode).not.toHaveBeenCalled();
    });

    it("cards dragged together stay selected", () => {
      const onSelectNode = vi.fn();
      const result = dragBela(ada, onSelectNode);
      act(() => result.current.onNodesChange([{ id: "a", type: "select", selected: true }]));
      const dragged = [dragEnd("b", 30, 40), dragEnd("a", 10, 20)];
      act(() => result.current.onNodeDragStop(dragged[0], dragged));
      expect(ringed(result.current.nodes)).toEqual(["a", "b"]);
      expect(onSelectNode).not.toHaveBeenCalled();
    });
  });

  describe("a card moved with the arrow keys (T-698)", () => {
    const moves = (id: string, x: number, y: number, dragging = false) => ({
      id,
      type: "position" as const,
      position: { x, y },
      dragging,
    });
    const places = (next: FigureState) => next.nodes.map(({ id, x, y }) => [id, x, y]);

    it("is one change once the key is let go, however long it was held", () => {
      const onChange = vi.fn();
      const { result } = setup(onChange);
      act(() => {
        for (const x of [16, 32, 48]) {
          fireEvent.keyDown(window, { key: "ArrowRight", repeat: x > 16 });
          result.current.onNodesChange([moves("a", x, 0)]);
        }
      });
      expect(onChange).not.toHaveBeenCalled();
      act(() => void fireEvent.keyUp(window, { key: "ArrowRight" }));
      expect(onChange).toHaveBeenCalledOnce();
      expect(places(onChange.mock.calls[0][0])).toEqual([
        ["a", 48, 0],
        ["b", 100, 0],
      ]);
    });

    it("takes every selected card along, and waits for the last of two keys", () => {
      const onChange = vi.fn();
      const { result } = setup(onChange);
      act(() => {
        fireEvent.keyDown(window, { key: "ArrowRight" });
        result.current.onNodesChange([moves("a", 16, 0), moves("b", 116, 0)]);
        fireEvent.keyDown(window, { key: "ArrowDown" });
        fireEvent.keyUp(window, { key: "ArrowRight" });
        result.current.onNodesChange([moves("a", 16, 16), moves("b", 116, 16)]);
      });
      expect(onChange).not.toHaveBeenCalled();
      act(() => void fireEvent.keyUp(window, { key: "ArrowDown" }));
      expect(onChange).toHaveBeenCalledOnce();
      expect(places(onChange.mock.calls[0][0])).toEqual([
        ["a", 16, 16],
        ["b", 116, 16],
      ]);
    });

    it.each([
      ["the window loses the focus", () => fireEvent.blur(window)],
      [
        "Command is let go, which swallows the arrow's own end",
        () => fireEvent.keyUp(window, { key: "Meta" }),
      ],
    ])("is committed when %s", (_name, end) => {
      const onChange = vi.fn();
      const { result } = setup(onChange);
      act(() => {
        fireEvent.keyDown(window, { key: "ArrowUp" });
        result.current.onNodesChange([moves("a", 0, -16)]);
        end();
      });
      expect(onChange).toHaveBeenCalledOnce();
    });

    it("is committed when the board is left with the key held", () => {
      const onChange = vi.fn();
      const { result, unmount } = setup(onChange);
      act(() => {
        fireEvent.keyDown(window, { key: "ArrowUp" });
        result.current.onNodesChange([moves("a", 0, -16)]);
      });
      unmount();
      expect(onChange).toHaveBeenCalledOnce();
    });

    it("saves every card of a dragged selection, in one change", () => {
      const onChange = vi.fn();
      const { result } = setup(onChange);
      act(() => {
        result.current.onNodesChange([moves("a", 10, 20, true), moves("b", 110, 20, true)]);
        result.current.onNodesChange([moves("a", 10, 20), moves("b", 110, 20)]);
        result.current.onNodeDragStop(dragEnd("a", 10, 20));
      });
      expect(onChange).toHaveBeenCalledOnce();
      expect(places(onChange.mock.calls[0][0])).toEqual([
        ["a", 10, 20],
        ["b", 110, 20],
      ]);
    });

    it("leaves a card where it is at the end of a drag that never began (F-393s5-3)", () => {
      const onChange = vi.fn();
      const { result } = setup(onChange);
      act(() => result.current.onNodesChange([moves("a", 48, 0)]));
      expect(onChange).not.toHaveBeenCalled();
      expect(result.current.nodes[0].position).toEqual({ x: 0, y: 0 });
    });

    it("changes nothing while a drag is still running", () => {
      const onChange = vi.fn();
      const { result } = setup(onChange);
      act(() => {
        fireEvent.keyDown(window, { key: "ArrowRight" });
        fireEvent.keyUp(window, { key: "ArrowRight" });
        result.current.onNodesChange([moves("a", 16, 0, true)]);
      });
      expect(onChange).not.toHaveBeenCalled();
    });
  });
});
