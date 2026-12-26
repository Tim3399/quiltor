import { describe, expect, it } from "vitest";
import { distanceToOtherRoutes, distanceToPolyline } from "../../../test/routeGeometry";
import { positionGraphRelationshipEdgeLabels, sampleGraphSmoothStepPath } from "../../graph";
import type { FigureState } from "../model";
import { createRelationshipFlowEdges } from "./figureCanvasModel";

type Point = { x: number; y: number };
type LabelData = { labelPlacement?: Point; labelCollisionFallback?: boolean; pathData?: string };

/** The test world's "Die Acht" with its eight warriors (T-579), nothing else of the board. */
async function fanOutWorld() {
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
  return { state, timeline: figures.timeline ?? [] };
}

/** The cards as the board measures them, one of them moved up or down by `shift`. */
function cards(state: FigureState, shift: { id: string; y: number } | null = null) {
  return state.nodes.map((node) => ({
    id: node.id,
    position: { x: node.x, y: node.y + (node.id === shift?.id ? shift.y : 0) },
    measured: { width: 222, height: 74 },
  }));
}

/** Every edge's drawn course; it does not depend on the label, so every edge carries one here. */
function courses(positioned: readonly { id: string; data?: unknown }[]) {
  return new Map(
    positioned.map((edge) => [
      edge.id,
      sampleGraphSmoothStepPath(String((edge.data as LabelData).pathData ?? "")),
    ]),
  );
}

function expectOwnPart(
  edgeId: string,
  data: LabelData,
  routes: ReadonlyMap<string, readonly Point[]>,
) {
  const center = data.labelPlacement;
  if (!center) throw new Error(`${edgeId} has no label`);
  const route = routes.get(edgeId) ?? [];
  expect(route.length, `${edgeId} has a route`).toBeGreaterThan(1);
  expect(data.labelCollisionFallback, `${edgeId} collides`).toBe(false);
  expect(distanceToPolyline(center, route), `${edgeId} leaves its edge`).toBeLessThan(0.001);
  expect(
    distanceToOtherRoutes(center, routes, edgeId),
    `${edgeId} sits on a part another edge uses`,
  ).toBeGreaterThan(2);
}

const onLabelClick = () => undefined;

describe("relation labels of one source with many targets (T-579)", () => {
  it("gives each of the Eight's warriors a label on the part of its edge no other edge uses", async () => {
    const { state, timeline } = await fanOutWorld();
    expect(state.edges).toHaveLength(8);
    const positioned = positionGraphRelationshipEdgeLabels(
      cards(state),
      createRelationshipFlowEdges(state, timeline, null),
      { onLabelClick },
    );
    const routes = courses(positioned);
    for (const edge of positioned) expectOwnPart(edge.id, edge.data as LabelData, routes);
  });

  it("keeps a label off a trunk it shares with edges that carry no label", async () => {
    const { state, timeline } = await fanOutWorld();
    const routes = courses(
      positionGraphRelationshipEdgeLabels(
        cards(state),
        createRelationshipFlowEdges(state, timeline, null),
        { onLabelClick },
      ),
    );
    const unlabelled = {
      ...state,
      edges: state.edges.map((edge) => (edge.id === "x-e7" ? edge : { ...edge, label: "" })),
    };
    const positioned = positionGraphRelationshipEdgeLabels(
      cards(state),
      createRelationshipFlowEdges(unlabelled, timeline, null),
      { onLabelClick },
    );
    const labelled = positioned.find((edge) => edge.id === "x-e7");
    if (!labelled) throw new Error("x-e7 is missing");
    expectOwnPart("x-e7", labelled.data as LabelData, routes);
  });

  it("keeps a re-placed label off a trunk it shares with the labels kept during a drag", async () => {
    const { state, timeline } = await fanOutWorld();
    const edges = createRelationshipFlowEdges(state, timeline, null);
    const settled = positionGraphRelationshipEdgeLabels(cards(state), edges, { onLabelClick });
    // The first warrior is dragged a little upwards: only its edge is placed again, and it
    // still leaves the source on the trunk of the kept ones.
    const moved = cards(state, { id: "x-krieger-1", y: -12 });
    const frame = positionGraphRelationshipEdgeLabels(moved, edges, {
      onLabelClick,
      keep: { positioned: settled, movedNodeIds: new Set(["x-krieger-1"]) },
    });
    const routes = courses(positionGraphRelationshipEdgeLabels(moved, edges, { onLabelClick }));
    const replaced = frame.find((edge) => edge.id === "x-e7");
    if (!replaced) throw new Error("x-e7 is missing");
    expect(replaced).not.toBe(settled.find((edge) => edge.id === "x-e7"));
    expectOwnPart("x-e7", replaced.data as LabelData, routes);
  });

  it("routes and parses only the edges of the dragged card in each frame of a drag", async () => {
    const { state, timeline } = await fanOutWorld();
    const edges = createRelationshipFlowEdges(state, timeline, null);
    const full = { routePairs: 0, routes: 0, parses: 0 };
    const settled = positionGraphRelationshipEdgeLabels(cards(state), edges, {
      onLabelClick,
      metrics: full,
    });
    expect(full.routes, "the full pass routes every edge once").toBe(8);
    expect(full.parses, "the full pass parses every route once").toBe(8);

    for (const shift of [-6, -12, -18]) {
      const frame = { routePairs: 0, routes: 0, parses: 0 };
      positionGraphRelationshipEdgeLabels(cards(state, { id: "x-krieger-1", y: shift }), edges, {
        onLabelClick,
        keep: { positioned: settled, movedNodeIds: new Set(["x-krieger-1"]) },
        metrics: frame,
      });
      expect(frame.routes, `routes in the frame at ${shift}`).toBe(1);
      expect(frame.parses, `parses in the frame at ${shift}`).toBe(1);
    }
  });

  it("routes an unlabelled edge of a dragged card again instead of taking the settled course", async () => {
    const { state, timeline } = await fanOutWorld();
    // The first warrior's edge carries no label; the first two warriors move together.
    const unlabelled = {
      ...state,
      edges: state.edges.map((edge) => (edge.id === "x-e7" ? { ...edge, label: "" } : edge)),
    };
    const edges = createRelationshipFlowEdges(unlabelled, timeline, null);
    const settled = positionGraphRelationshipEdgeLabels(cards(state), edges, { onLabelClick });
    const movedNodeIds = new Set(["x-krieger-1", "x-krieger-2"]);
    const moved = cards(state).map((card) =>
      movedNodeIds.has(card.id)
        ? { ...card, position: { ...card.position, y: card.position.y - 12 } }
        : card,
    );
    const frame = { routePairs: 0, routes: 0, parses: 0 };
    const positioned = positionGraphRelationshipEdgeLabels(moved, edges, {
      onLabelClick,
      keep: { positioned: settled, movedNodeIds },
      metrics: frame,
    });
    expect(frame.routes, "both edges of the moved cards are routed again").toBe(2);
    expect(frame.parses, "both edges of the moved cards are parsed again").toBe(2);
    const routes = courses(
      positionGraphRelationshipEdgeLabels(
        moved,
        createRelationshipFlowEdges(state, timeline, null),
        { onLabelClick },
      ),
    );
    const replaced = positioned.find((edge) => edge.id === "x-e8");
    if (!replaced) throw new Error("x-e8 is missing");
    expectOwnPart("x-e8", replaced.data as LabelData, routes);
  });
});

/** Three cards in one row and the relations A->B, B->C and A->C, `gap` units apart (T-579). */
async function rowWorld(gap: number) {
  const { buildExampleWorld } = await import("../../../../../../tests/world/index.mjs");
  const { figures } = buildExampleWorld("de", { include: ["base"] }) as { figures: FigureState };
  const template = figures.nodes.find((node) => node.type === "person") ?? figures.nodes[0];
  if (!template) throw new Error("the test world has no card");
  const nodes = ["a", "b", "c"].map((id, index) => ({
    ...template,
    id,
    name: id.toUpperCase(),
    x: index * (222 + gap),
    y: 100,
  }));
  const relation = (id: string, from: string, to: string, label: string) => ({
    id,
    from,
    to,
    label,
    directed: true,
    lineStyle: "solid" as const,
  });
  const state = {
    ...figures,
    nodes,
    edges: [
      relation("ab", "a", "b", "kennt"),
      relation("bc", "b", "c", "kennt"),
      relation("ac", "a", "c", "liebt"),
    ],
  } as FigureState;
  return { state, timeline: figures.timeline ?? [] };
}

describe("relation labels of an edge that runs behind a card (T-579)", () => {
  // Where the base version 20c80655 put the label of A->C: free, in the gap between B and C.
  for (const [gap, baseX] of [
    [158, 652],
    [120, 613],
    [100, 591],
  ] as const) {
    it(`keeps the label of A->C off card B at a card gap of ${gap}`, async () => {
      const { state, timeline } = await rowWorld(gap);
      const nodes = cards(state);
      const positioned = positionGraphRelationshipEdgeLabels(
        nodes,
        createRelationshipFlowEdges(state, timeline, null),
        { onLabelClick },
      );
      for (const edge of positioned) {
        const data = edge.data as LabelData;
        const center = data.labelPlacement;
        if (!center) throw new Error(`${edge.id} has no label`);
        // T-234: a label's hit target stays off the cards. At the narrow gaps B->C still meets
        // the label of A->C, as it did on the base version; that is a label, not a card.
        const hit = {
          left: center.x - 22,
          right: center.x + 22,
          top: center.y - 22,
          bottom: center.y + 22,
        };
        for (const node of nodes) {
          const onCard =
            hit.left < node.position.x + 222 &&
            hit.right > node.position.x &&
            hit.top < node.position.y + 74 &&
            hit.bottom > node.position.y;
          expect(onCard, `${edge.id} lies on card ${node.id}`).toBe(false);
        }
      }
      const across = positioned.find((edge) => edge.id === "ac");
      const data = across?.data as LabelData | undefined;
      expect(data?.labelCollisionFallback, "A->C collides").toBe(false);
      const center = data?.labelPlacement;
      expect(center?.x, "A->C sits where the base version put it").toBeCloseTo(baseX, 0);
    });
  }
});
