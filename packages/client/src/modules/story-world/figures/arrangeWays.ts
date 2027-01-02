import { getSmoothStepPath, Position } from "@xyflow/react";
import {
  type GraphPoint,
  type GraphRelationshipEdgeData,
  graphConnectionHandles,
  graphEdgeLabelSize,
  sampleGraphSmoothStepPath,
} from "../../graph";
import type { FigureNode, FigureState } from "../model";
import { cardRect, drawnBoard, segmentInside, straightRuns } from "./arrangeMeasure";
import { routeRoundCards } from "./arrangeRoutes";
import { belongsOnFigureBoard } from "./figureCanvasModel";
import { alignNodesToGrid, GRID_SIZE } from "./relationships";

/* T-663, prototype: three ways for "Anordnen". All are pure and use no random source. */

type Link = { from: number; to: number; directed: boolean; room: number };
type Spot = { x: number; y: number };

/** What `arrange` works on: the cards it may move and the relationships between them. */
function board(state: FigureState) {
  const cards = state.nodes.filter(belongsOnFigureBoard);
  const at = new Map(cards.map((card, index) => [card.id, index]));
  const links = state.edges.flatMap((edge): Link[] => {
    const from = at.get(edge.from);
    const to = at.get(edge.to);
    if (from === undefined || to === undefined || from === to) return [];
    const label = [edge.label, ...(edge.versions ?? []).map((version) => version.label)]
      .filter((text, index, list) => text && list.indexOf(text) === index)
      .join(" → ");
    const room = label ? graphEdgeLabelSize(label, edge.versions?.length ? 1 : 0).width : 0;
    return [{ from, to, directed: !!edge.directed, room }];
  });
  const linksOf = cards.map((_, card) => links.filter((l) => l.from === card || l.to === card));
  return { cards, links, linksOf };
}

const withPlaces = (state: FigureState, cards: FigureNode[], spots: Spot[]): FigureNode[] => {
  const places = new Map(cards.map((card, index) => [card.id, spots[index]]));
  return state.nodes.map((node) => {
    const spot = places.get(node.id);
    return spot ? { ...node, x: spot.x, y: spot.y } : node;
  });
};

const CORNER = /[LQ]([-\d.]+)[ ,]([-\d.]+)/g;

/** The corners of a line as React Flow draws it between these two cards today. */
function plainRoute(link: Link, a: FigureNode, b: FigureNode, pa: Spot, pb: Spot): GraphPoint[] {
  const source = { ...cardRect(a), ...pa };
  const target = { ...cardRect(b), ...pb };
  let side: "both" | "top" | "bottom" | "down" | "up" = "both";
  if (!link.directed) {
    const { source: handle, target: other } = graphConnectionHandles(
      { sourceId: "a", targetId: "b", directed: false },
      [
        { id: "a", ...pa },
        { id: "b", ...pb },
      ],
      GRID_SIZE,
    );
    side =
      handle === other
        ? handle === "neutral-top"
          ? "top"
          : "bottom"
        : handle === "neutral-bottom"
          ? "down"
          : "up";
  }
  const end = (rect: typeof source, position: Position) => ({
    x:
      position === Position.Left
        ? rect.x
        : position === Position.Right
          ? rect.x + rect.width
          : rect.x + rect.width / 2,
    y:
      position === Position.Top
        ? rect.y
        : position === Position.Bottom
          ? rect.y + rect.height
          : rect.y + rect.height / 2,
  });
  const leaves =
    side === "both"
      ? Position.Right
      : side === "down" || side === "bottom"
        ? Position.Bottom
        : Position.Top;
  const enters =
    side === "both"
      ? Position.Left
      : side === "down" || side === "top"
        ? Position.Top
        : Position.Bottom;
  const from = end(source, leaves);
  const to = end(target, enters);
  const [path] = getSmoothStepPath({
    sourceX: from.x,
    sourceY: from.y,
    sourcePosition: leaves,
    targetX: to.x,
    targetY: to.y,
    targetPosition: enters,
    borderRadius: 0,
  });
  const points = [from];
  for (const match of path.matchAll(CORNER)) points.push({ x: +match[1], y: +match[2] });
  points.push(to);
  return points;
}

const GAP = { x: 40, y: 48 };

/**
 * Way 1, "nudge": every card stays near where the author put it. Cards move one after the
 * other, by grid cells, as long as a move takes lines from under cards.
 */
export function arrangeByNudging(state: FigureState, reach = 6, rounds = 4): FigureNode[] {
  const { cards, links, linksOf } = board(state);
  const home = alignNodesToGrid(cards).map(({ x, y }) => ({ x, y }));
  const spots = home.map((spot) => ({ ...spot }));
  const sizes = cards.map((card) => cardRect(card));
  const route = (link: Link) =>
    plainRoute(link, cards[link.from], cards[link.to], spots[link.from], spots[link.to]);
  const routes = new Map(links.map((link) => [link, route(link)]));
  const under = (points: GraphPoint[], card: number) => {
    const rect = { ...sizes[card], ...spots[card] };
    for (let i = 1; i < points.length; i += 1) {
      if (segmentInside(points[i - 1], points[i], rect, -8)) return true;
    }
    return false;
  };
  const price = (card: number, limit = Number.POSITIVE_INFINITY) => {
    const spot = spots[card];
    const moved = Math.hypot(spot.x - home[card].x, spot.y - home[card].y);
    if (moved >= limit) return Number.POSITIVE_INFINITY;
    for (let other = 0; other < cards.length; other += 1) {
      if (other === card) continue;
      const a = sizes[card];
      const b = sizes[other];
      if (
        spot.x < spots[other].x + b.width + GAP.x &&
        spots[other].x < spot.x + a.width + GAP.x &&
        spot.y < spots[other].y + b.height + GAP.y &&
        spots[other].y < spot.y + a.height + GAP.y
      ) {
        return Number.POSITIVE_INFINITY;
      }
    }
    let hits = 0;
    let length = 0;
    for (const link of linksOf[card]) {
      const points = route(link);
      for (let other = 0; other < cards.length; other += 1) if (under(points, other)) hits += 1;
      if (hits * 1000 >= limit) return Number.POSITIVE_INFINITY;
      for (let i = 1; i < points.length; i += 1) {
        length += Math.abs(points[i].x - points[i - 1].x) + Math.abs(points[i].y - points[i - 1].y);
      }
    }
    for (const link of links) {
      if (link.from !== card && link.to !== card && under(routes.get(link) as GraphPoint[], card)) {
        hits += 1;
      }
    }
    return hits * 1000 + moved + length * 0.05;
  };
  for (let round = 0; round < rounds; round += 1) {
    let changed = false;
    for (let card = 0; card < cards.length; card += 1) {
      let best = spots[card];
      let bestPrice = price(card);
      if (bestPrice < 1000 && round > 0) continue;
      for (let column = -reach; column <= reach; column += 1) {
        for (let row = -reach; row <= reach; row += 1) {
          const spot = { x: home[card].x + column * GRID_SIZE, y: home[card].y + row * GRID_SIZE };
          spots[card] = spot;
          const next = price(card, bestPrice);
          if (next < bestPrice - 0.001) {
            best = spot;
            bestPrice = next;
            changed = true;
          }
        }
      }
      spots[card] = best;
      for (const link of linksOf[card]) routes.set(link, route(link));
    }
    if (!changed) break;
  }
  return withPlaces(state, cards, spots);
}

/** A fixed sequence, so that the same board always gives the same arrangement. */
function sequence(seed: number) {
  let value = seed;
  return () => {
    value = (value + 0x6d2b79f5) | 0;
    let t = Math.imul(value ^ (value >>> 15), 1 | value);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Distance of two places of the new arrangement: a column, a row. */
const PITCH = { x: 432, y: 240 };

/**
 * Way 2, "lay out anew": who belongs together stands together. Every connected group gets a
 * field of its own, cards change places in it until the lines are short and run to the right;
 * cards without a relationship stand in rows below.
 */
export function arrangeByRelations(state: FigureState): FigureNode[] {
  const { cards, links, linksOf } = board(state);
  const spots: Spot[] = cards.map(() => ({ x: 0, y: 0 }));
  const group = cards.map(() => -1);
  const groups: number[][] = [];
  cards.forEach((_, first) => {
    if (group[first] >= 0) return;
    const members = [first];
    group[first] = groups.length;
    for (const card of members) {
      for (const link of linksOf[card]) {
        const other = link.from === card ? link.to : link.from;
        if (group[other] >= 0) continue;
        group[other] = groups.length;
        members.push(other);
      }
    }
    groups.push(members);
  });
  const next = sequence(663);
  const fields = groups
    .filter((members) => members.length > 1)
    .map((members) => {
      // Some places stay free: a line finds its way through them.
      const places = Math.ceil(members.length * 1.3) + 1;
      const columns = Math.max(2, Math.round(Math.sqrt(places * 0.9)));
      const rows = Math.ceil(places / columns);
      const size = columns * rows;
      const cardAt = new Int32Array(size).fill(-1);
      const placeOf = new Map<number, number>();
      const order = [...members];
      order.forEach((card, index) => {
        cardAt[index] = card;
        placeOf.set(card, index);
      });
      const inside = links.filter((link) => placeOf.has(link.from));
      const price = (link: Link) => {
        const a = placeOf.get(link.from) as number;
        const b = placeOf.get(link.to) as number;
        const dx = (b % columns) - (a % columns);
        const dy = ((b / columns) | 0) - ((a / columns) | 0);
        const far = Math.abs(dx) + Math.abs(dy);
        // A directed line leaves to the right and enters from the left.
        const against = link.directed ? (dx > 0 ? 0 : 3 + Math.abs(dx)) : dy === 0 ? 2 : 0;
        return far * far + against * 2;
      };
      const around = (card: number) =>
        card < 0 ? 0 : linksOf[card].reduce((sum, link) => sum + price(link), 0);
      const swap = (a: number, b: number) => {
        const first = cardAt[a];
        const second = cardAt[b];
        cardAt[a] = second;
        cardAt[b] = first;
        if (second >= 0) placeOf.set(second, a);
        if (first >= 0) placeOf.set(first, b);
      };
      const steps = Math.min(400_000, 4000 * members.length);
      let heat = inside.length ? 20 : 0;
      const cooling = (0.05 / 20) ** (1 / steps);
      for (let step = 0; step < steps; step += 1) {
        const a = (next() * size) | 0;
        const b = (next() * size) | 0;
        heat *= cooling;
        if (a === b || (cardAt[a] < 0 && cardAt[b] < 0)) continue;
        const before = around(cardAt[a]) + around(cardAt[b]);
        swap(a, b);
        const change = around(cardAt[a]) + around(cardAt[b]) - before;
        if (change > 0 && next() >= Math.exp(-change / heat)) swap(a, b);
      }
      // Rows and columns nobody stands in are given up.
      const used = (of: (place: number) => number) =>
        [...new Set([...placeOf.values()].map(of))].sort((one, other) => one - other);
      const usedColumns = used((place) => place % columns);
      const usedRows = used((place) => (place / columns) | 0);
      const cells = new Map(
        [...placeOf].map(([card, place]) => [
          card,
          {
            column: usedColumns.indexOf(place % columns),
            row: usedRows.indexOf((place / columns) | 0),
          },
        ]),
      );
      return { members, columns: usedColumns.length, rows: usedRows.length, cells };
    })
    .sort((a, b) => b.members.length - a.members.length);

  const left = Math.min(...cards.map((card) => card.x));
  const top = Math.min(...cards.map((card) => card.y));
  const start = { x: Math.round(left / 48) * 48, y: Math.round(top / 48) * 48 };
  const width = Math.max(4, ...fields.map((field) => field.columns));
  let column = 0;
  let row = 0;
  let high = 0;
  for (const field of fields) {
    if (column && column + field.columns > width) {
      row += high;
      column = 0;
      high = 0;
    }
    for (const [card, cell] of field.cells) {
      spots[card] = {
        x: start.x + (column + cell.column) * PITCH.x,
        y: start.y + (row + cell.row) * PITCH.y,
      };
    }
    column += field.columns;
    high = Math.max(high, field.rows);
  }
  row += high;
  groups
    .filter((members) => members.length === 1)
    .forEach(([card], index) => {
      spots[card] = {
        x: start.x + (index % width) * PITCH.x,
        y: start.y + (row + ((index / width) | 0)) * PITCH.y,
      };
    });
  return withPlaces(state, cards, spots);
}

/** Lanes of 24 a gap between two rows or columns of cards may grow to. */
const MOST_LANES = 24;

/**
 * The free bands between the rows (or columns) of the whole board and how much each has to grow
 * for the lines that run in it side by side.
 */
function crowdedBands(figures: FigureNode[], routes: GraphPoint[][], level: boolean) {
  const spans = figures
    .map(cardRect)
    .map((card) => (level ? [card.y, card.y + card.height] : [card.x, card.x + card.width]))
    .sort((a, b) => a[0] - b[0]);
  const runs = routes.flatMap((points) => straightRuns(points)).filter((r) => r.level === level);
  const grow = new Map<number, number>();
  let end = spans[0]?.[1] ?? 0;
  for (const [from, to] of spans) {
    if (from > end) {
      const ends = runs
        .filter((run) => run.at > end && run.at < from)
        .flatMap((run): [number, number][] => [
          [run.from, 1],
          [run.to, -1],
        ])
        .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      let now = 0;
      let most = 0;
      for (const [, step] of ends) {
        now += step;
        most = Math.max(most, now);
      }
      const lanes = Math.floor((from - end) / 24) - 1;
      const wanted = Math.min(most, MOST_LANES) - lanes;
      if (wanted > 0) grow.set(from, Math.ceil(wanted / 2) * GRID_SIZE);
    }
    end = Math.max(end, to);
  }
  return grow;
}

const pushed = (value: number, gaps: ReadonlyMap<number, number>) => {
  let result = value;
  for (const [from, room] of gaps) if (value >= from) result += room;
  return result;
};

/**
 * Way 3, "lines go round": the cards stay as today's "Anordnen" leaves them. Only where a label
 * finds no room between two cards does everything beyond that gap move on by whole grid cells,
 * so rows, columns and neighbours stay as the author arranged them.
 */
export function arrangeWithRoom(state: FigureState): FigureNode[] {
  // Only what the board shows: a map sheet is a node too, and made its neighbours give way.
  const cards = state.nodes.filter(belongsOnFigureBoard);
  return makeRoom({ ...state, nodes: withPlaces(state, cards, alignNodesToGrid(cards)) });
}

export function makeRoom(state: FigureState, rounds = 4): FigureNode[] {
  let nodes = state.nodes;
  for (let round = 0; round < rounds; round += 1) {
    const { figures, edges } = drawnBoard(
      { ...state, nodes },
      state.timeline ?? [],
      routeRoundCards,
    );
    const routes = edges.map((edge) =>
      sampleGraphSmoothStepPath((edge.data as GraphRelationshipEdgeData).pathData ?? ""),
    );
    const rows = round ? new Map<number, number>() : crowdedBands(figures, routes, true);
    const gaps = round ? new Map<number, number>() : crowdedBands(figures, routes, false);
    for (const edge of edges) {
      const { labelPlacement: at, labelSize: size } = edge.data as GraphRelationshipEdgeData;
      if (!at || !size) continue;
      const covered = figures.filter((figure) => {
        const card = cardRect(figure);
        return (
          Math.abs(at.x - card.x - card.width / 2) < (size.width + card.width) / 2 &&
          Math.abs(at.y - card.y - card.height / 2) < (size.height + card.height) / 2
        );
      });
      if (!covered.length) continue;
      // The card to the right of the label, with all that stands right of it, makes room.
      const beyond = Math.min(
        ...figures
          .filter((figure) => {
            const card = cardRect(figure);
            return card.x + card.width / 2 > at.x && Math.abs(at.y - card.y - card.height / 2) < 96;
          })
          .map((figure) => figure.x),
      );
      const before = Math.max(
        ...figures
          .map(cardRect)
          .filter(
            (card) =>
              card.x + card.width / 2 <= at.x && Math.abs(at.y - card.y - card.height / 2) < 96,
          )
          .map((card) => card.x + card.width),
      );
      if (!Number.isFinite(beyond) || !Number.isFinite(before)) continue;
      const missing = size.width + 72 - (beyond - before);
      const steps = Math.max(1, Math.ceil(missing / GRID_SIZE)) * GRID_SIZE;
      gaps.set(beyond, Math.max(gaps.get(beyond) ?? 0, steps));
    }
    if (!gaps.size && !rows.size) break;
    nodes = nodes.map((node) => ({
      ...node,
      x: pushed(node.x, gaps),
      y: pushed(node.y, rows),
    }));
  }
  return nodes;
}

export type ArrangeWay = "today" | "nudge" | "round" | "anew";

/** The way the prototype board uses: `localStorage["t663-way"]`, today's without it. */
export function prototypeWay(): ArrangeWay {
  const way = typeof localStorage === "undefined" ? null : localStorage.getItem("t663-way");
  return way === "nudge" || way === "round" || way === "anew" ? way : "today";
}

export const roundCards = (way: ArrangeWay) => way === "round" || way === "anew";

/** Cards in `fixed` keep their place; a card that came to lie on one of them gives way. */
function giveWay(before: FigureNode[], after: FigureNode[], fixed: ReadonlySet<string>) {
  const own = new Map(before.map((node) => [node.id, node]));
  const placed = before.filter((node) => fixed.has(node.id)).map(cardRect);
  return after.map((node) => {
    const home = own.get(node.id);
    if (!home || !belongsOnFigureBoard(node) || fixed.has(node.id)) return home ?? node;
    const size = cardRect(node);
    let spot = { x: node.x, y: node.y };
    search: for (let ring = 0; ring < 60; ring += 1) {
      for (let column = -ring; column <= ring; column += 1) {
        for (let row = -ring; row <= ring; row += 1) {
          if (Math.max(Math.abs(column), Math.abs(row)) !== ring) continue;
          spot = { x: node.x + column * GRID_SIZE, y: node.y + row * GRID_SIZE };
          const free = placed.every(
            (card) =>
              spot.x >= card.x + card.width + GAP.x ||
              card.x >= spot.x + size.width + GAP.x ||
              spot.y >= card.y + card.height + GAP.y ||
              card.y >= spot.y + size.height + GAP.y,
          );
          if (free) break search;
        }
      }
    }
    placed.push({ ...size, ...spot });
    return { ...node, ...spot };
  });
}

/**
 * What a press of "Anordnen" gives. `hidden` are the cards the board does not show (T-664):
 * like pinned ones they stay where they are, and no other card comes to lie on them.
 */
export function arrange(
  state: FigureState,
  way: ArrangeWay,
  hidden: ReadonlySet<string> = new Set(),
): FigureNode[] {
  if (way === "today") return alignNodesToGrid(state.nodes);
  const fixed = new Set(
    state.nodes.filter((node) => node.pinned || hidden.has(node.id)).map((node) => node.id),
  );
  const arranged =
    way === "nudge"
      ? arrangeByNudging(state)
      : way === "round"
        ? arrangeWithRoom(state)
        : makeRoom({ ...state, nodes: arrangeByRelations(state) });
  return fixed.size ? giveWay(state.nodes, arranged, fixed) : arranged;
}
