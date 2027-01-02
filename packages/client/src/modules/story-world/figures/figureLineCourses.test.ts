import type { Edge } from "@xyflow/react";
import { beforeAll, describe, expect, it } from "vitest";
import { measureOverlaps, NO_OVERLAPS } from "../../../test/boardOverlaps";
import {
  type CourseCard,
  type CoursePlan,
  planLineCourses,
  positionGraphRelationshipEdgeLabels,
} from "../../graph";
import type { FigureState } from "../model";
import { belongsOnFigureBoard, createRelationshipFlowEdges } from "./figureCanvasModel";
import { figureCourseCards } from "./figureCardsAtZoom";

type Board = { cards: CourseCard[]; edges: Edge[] };

async function board(...include: ("base" | "large")[]): Promise<Board> {
  const { buildExampleWorld } = await import("../../../../../../tests/world/index.mjs");
  const { figures } = buildExampleWorld("de", { include }) as unknown as { figures: FigureState };
  const shown = figures.nodes.filter(belongsOnFigureBoard);
  const cards = figureCourseCards(
    shown.map((figure) => ({
      id: figure.id,
      position: { x: figure.x, y: figure.y },
      data: { figure, guests: [], deceased: false },
    })),
  );
  const ids = new Set(shown.map((figure) => figure.id));
  const edges = createRelationshipFlowEdges(figures, figures.timeline ?? [], null).filter(
    (edge) => ids.has(edge.source) && ids.has(edge.target),
  );
  return { cards, edges };
}

const onLabelClick = () => undefined;

function draw({ cards, edges }: Board, courses: CoursePlan, after?: Edge[]): Edge[] {
  const nodes = cards.map(({ id, rect: { x, y, width, height } }) => ({
    id,
    position: { x, y },
    width,
    height,
  }));
  return positionGraphRelationshipEdgeLabels(nodes, edges, { onLabelClick, courses, after });
}

const move = (cards: CourseCard[], id: string, x: number, y: number) =>
  cards.map((card) =>
    card.id === id
      ? { ...card, rect: { ...card.rect, x: card.rect.x + x, y: card.rect.y + y } }
      : card,
  );

describe("the figure board's lines round its cards (T-663)", () => {
  it("leaves nothing covered on the example world", async () => {
    const world = await board("base");
    expect(world.edges).toHaveLength(14);
    const drawn = draw(world, planLineCourses(world.cards, world.edges));
    expect(measureOverlaps(world.cards, drawn)).toEqual(NO_OVERLAPS);
  });

  describe("on the large world", () => {
    let world: Board;
    let plan: CoursePlan;
    let drawn: Edge[];
    beforeAll(async () => {
      world = await board("base", "large");
      plan = planLineCourses(world.cards, world.edges);
      drawn = draw(world, plan);
    });

    it("finds a course for every line, and none runs under a card", () => {
      expect(world.edges).toHaveLength(264);
      expect(plan.courses.size).toBe(264);
      expect(measureOverlaps(world.cards, drawn)).toMatchObject({
        cardCard: 0,
        lineCard: 0,
        lineOwnCard: 0,
        labelCard: 0,
        labelLabel: 0,
      });
    });

    it("keeps to that after a card has moved, and leaves most lines and labels alone", () => {
      const id = world.edges[100]?.source ?? "";
      const cards = move(world.cards, id, 96, 48);
      const next = planLineCourses(cards, world.edges, plan);
      const after = draw({ cards, edges: world.edges }, next, drawn);
      expect(measureOverlaps(cards, after)).toMatchObject({
        lineCard: 0,
        lineOwnCard: 0,
        labelCard: 0,
        labelLabel: 0,
      });
      const stayed = after.filter(
        (edge, index) =>
          JSON.stringify(edge.data?.labelPlacement) ===
          JSON.stringify(drawn[index]?.data?.labelPlacement),
      );
      expect(stayed.length).toBeGreaterThan(200);
    });
  });
});
