import { act, renderHook } from "@testing-library/react";
import { type Edge, type ReactFlowInstance, ReactFlowProvider } from "@xyflow/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../../i18n";
import type { FigureState } from "../model";
import type { FigureFlowNode } from "./FigureNode";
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

function setup(onChange: (next: FigureState) => void) {
  return renderHook(
    () =>
      useFigureCanvas({
        state,
        onChange,
        selected: null,
        timeline: NO_MOMENTS,
        presence: NO_MOMENTS,
        activeMomentId: null,
        journeyOverlayOpen: false,
        relationshipsVisible: true,
        selectedEdgeId: null,
        onSelectNode: vi.fn(),
        onSelectEdge: vi.fn(),
        onStopConnecting: vi.fn(),
        onEnsureRelationshipsVisible: vi.fn(),
        onConnectionError: vi.fn(),
      }),
    { wrapper },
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
});
