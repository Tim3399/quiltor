import type { Edge } from "@xyflow/react";
import { describe, expect, it } from "vitest";
import { type BoardPlan, planBoard } from "./boardPlan";
import { GRAPH_RELATIONSHIP_EDGE_TYPE } from "./edgePresentation";
import {
  edgeLabelSizeOf,
  type GraphRelationshipEdgeData,
  positionGraphRelationshipEdgeLabels,
} from "./GraphRelationshipEdge";

type Place = readonly [id: string, x: number, y: number];

const nodesAt = (places: readonly Place[], size = { width: 200, height: 96 }) =>
  places.map(([id, x, y]) => ({ id, position: { x, y }, ...size }));
const planAt = (places: readonly Place[], edges: readonly Edge[]): BoardPlan =>
  planBoard(
    places.map(([id, x, y]) => ({ id, rect: { x, y, width: 200, height: 96 } })),
    edges.map((each) => ({ ...each, label: edgeLabelSizeOf(each) })),
  );
const edge = (source: string, target: string, label?: string): Edge => ({
  id: source + target,
  source,
  target,
  type: GRAPH_RELATIONSHIP_EDGE_TYPE,
  ...(label ? { label } : {}),
});
const dataOf = (edges: readonly Edge[], id: string) =>
  (edges.find((each) => each.id === id)?.data ?? {}) as GraphRelationshipEdgeData;
const onLabelClick = () => undefined;

const PLACES: Place[] = [
  ["a", 0, 0],
  ["b", 720, 0],
  ["c", 336, 0],
  ["d", 0, 480],
  ["e", 720, 480],
];
const EDGES = [edge("a", "b", "kennt"), edge("d", "e", "liebt"), edge("a", "d")];
const counted = () => ({ routePairs: 0, routes: 0, parses: 0 });

describe("drawing the plan of a board (T-663)", () => {
  const plan = planAt(PLACES, EDGES);

  it("draws a line along its course, with a label and without one", () => {
    const metrics = counted();
    const drawn = positionGraphRelationshipEdgeLabels(nodesAt(PLACES), EDGES, {
      plan,
      onLabelClick,
      metrics,
    });
    const plain = positionGraphRelationshipEdgeLabels(nodesAt(PLACES), EDGES);
    expect(dataOf(plain, "ab").pathData).not.toContain("Q");
    expect(dataOf(drawn, "ab").pathData).toMatch(/^M200 48L.*Q.*L720 48$/);
    expect(dataOf(drawn, "ab").labelPlacement).toEqual(plan.labels.get("ab")?.at);
    expect(dataOf(drawn, "ab").onLabelClick).toBe(onLabelClick);
    expect(dataOf(drawn, "ad").pathData).toContain("Q");
    // The page looks for no place and prepares no line for it: that was the worker's part.
    expect(metrics).toEqual({ routePairs: 0, routes: 3, parses: 0 });
  });

  it("takes the ends of a line along to a card that is drawn smaller", () => {
    const small = nodesAt(PLACES, { width: 32, height: 32 });
    const drawn = positionGraphRelationshipEdgeLabels(small, EDGES, { plan });
    expect(dataOf(drawn, "ab").pathData).toMatch(/^M32 16L.*L720 16$/);
  });

  it("draws the lines of a dragged card plain and leaves the others as they are", () => {
    const settled = positionGraphRelationshipEdgeLabels(nodesAt(PLACES), EDGES, { plan });
    const moved = PLACES.map((place): Place => (place[0] === "a" ? ["a", 30, 10] : place));
    const keep = { positioned: settled, movedNodeIds: new Set(["a"]) };
    const frame = positionGraphRelationshipEdgeLabels(nodesAt(moved), EDGES, { plan, keep });
    const plain = positionGraphRelationshipEdgeLabels(nodesAt(moved), EDGES);
    expect(dataOf(frame, "ab").pathData).toBe(dataOf(plain, "ab").pathData);
    expect(frame[1]).toBe(settled[1]);
    // The planned lines are prepared once for all frames of the drag.
    const metrics = counted();
    positionGraphRelationshipEdgeLabels(nodesAt(moved), EDGES, { plan, keep, metrics });
    expect(metrics.parses).toBe(2);
  });

  it("does not place a whole board's labels in the page while their plan is on its way", () => {
    const many = Array.from({ length: 41 }, (_, index) => ({
      ...edge("a", "b", "kennt"),
      id: `many-${index}`,
    }));
    const empty = planAt([], []);
    const draw = (edges: Edge[]) =>
      positionGraphRelationshipEdgeLabels(nodesAt(PLACES), edges, { plan: empty });
    expect(draw(many)[0]).toBe(many[0]);
    expect(dataOf(draw(many.slice(1)), "many-1").labelPlacement).toBeDefined();
  });
});
