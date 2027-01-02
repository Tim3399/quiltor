import type { Edge } from "@xyflow/react";
import { describe, expect, it } from "vitest";
import { GRAPH_RELATIONSHIP_EDGE_TYPE } from "./edgePresentation";
import {
  type GraphRelationshipEdgeData,
  positionGraphRelationshipEdgeLabels,
} from "./GraphRelationshipEdge";
import { planLineCourses } from "./lineCourses";

type Place = readonly [id: string, x: number, y: number];

const nodesAt = (places: readonly Place[]) =>
  places.map(([id, x, y]) => ({ id, position: { x, y }, width: 200, height: 96 }));
const coursesAt = (places: readonly Place[], edges: readonly Edge[]) =>
  planLineCourses(
    places.map(([id, x, y]) => ({ id, rect: { x, y, width: 200, height: 96 } })),
    edges,
  );
const edge = (source: string, target: string, label?: string): Edge => ({
  id: source + target,
  source,
  target,
  type: GRAPH_RELATIONSHIP_EDGE_TYPE,
  ...(label ? { label } : {}),
});
const dataOf = (edges: readonly Edge[], id: string) =>
  edges.find((each) => each.id === id)?.data as GraphRelationshipEdgeData;
const onLabelClick = () => undefined;

const BETWEEN: Place = ["c", 336, 0];
const ROW: Place[] = [
  ["a", 0, 0],
  ["b", 720, 0],
  ["d", 0, 480],
  ["e", 720, 480],
];

describe("drawing the courses of lines (T-663)", () => {
  it("draws a line along its course, with a label and without one", () => {
    const places = [...ROW, BETWEEN];
    for (const label of ["kennt", undefined]) {
      const edges = [edge("a", "b", label)];
      const plain = positionGraphRelationshipEdgeLabels(nodesAt(places), edges);
      const courses = coursesAt(places, edges);
      const drawn = positionGraphRelationshipEdgeLabels(nodesAt(places), edges, { courses });
      expect(dataOf(drawn, "ab").pathData).toMatch(/^M200 48L.*L720 48$/);
      expect(dataOf(drawn, "ab").pathData).not.toBe("M200 48L720 48");
      expect(dataOf(drawn, "ab").pathData).not.toBe(dataOf(plain, "ab")?.pathData);
    }
  });

  it("draws the lines of a dragged card plain and leaves the others on their courses", () => {
    const places = [...ROW, BETWEEN];
    const edges = [edge("a", "b", "kennt"), edge("d", "e", "liebt"), edge("a", "d")];
    const courses = coursesAt(places, edges);
    const settled = positionGraphRelationshipEdgeLabels(nodesAt(places), edges, { courses });
    const moved = places.map((place): Place => (place[0] === "a" ? ["a", 30, 10] : place));
    const keep = { positioned: settled, movedNodeIds: new Set(["a"]) };
    const frame = positionGraphRelationshipEdgeLabels(nodesAt(moved), edges, { courses, keep });
    const plain = positionGraphRelationshipEdgeLabels(nodesAt(moved), edges);
    expect(dataOf(frame, "ab").pathData).toBe(dataOf(plain, "ab").pathData);
    expect(frame[1]).toBe(settled[1]);
  });

  describe("after a change", () => {
    const edges = [edge("a", "b", "kennt"), edge("d", "e", "liebt")];
    const before = positionGraphRelationshipEdgeLabels(nodesAt(ROW), edges, {
      courses: coursesAt(ROW, edges),
      onLabelClick,
    });
    const redraw = (places: readonly Place[], now: Edge[] = edges) => {
      const metrics = { routePairs: 0, routes: 0, parses: 0 };
      const drawn = positionGraphRelationshipEdgeLabels(nodesAt(places), now, {
        courses: coursesAt(places, now),
        onLabelClick,
        after: before,
        metrics,
      });
      return { drawn, metrics };
    };

    it("leaves every label where it was while nothing came near", () => {
      const { drawn, metrics } = redraw([...ROW, ["c", 336, 960]]);
      expect(drawn).toEqual(before);
      expect(metrics.parses).toBe(0);
    });

    it("places the label of a line with a new course again, and only that one", () => {
      const { drawn, metrics } = redraw([...ROW, BETWEEN]);
      expect(dataOf(drawn, "ab").labelPlacement).not.toEqual(dataOf(before, "ab").labelPlacement);
      expect(drawn[1]).toEqual(before[1]);
      expect(metrics.parses).toBe(1);
    });

    it("moves a label a card came to lie on, though its line is the same", () => {
      // Below the line and clear of its lane, but inside the 44 units that take the clicks.
      const near: Place = ["c", 336, 48 + 16];
      const at = dataOf(before, "ab").labelPlacement;
      const drawn = positionGraphRelationshipEdgeLabels(nodesAt([...ROW, near]), edges, {
        courses: coursesAt(ROW, edges),
        onLabelClick,
        after: before,
      });
      expect(dataOf(drawn, "ab").pathData).toBe(dataOf(before, "ab").pathData);
      expect(dataOf(drawn, "ab").labelPlacement).not.toEqual(at);
    });

    it("moves a label a new line came to run under", () => {
      const at = dataOf(before, "ab").labelPlacement ?? { x: 0, y: 0 };
      const upright: Place[] = [
        ["f", at.x - 212, -288],
        ["g", at.x + 44, 192],
      ];
      const { drawn } = redraw([...ROW, ...upright], [...edges, edge("f", "g")]);
      expect(dataOf(drawn, "ab").pathData).toBe(dataOf(before, "ab").pathData);
      expect(dataOf(drawn, "ab").labelPlacement).not.toEqual(at);
    });

    it("takes over what is new about an edge whose label stays", () => {
      const dashed = edges.map((each) => ({ ...each, style: { strokeDasharray: "4" } }));
      const { drawn } = redraw(ROW, dashed);
      expect(drawn[0]?.style).toEqual({ strokeDasharray: "4" });
      expect(drawn[0]?.data).toEqual(before[0]?.data);
      const longer = [edge("a", "b", "kennt seit vielen Jahren"), edge("d", "e", "liebt")];
      const size = dataOf(redraw(ROW, longer).drawn, "ab").labelSize;
      expect(size?.width).toBeGreaterThan(dataOf(before, "ab").labelSize?.width ?? 0);
    });
  });
});
