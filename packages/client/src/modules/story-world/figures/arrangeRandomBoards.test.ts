import { describe, expect, it } from "vitest";
import { measureOverlaps } from "../../../test/boardOverlaps";
import { arrangeCards, positionGraphRelationshipEdgeLabels } from "../../graph";
import type { FigureKind, FigureNode, FigureState } from "../model";
import { atPlaces, figureArrangeRequest, figureBoardCards } from "./figureBoardPlan";
import { createFigureFlowNodes, createRelationshipFlowEdges } from "./figureCanvasModel";
import { NO_HIDDEN_KINDS } from "./figureTypeFilter";

/*
 * "Arrange" on boards nobody laid out for it (F-663s1-1, F-663s1-2): 60 of 8 to 21 cards for each
 * setting, the same ones on every run.
 */

const BOARDS = 60;
const SETTINGS = [
  { name: "dense, no favourite", spread: 1, favourites: 0 },
  { name: "looser, no favourite", spread: 1.8, favourites: 0 },
  { name: "dense, one in five a favourite", spread: 1, favourites: 0.2 },
  { name: "looser, one in five a favourite", spread: 1.8, favourites: 0.2 },
];

function randomFrom(start: number) {
  let seed = start;
  return () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed / 2_147_483_648;
  };
}

function randomBoard(random: () => number, spread: number, favourites: number): FigureState {
  const count = 8 + Math.floor(random() * 14);
  const pick = () => Math.floor(random() * count);
  const nodes = Array.from({ length: count }, (_, index): FigureNode => {
    const x = Math.round(random() * Math.sqrt(count) * 260 * spread);
    const y = Math.round(random() * Math.sqrt(count) * 150 * spread);
    const important = random() < favourites;
    return { id: `n${index}`, x, y, name: `n${index}`, type: "person", important };
  });
  const edges = new Map<string, FigureState["edges"][number]>();
  for (let tries = 0; tries < count * 1.3; tries += 1) {
    const [from, to] = [pick(), pick()];
    const id = `n${from}-n${to}`;
    if (from === to || edges.has(id)) continue;
    const directed = random() < 0.5;
    edges.set(id, { id, from: `n${from}`, to: `n${to}`, directed, label: "kennt" });
  }
  return { nodes, edges: [...edges.values()] };
}

function press(figures: FigureState, hidden: ReadonlySet<FigureKind> = NO_HIDDEN_KINDS) {
  const { places, plan } = arrangeCards(figureArrangeRequest(figures, hidden));
  return { after: { ...figures, nodes: atPlaces(figures.nodes, places) }, plan };
}

describe.each(SETTINGS)("arranging random boards: $name (T-663)", (setting) => {
  const random = randomFrom(7);
  const boards = Array.from({ length: BOARDS }, () =>
    randomBoard(random, setting.spread, setting.favourites),
  );

  it("covers no card and no label, and then lets the board be", () => {
    const wrong: unknown[] = [];
    boards.forEach((figures, board) => {
      const { after, plan } = press(figures);
      const cards = figureBoardCards(createFigureFlowNodes(after.nodes, (key) => key));
      const edges = createRelationshipFlowEdges(after, [], null);
      const nodes = cards.map(({ id, rect: { x, y, width, height } }) => ({
        ...{ id, width, height },
        position: { x, y },
      }));
      const onLabelClick = () => undefined;
      const drawn = positionGraphRelationshipEdgeLabels(nodes, edges, { onLabelClick, plan });
      const { cardCard, lineCard, lineOwnCard, labelCard, labelLabel } = measureOverlaps(
        cards,
        drawn,
      );
      const without = edges.length - plan.courses.size;
      const moved = press(after).after.nodes !== after.nodes;
      const found = { cardCard, lineCard, lineOwnCard, labelCard, labelLabel, without, moved };
      if (Object.values(found).some(Boolean)) wrong.push({ board, ...found });
    });
    expect(wrong).toEqual([]);
  }, 120_000);

  it("leaves pinned and hidden cards where they are", () => {
    const wrong: unknown[] = [];
    boards.forEach((figures, board) => {
      const nodes = figures.nodes.map((node, index): FigureNode => {
        if (index % 7 === 2) return { ...node, pinned: true };
        return index % 7 === 5 ? { ...node, type: "ort" } : node;
      });
      const stays = (node: FigureNode) => node.pinned || node.type === "ort";
      const hidden = new Set<FigureKind>(["ort"]);
      const { after } = press({ ...figures, nodes }, hidden);
      const kept = after.nodes.filter(stays);
      const same = JSON.stringify(kept) === JSON.stringify(nodes.filter(stays));
      const moved = press(after, hidden).after.nodes !== after.nodes;
      if (!same || moved) wrong.push({ board, same, moved });
    });
    expect(wrong).toEqual([]);
  }, 120_000);
});
