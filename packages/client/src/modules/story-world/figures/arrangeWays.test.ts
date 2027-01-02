import { describe, expect, it } from "vitest";
import { buildExampleWorld } from "../../../../../../tests/world/index.mjs";
import type { FigureState } from "../model";
import { cardRect, drawnBoard, measureOverlaps } from "./arrangeMeasure";
import { routeRoundCards } from "./arrangeRoutes";
import { type ArrangeWay, arrange, roundCards } from "./arrangeWays";

const world = (...include: string[]) =>
  (buildExampleWorld("de", { include } as never) as { figures: FigureState }).figures;
const measured = (state: FigureState, way: ArrangeWay) => {
  const { figures, edges } = drawnBoard(
    state,
    state.timeline ?? [],
    roundCards(way) ? routeRoundCards : undefined,
  );
  return measureOverlaps(figures, edges);
};

describe.each([
  ["example", world("base")],
  ["large", world("base", "large")],
] as const)("arranging the %s world (T-663 prototype)", (_, state) => {
  it.each(["round", "anew"] as const)(
    "%s covers no card, and is the same every time",
    (way) => {
      const nodes = arrange(state, way);
      const result = measured({ ...state, nodes }, way);
      expect(result).toMatchObject({ cardCard: 0, lineCard: 0, lineOwnCard: 0, labelCard: 0 });
      expect(arrange(state, way)).toEqual(nodes);
    },
    120_000,
  );
});

it.each(["nudge", "round", "anew"] as const)(
  "%s leaves pinned and hidden cards where they are and lays nothing on them",
  (way) => {
    const base = world("base");
    const state = {
      ...base,
      nodes: base.nodes.map((node) => (node.id === "mara" ? { ...node, pinned: true } : node)),
    };
    const nodes = arrange(state, way, new Set(["gilde"]));
    for (const id of ["mara", "gilde"]) {
      const place = (list: typeof nodes) => {
        const node = list.find((candidate) => candidate.id === id);
        return node && cardRect(node);
      };
      expect(place(nodes)).toEqual(place(state.nodes));
    }
    const result = measured({ ...state, nodes }, way);
    expect(result.cardCard).toBe(0);
  },
);
