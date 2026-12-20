import { describe, expect, it } from "vitest";
import { positionGraphRelationshipEdgeLabels, sampleGraphSmoothStepPath } from "../../graph";
import type { FigureState } from "../model";
import { createRelationshipFlowEdges } from "./figureCanvasModel";

type Point = { x: number; y: number };

function distanceToPolyline(point: Point, path: readonly Point[]): number {
  let closest = Number.POSITIVE_INFINITY;
  for (let index = 1; index < path.length; index += 1) {
    const start = path[index - 1];
    const end = path[index];
    if (!start || !end) continue;
    const deltaX = end.x - start.x;
    const deltaY = end.y - start.y;
    const squaredLength = deltaX * deltaX + deltaY * deltaY;
    const ratio =
      squaredLength > 0
        ? Math.min(
            1,
            Math.max(
              0,
              ((point.x - start.x) * deltaX + (point.y - start.y) * deltaY) / squaredLength,
            ),
          )
        : 0;
    closest = Math.min(
      closest,
      Math.hypot(point.x - (start.x + deltaX * ratio), point.y - (start.y + deltaY * ratio)),
    );
  }
  return closest;
}

async function fanOutBoard(labelled: (edgeId: string) => boolean = () => true) {
  const { buildExampleWorld } = await import("../../../../../../tests/world/index.mjs");
  const { figures } = buildExampleWorld("de", { include: ["base", "edge"] }) as {
    figures: FigureState;
  };
  const fanOut = new Set([
    "x-die-acht",
    ...Array.from({ length: 8 }, (_, index) => `x-krieger-${index + 1}`),
  ]);
  const state: FigureState = {
    ...figures,
    nodes: figures.nodes.filter((node) => fanOut.has(node.id)),
    edges: figures.edges.filter((edge) => edge.from === "x-die-acht"),
  };
  // A figure card as the board measures it.
  const nodes = state.nodes.map((node) => ({
    id: node.id,
    position: { x: node.x, y: node.y },
    measured: { width: 222, height: 74 },
  }));
  const place = (edges: FigureState["edges"]) =>
    positionGraphRelationshipEdgeLabels(
      nodes,
      createRelationshipFlowEdges({ ...state, edges }, figures.timeline ?? [], null),
      { onLabelClick: () => undefined },
    );
  // Every edge's drawn course; it does not depend on the label, so every edge carries one here.
  const routes = new Map(
    place(state.edges).map((edge) => [
      edge.id,
      sampleGraphSmoothStepPath(String((edge.data as { pathData?: string }).pathData ?? "")),
    ]),
  );
  const positioned = place(
    state.edges.map((edge) => (labelled(edge.id) ? edge : { ...edge, label: "" })),
  );
  return { state, positioned, routes };
}

function expectOwnPart(
  edgeId: string,
  data: { labelPlacement?: Point; labelCollisionFallback?: boolean },
  routes: ReadonlyMap<string, readonly Point[]>,
) {
  const center = data.labelPlacement;
  if (!center) throw new Error(`${edgeId} has no label`);
  const route = routes.get(edgeId) ?? [];
  expect(route.length, `${edgeId} has a route`).toBeGreaterThan(1);
  expect(data.labelCollisionFallback, `${edgeId} collides`).toBe(false);
  expect(distanceToPolyline(center, route), `${edgeId} leaves its edge`).toBeLessThan(0.001);
  const toOthers = Math.min(
    ...[...routes]
      .filter(([id]) => id !== edgeId)
      .map(([, other]) => distanceToPolyline(center, other)),
  );
  expect(toOthers, `${edgeId} sits on a part another edge uses`).toBeGreaterThan(2);
}

describe("relation labels of one source with many targets (T-579)", () => {
  it("gives each of the Eight's warriors a label on the part of its edge no other edge uses", async () => {
    const { state, positioned, routes } = await fanOutBoard();
    expect(state.edges).toHaveLength(8);
    for (const edge of positioned) {
      expectOwnPart(edge.id, edge.data as Parameters<typeof expectOwnPart>[1], routes);
    }
  });

  it("keeps a label off a trunk it shares with edges that carry no label", async () => {
    const { positioned, routes } = await fanOutBoard((edgeId) => edgeId === "x-e7");
    const labelled = positioned.find((edge) => edge.id === "x-e7");
    if (!labelled) throw new Error("x-e7 is missing");
    expectOwnPart("x-e7", labelled.data as Parameters<typeof expectOwnPart>[1], routes);
  });
});
