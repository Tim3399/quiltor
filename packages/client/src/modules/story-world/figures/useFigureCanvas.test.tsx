import { act, fireEvent, renderHook } from "@testing-library/react";
import { ReactFlowProvider } from "@xyflow/react";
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
