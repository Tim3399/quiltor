import type { Edge } from "@xyflow/react";
import { GRAPH_CONNECTION_HANDLES, type GraphPoint, type GraphRect } from "../../graph";
import type { FigureNode } from "../model";
import { cardRect } from "./arrangeMeasure";

/*
 * Lines that go round the cards (T-663, way 3, prototype). Every line looks for its course on a
 * net of lanes 24 apart; a lane inside a card does not exist, a lane another line already took
 * is dear. A card on the 48 grid has its middle on a lane and 20 or 24 of air to the next one.
 */
const LANE = 24;
const LANE_X = 4;
const MARGIN = 14;
const BORDER = 8;
const COST = { bend: 40, crossing: 14, shared: 48 };
const RADIUS = 6;
/** Per cell; above LANE the search runs straighter at its goal: faster, and a line may bend once more. */
const HASTE = 38;

/** States in order of a whole-numbered price: one list per price, read from the cheapest on. */
class PriceQueue {
  private readonly lists: number[][] = [];
  private cheapest = 0;
  private count = 0;
  get size() {
    return this.count;
  }
  push(price: number, state: number) {
    const list = this.lists[price];
    if (list) list.push(state);
    else this.lists[price] = [state];
    if (price < this.cheapest || !this.count) this.cheapest = price;
    this.count += 1;
  }
  pop(): number {
    while (!this.lists[this.cheapest]?.length) this.cheapest += 1;
    this.count -= 1;
    return this.lists[this.cheapest].pop() as number;
  }
}

type Anchor = { point: GraphPoint; dx: number; dy: number };

function anchor(rect: GraphRect, handle: string | null | undefined): Anchor {
  const middle = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  switch (handle) {
    case GRAPH_CONNECTION_HANDLES.incoming:
      return { point: { x: rect.x, y: middle.y }, dx: -1, dy: 0 };
    case GRAPH_CONNECTION_HANDLES.neutralTop:
      return { point: { x: middle.x, y: rect.y }, dx: 0, dy: -1 };
    case GRAPH_CONNECTION_HANDLES.neutralBottom:
      return { point: { x: middle.x, y: rect.y + rect.height }, dx: 0, dy: 1 };
    default:
      return { point: { x: rect.x + rect.width, y: middle.y }, dx: 1, dy: 0 };
  }
}

/** The course as SVG path data, its corners rounded as React Flow rounds them. */
function pathData(points: GraphPoint[]): string {
  const round = (value: number) => Math.round(value * 100) / 100;
  let data = `M${round(points[0].x)} ${round(points[0].y)}`;
  for (let index = 1; index < points.length - 1; index += 1) {
    const [a, b, c] = [points[index - 1], points[index], points[index + 1]];
    const before = Math.hypot(b.x - a.x, b.y - a.y);
    const after = Math.hypot(c.x - b.x, c.y - b.y);
    const r = Math.min(RADIUS, before / 2, after / 2);
    const from = { x: b.x + ((a.x - b.x) / before) * r, y: b.y + ((a.y - b.y) / before) * r };
    const to = { x: b.x + ((c.x - b.x) / after) * r, y: b.y + ((c.y - b.y) / after) * r };
    data += `L${round(from.x)} ${round(from.y)}Q${round(b.x)} ${round(b.y)} ${round(to.x)} ${round(to.y)}`;
  }
  const last = points[points.length - 1];
  return `${data}L${round(last.x)} ${round(last.y)}`;
}

function corners(points: GraphPoint[]): GraphPoint[] {
  const result: GraphPoint[] = [];
  for (const point of points) {
    const last = result.at(-1);
    if (last && last.x === point.x && last.y === point.y) continue;
    const before = result.at(-2);
    if (
      last &&
      before &&
      ((before.x === last.x && last.x === point.x) || (before.y === last.y && last.y === point.y))
    ) {
      result[result.length - 1] = point;
    } else result.push(point);
  }
  return result;
}

const DX = [1, 0, -1, 0];
const DY = [0, 1, 0, -1];

/** The same edges, each with a course round the cards in `data.route`. */
export function routeRoundCards(figures: FigureNode[], edges: Edge[]): Edge[] {
  if (!figures.length) return edges;
  const rects = new Map(figures.map((figure) => [figure.id, cardRect(figure)]));
  const all = [...rects.values()];
  const left = Math.floor(Math.min(...all.map((r) => r.x)) / LANE) - BORDER;
  const top = Math.floor(Math.min(...all.map((r) => r.y)) / LANE) - BORDER;
  const right = Math.ceil(Math.max(...all.map((r) => r.x + r.width)) / LANE) + BORDER;
  const bottom = Math.ceil(Math.max(...all.map((r) => r.y + r.height)) / LANE) + BORDER;
  const columns = right - left + 1;
  const rows = bottom - top + 1;
  const xOf = (column: number) => (column + left) * LANE + LANE_X;
  const yOf = (row: number) => (row + top) * LANE;
  const columnOf = (x: number) => Math.round((x - LANE_X) / LANE) - left;
  const rowOf = (y: number) => Math.round(y / LANE) - top;
  const size = columns * rows;
  const blocked = new Uint8Array(size);
  for (const rect of all) {
    for (let column = 0; column < columns; column += 1) {
      const x = xOf(column);
      if (x <= rect.x - MARGIN || x >= rect.x + rect.width + MARGIN) continue;
      for (let row = 0; row < rows; row += 1) {
        const y = yOf(row);
        if (y > rect.y - MARGIN && y < rect.y + rect.height + MARGIN) {
          blocked[row * columns + column] = 1;
        }
      }
    }
  }
  // Lines lying in the lane from a cell to its right / lower neighbour.
  const across = new Uint8Array(size);
  const down = new Uint8Array(size);
  const states = size * 4;
  const cost = new Float64Array(states);
  const seen = new Int32Array(states).fill(-1);
  const closed = new Int32Array(states).fill(-1);
  const from = new Int32Array(states);

  /** The first free lane cell in front of a handle. */
  const port = ({ point, dx, dy }: Anchor) => {
    let column = columnOf(point.x + dx * 20);
    let row = rowOf(point.y + dy * 24);
    for (let step = 0; step < 4; step += 1) {
      const inside = column >= 0 && row >= 0 && column < columns && row < rows;
      if (inside && !blocked[row * columns + column]) return row * columns + column;
      column += dx;
      row += dy;
    }
    return -1;
  };
  const search = (source: Anchor, target: Anchor, run: number): number[] | null => {
    const start = port(source);
    const goal = port(target);
    if (start < 0 || goal < 0) return null;
    const goalColumn = goal % columns;
    const goalRow = (goal / columns) | 0;
    const startDirection = source.dx === 1 ? 0 : source.dy === 1 ? 1 : source.dx === -1 ? 2 : 3;
    // Into the card: against the way its handle points.
    const goalDirection = target.dx === -1 ? 0 : target.dy === -1 ? 1 : target.dx === 1 ? 2 : 3;
    const open = new PriceQueue();
    const ahead = (cell: number) =>
      (Math.abs((cell % columns) - goalColumn) + Math.abs(((cell / columns) | 0) - goalRow)) *
      HASTE;
    const first = start * 4 + startDirection;
    cost[first] = 0;
    seen[first] = run;
    from[first] = -1;
    open.push(ahead(start), first);
    while (open.size) {
      const state = open.pop();
      if (closed[state] === run) continue;
      closed[state] = run;
      const cell = state >> 2;
      const direction = state & 3;
      if (cell === goal && direction === goalDirection) {
        const cells: number[] = [];
        for (let at = state; at >= 0; at = from[at]) cells.push(at >> 2);
        return cells.reverse();
      }
      const column = cell % columns;
      const row = (cell / columns) | 0;
      for (let turn = 0; turn < 4; turn += 1) {
        if (turn === ((direction + 2) & 3)) continue;
        // A turn on the spot, so that the last cell can be left towards the card.
        if (turn !== direction) {
          const next = cell * 4 + turn;
          const price = cost[state] + COST.bend;
          if (closed[next] !== run && (seen[next] !== run || price < cost[next])) {
            cost[next] = price;
            seen[next] = run;
            from[next] = state;
            open.push(price + ahead(cell), next);
          }
          continue;
        }
        const nextColumn = column + DX[turn];
        const nextRow = row + DY[turn];
        if (nextColumn < 0 || nextRow < 0 || nextColumn >= columns || nextRow >= rows) continue;
        const nextCell = nextRow * columns + nextColumn;
        if (blocked[nextCell]) continue;
        const lane = Math.min(cell, nextCell);
        const horizontal = turn === 0 || turn === 2;
        const taken = horizontal ? across[lane] : down[lane];
        const crossed = horizontal
          ? down[nextCell] && nextRow > 0 && down[nextCell - columns]
          : across[nextCell] && nextColumn > 0 && across[nextCell - 1];
        const price = cost[state] + LANE + taken * COST.shared + (crossed ? COST.crossing : 0);
        const next = nextCell * 4 + turn;
        if (closed[next] !== run && (seen[next] !== run || price < cost[next])) {
          cost[next] = price;
          seen[next] = run;
          from[next] = state;
          open.push(price + ahead(nextCell), next);
        }
      }
    }
    return null;
  };
  const lay = (cells: readonly number[], amount: 1 | -1) => {
    for (let index = 1; index < cells.length; index += 1) {
      const a = cells[index - 1];
      const b = cells[index];
      if (a === b) continue;
      const lanes = Math.abs(a - b) === 1 ? across : down;
      const lane = Math.min(a, b);
      if (amount > 0 ? lanes[lane] < 255 : lanes[lane] > 0) lanes[lane] += amount;
    }
  };

  const shares = (cells: readonly number[]) =>
    cells.some((cell, index) => {
      const last = cells[index - 1];
      if (!index || last === cell) return false;
      return (Math.abs(cell - last) === 1 ? across : down)[Math.min(cell, last)] > 1;
    });

  const jobs = edges
    .flatMap((edge, index) => {
      const a = rects.get(edge.source);
      const b = rects.get(edge.target);
      if (!a || !b) return [];
      const source = anchor(a, edge.sourceHandle);
      const target = anchor(b, edge.targetHandle);
      const length =
        Math.abs(source.point.x - target.point.x) + Math.abs(source.point.y - target.point.y);
      return [{ edge, index, source, target, length }];
    })
    .sort((a, b) => a.length - b.length || a.index - b.index);
  const found = new Map<string, number[]>();
  let run = 0;
  for (let round = 0; round < 2; round += 1) {
    for (const { edge, source, target } of jobs) {
      const before = found.get(edge.id);
      // Later lines may lie on an earlier one: only those look for another course.
      if (before && !shares(before)) continue;
      if (before) lay(before, -1);
      const cells = search(source, target, run);
      run += 1;
      if (!cells) continue;
      found.set(edge.id, cells);
      lay(cells, 1);
    }
  }
  const routes = new Map<string, string>();
  for (const { edge, source, target } of jobs) {
    const cells = found.get(edge.id);
    if (!cells) continue;
    const lanes = cells.map((cell) => ({ x: xOf(cell % columns), y: yOf((cell / columns) | 0) }));
    // A card off the grid: its handle lies between two lanes, the line steps over in front of it.
    const join = (end: Anchor, lane: GraphPoint): GraphPoint =>
      end.dx ? { x: lane.x, y: end.point.y } : { x: end.point.x, y: lane.y };
    const points = corners([
      source.point,
      join(source, lanes[0]),
      ...lanes,
      join(target, lanes[lanes.length - 1]),
      target.point,
    ]);
    routes.set(edge.id, pathData(points));
  }
  return edges.map((edge) => {
    const route = routes.get(edge.id);
    return route ? { ...edge, data: { ...edge.data, route } } : edge;
  });
}
