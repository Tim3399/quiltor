import type { Edge } from "@xyflow/react";
import { beforeAll, describe, expect, it } from "vitest";
import { measureOverlaps, NO_OVERLAPS } from "../../../test/boardOverlaps";
import {
  type Arrangement,
  arrangeCards,
  type BoardCard,
  type BoardPlan,
  planBoard,
  positionGraphRelationshipEdgeLabels,
} from "../../graph";
import type { FigureKind, FigureNode, FigureState } from "../model";
import {
  atPlaces,
  figureArrangeRequest,
  figureBoardCards,
  figureBoardLines,
} from "./figureBoardPlan";
import {
  applyFigureNodeContext,
  belongsOnFigureBoard,
  createFigureFlowNodes,
  createRelationshipFlowEdges,
} from "./figureCanvasModel";
import { NO_HIDDEN_KINDS } from "./figureTypeFilter";

async function world(...include: ("base" | "large")[]): Promise<FigureState> {
  const { buildExampleWorld } = await import("../../../../../../tests/world/index.mjs");
  return (buildExampleWorld("de", { include }) as unknown as { figures: FigureState }).figures;
}

/** The cards and relationships of the overview, as the board hands them to its plan. */
function board(figures: FigureState) {
  const cards = figureBoardCards(createFigureFlowNodes(figures.nodes, (key) => key));
  const ids = new Set(cards.map(({ id }) => id));
  const edges = createRelationshipFlowEdges(figures, figures.timeline ?? [], null).filter(
    (edge) => ids.has(edge.source) && ids.has(edge.target),
  );
  return { cards, edges };
}

/** What covers what once the page has drawn the board as planned. */
function overlaps(cards: readonly BoardCard[], edges: Edge[], plan: BoardPlan) {
  const nodes = cards.map(({ id, rect: { x, y, width, height } }) => ({
    id,
    position: { x, y },
    width,
    height,
  }));
  const onLabelClick = () => undefined;
  const drawn = positionGraphRelationshipEdgeLabels(nodes, edges, { onLabelClick, plan });
  return measureOverlaps(cards, drawn);
}

function arranged(figures: FigureState, { places, plan }: Arrangement) {
  const after = { ...figures, nodes: atPlaces(figures.nodes, places) };
  const { cards, edges } = board(after);
  return { after, overlaps: overlaps(cards, edges, plan) };
}

/** The labels whose area for clicks another label or a card cuts into. */
const crowded = (plan: BoardPlan) =>
  [...plan.labels].filter(([, label]) => label.collides).map(([id]) => id);

describe("the plan of the figure board (T-663)", () => {
  it("hands over cards at their full size, guests and larger drawings beside it", () => {
    const figures: FigureNode[] = [
      { id: "a", x: 0, y: 0, name: "Ada", type: "person", important: true },
      { id: "o", x: 480, y: 0, name: "Hafen", type: "ort" },
    ];
    const guests = new Map([["o", figures.slice(0, 1)]]);
    const nodes = applyFigureNodeContext(
      createFigureFlowNodes(figures, (key) => key),
      [],
      null,
      guests,
    );
    const measured = { width: 250, height: 90 };
    expect(figureBoardCards(nodes.map((node) => ({ ...node, measured })))).toEqual([
      { id: "a", rect: { x: 0, y: 0, width: 240, height: 112 }, below: 0, drawn: measured },
      { id: "o", rect: { x: 480, y: 0, width: 200, height: 96 }, below: 22, drawn: measured },
    ]);
  });

  describe("on the example world", () => {
    it("leaves nothing covered once it is arranged, and next to nothing before", async () => {
      const figures = await world("base");
      const { cards, edges } = board(figures);
      expect(edges).toHaveLength(14);
      const plan = planBoard(cards, figureBoardLines(edges));
      // As the author left the cards, one label is a unit wider than the gap between two lines.
      expect(overlaps(cards, edges, plan)).toEqual({ ...NO_OVERLAPS, labelLine: 1 });
      expect(crowded(plan)).toEqual([]);
      const arrangement = arrangeCards(figureArrangeRequest(figures, NO_HIDDEN_KINDS));
      expect(arranged(figures, arrangement).overlaps).toEqual(NO_OVERLAPS);
      expect(crowded(arrangement.plan)).toEqual([]);
      // Two lines leave Tilo together; the label of this one is in the middle of the long level
      // piece it has for itself, and not in the corner before its card.
      const runs = figures.edges.find((edge) => edge.label === "betreibt");
      const at = arrangement.plan.labels.get(runs?.id ?? "")?.at;
      expect(at?.y).toBe(744);
      expect(Math.abs((at?.x ?? 0) - 1012)).toBeLessThan(24);
    });
  });

  describe("on small, close boards", () => {
    const figure = (id: string, x: number, y: number, important = false): FigureNode => ({
      ...{ id, x, y, important },
      name: id,
      type: "person",
    });
    const knows = (from: string, to: string, directed: boolean) => ({
      ...{ id: `${from}-${to}`, from, to, directed },
      label: "kennt",
    });
    const arrange = (nodes: FigureNode[], edges: FigureState["edges"]) => {
      const arrangement = arrangeCards(figureArrangeRequest({ nodes, edges }, NO_HIDDEN_KINDS));
      const result = arranged({ nodes, edges }, arrangement);
      const again = arrangeCards(figureArrangeRequest(result.after, NO_HIDDEN_KINDS));
      expect(atPlaces(result.after.nodes, again.places)).toBe(result.after.nodes);
      return { ...result, courses: arrangement.plan.courses.size };
    };

    it("leaves a lane beside a favourite, whose card is larger (F-663s1-1)", () => {
      const nodes = [figure("mara", 0, 0, true), figure("b", 240, 0), figure("c", 720, 0)];
      const { overlaps: covered, courses } = arrange(nodes, [knows("mara", "c", true)]);
      expect(courses).toBe(1);
      expect(covered).toEqual(NO_OVERLAPS);
    });

    // New figures all land on the same spot; eight lines leave the first card together.
    it.each([
      { important: false, directed: false },
      { important: false, directed: true },
      { important: true, directed: false },
      { important: true, directed: true },
    ])(
      "finds room for the labels of a pile of new cards, $important $directed (F-663s1-2)",
      (kind) => {
        const others = ["b", "c", "d", "e", "f", "g", "h", "i"];
        const nodes = [
          figure("mara", 288, 240, kind.important),
          ...others.map((id) => figure(id, 288, 240)),
        ];
        const edges = others.map((id) => knows("mara", id, kind.directed));
        const { overlaps: covered, courses } = arrange(nodes, edges);
        expect(courses).toBe(8);
        expect({ ...covered, labelLine: 0 }).toEqual(NO_OVERLAPS);
      },
    );
  });

  describe("on the large world", () => {
    let figures: FigureState;
    let first: Arrangement;
    beforeAll(async () => {
      figures = await world("base", "large");
      first = arrangeCards(figureArrangeRequest(figures, NO_HIDDEN_KINDS));
    }, 60_000);

    it("finds a course for every line and keeps labels off the cards without arranging", () => {
      const { cards, edges } = board(figures);
      const plan = planBoard(cards, figureBoardLines(edges));
      expect(plan.courses.size).toBe(264);
      expect(overlaps(cards, edges, plan)).toMatchObject({
        cardCard: 0,
        lineCard: 0,
        lineOwnCard: 0,
        labelCard: 0,
        labelLabel: 0,
      });
      // One card moved: that holds on, and most of the board stays as it was.
      const moving = edges[100]?.source;
      const moved = cards.map((card) =>
        card.id === moving
          ? { ...card, rect: { ...card.rect, x: card.rect.x + 96, y: card.rect.y + 48 } }
          : card,
      );
      const next = planBoard(moved, figureBoardLines(edges), plan);
      expect(overlaps(moved, edges, next)).toMatchObject({
        lineCard: 0,
        lineOwnCard: 0,
        labelCard: 0,
        labelLabel: 0,
      });
      const stayed = [...next.labels].filter(([id, label]) => plan.labels.get(id) === label);
      expect(stayed.length).toBeGreaterThan(200);
    }, 30_000);

    it("arranges it with no card, line or label covered, and few lines on each other", () => {
      const { labelLine, lineLine, ...covered } = arranged(figures, first).overlaps;
      expect(covered).toEqual({
        cardCard: 0,
        lineCard: 0,
        lineOwnCard: 0,
        labelCard: 0,
        labelLabel: 0,
      });
      expect(labelLine).toBeLessThanOrEqual(50);
      expect(lineLine).toBeLessThanOrEqual(90);
    });

    it("keeps rows, columns and neighbours, and moves nothing when pressed again", () => {
      const { after } = arranged(figures, first);
      const before = new Map(figures.nodes.map((node) => [node.id, node]));
      const cards = after.nodes.filter(belongsOnFigureBoard);
      const swapped = (axis: "x" | "y") =>
        cards.filter((one) =>
          cards.some((other) => {
            const was = (before.get(one.id)?.[axis] ?? 0) - (before.get(other.id)?.[axis] ?? 0);
            return was >= 48 && one[axis] < other[axis];
          }),
        );
      expect(swapped("x")).toEqual([]);
      expect(swapped("y")).toEqual([]);
      const second = arrangeCards(figureArrangeRequest(after, NO_HIDDEN_KINDS));
      expect(atPlaces(after.nodes, second.places)).toBe(after.nodes);
    }, 30_000);

    it("leaves pinned cards and those of a hidden type, and lays no other on them", () => {
      const hidden = new Set<FigureKind>(["ort"]);
      const pinning = {
        ...figures,
        nodes: figures.nodes.map((node, index) =>
          index % 20 === 3 ? { ...node, pinned: true } : node,
        ),
      };
      const stays = (node: FigureNode) => node.pinned || node.type === "ort";
      const { places } = arrangeCards(figureArrangeRequest(pinning, hidden));
      const after = atPlaces(pinning.nodes, places);
      expect(after.filter(stays)).toEqual(pinning.nodes.filter(stays));
      const onBoard = after.filter(belongsOnFigureBoard);
      for (const fixed of onBoard.filter(stays)) {
        const on = onBoard.filter(
          (node) =>
            !stays(node) && Math.abs(node.x - fixed.x) < 240 && Math.abs(node.y - fixed.y) < 112,
        );
        expect(on, fixed.id).toEqual([]);
      }
      const second = arrangeCards(figureArrangeRequest({ ...pinning, nodes: after }, hidden));
      expect(atPlaces(after, second.places)).toBe(after);
    }, 60_000);
  });
});
