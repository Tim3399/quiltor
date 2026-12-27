import { fireEvent, renderHook } from "@testing-library/react";
import type { Node, NodeChange } from "@xyflow/react";
import { describe, expect, it, vi } from "vitest";
import { keepMovedCards, useArrowKeyMoves } from "./useArrowKeyMoves";

const step = (id: string, x: number, dragging = false): NodeChange<Node>[] => [
  { id, type: "position", position: { x, y: 0 }, dragging },
];

describe("useArrowKeyMoves", () => {
  it("tells a move with the keys from the end of a drag", () => {
    const { result } = renderHook(() => useArrowKeyMoves(vi.fn()));
    result.current(step("a", 16, true));
    expect(result.current(step("a", 16))).toEqual({ changes: step("a", 16) });
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(result.current(step("a", 32))).toEqual({
      changes: step("a", 32),
      byKeys: new Map([["a", { x: 32, y: 0 }]]),
    });
  });

  it("leaves out the end of a drag that never began, and of one already ended", () => {
    const { result } = renderHook(() => useArrowKeyMoves(vi.fn()));
    const chosen: NodeChange<Node> = { id: "a", type: "select", selected: true };
    expect(result.current([chosen, ...step("a", 16)])).toEqual({ changes: [chosen] });
    result.current(step("a", 16, true));
    expect(result.current([...step("a", 16), ...step("b", 90)]).changes).toEqual(step("a", 16));
    expect(result.current(step("a", 16)).changes).toEqual([]);
  });

  it.each([
    ["the pointer is pressed", () => fireEvent.pointerDown(window)],
    ["the same key is pressed anew", () => fireEvent.keyDown(window, { key: "ArrowDown" })],
  ])("settles a key whose end never arrived when %s", (_name, next) => {
    const settled = vi.fn();
    const { result } = renderHook(() => useArrowKeyMoves(settled));
    fireEvent.keyDown(window, { key: "ArrowDown" });
    result.current(step("a", 16));
    next();
    expect(settled).toHaveBeenCalledExactlyOnceWith(new Map([["a", { x: 16, y: 0 }]]));
  });
});

describe("keepMovedCards", () => {
  it("keeps selection and size of the moved cards only", () => {
    const at = (x: number, more: Partial<Node> = {}) =>
      ["a", "b"].map((id) => ({ id, position: { x, y: 0 }, data: {}, ...more }));
    const measured = { width: 100, height: 50 };
    const next = keepMovedCards(at(16), at(0, { selected: true, measured }), new Set(["a"]));
    expect(next).toEqual([{ ...at(16)[0], selected: true, measured }, at(16)[1]]);
  });
});
