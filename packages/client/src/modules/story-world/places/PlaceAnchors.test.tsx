import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { centredAnchor, PlaceAnchors } from "./PlaceAnchors";

const handles = vi.hoisted(() => ({ props: [] as Record<string, unknown>[] }));

vi.mock("@xyflow/react", () => ({
  Handle: (props: Record<string, unknown>) => {
    handles.props.push(props);
    return null;
  },
  Position: { Bottom: "bottom", Top: "top" },
}));

afterEach(() => {
  cleanup();
  handles.props = [];
});

describe("PlaceAnchors", () => {
  it("gives a measurement line an end and a start that no hand can draw from", () => {
    render(<PlaceAnchors style={centredAnchor} />);

    const shared = { id: "place-anchor", isConnectable: false, style: centredAnchor };
    expect(handles.props).toEqual([
      { ...shared, type: "target", position: "top", className: "place-coordinate-handle" },
      { ...shared, type: "source", position: "bottom", className: "place-coordinate-handle" },
    ]);
  });
});
