import { GRAPH_CONNECTION_HANDLES } from "./connectionModel";
import type { GraphPoint, GraphRect } from "./edgeLabelPlacement";

/*
 * Lines that go round the cards (T-663). Every line looks for its course on a net of lanes LANE
 * apart: a lane inside a card does not exist, and a lane another line already took is dear, so
 * lines run side by side while there is room. Nothing here knows React or React Flow: the same
 * code runs in the page and in a worker.
 *
 * The courses are worked out for cards at their full size. A board that draws its cards smaller
 * or wider at some zooms keeps the courses, and only the two ends follow the card (`drawCourse`).
 */

/** What a line must go round, and where its ends are fixed. */
export type CourseCard = {
  id: string;
  rect: GraphRect;
  /** What hangs below the card (the guests of a place); a line goes round it as well. */
  below?: number;
};

export type CourseLine = {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string | null;
  targetHandle?: string | null;
};

/** A course found, in a form that can be sent to a worker and be taken up again later. */
export type LineCourse = {
  /** Both ends as they were; a line whose ends are still these may keep its course. */
  ends: string;
  /** The corners on the net, as column and row in turn. */
  corners: readonly number[];
  /** Whether the line leaves its source, and reaches its target, on a level. */
  level: readonly [boolean, boolean];
};

/** The courses by line id. A line without one is drawn as React Flow draws it. */
type LineCourses = ReadonlyMap<string, LineCourse>;

/** The courses of a board and the room of the cards they were found for, by card id. */
export type CoursePlan = {
  courses: LineCourses;
  cards: ReadonlyMap<string, GraphRect>;
  /** What hangs below the cards that have something there. */
  below: ReadonlyMap<string, number>;
};

/** A card on the board's 48 grid has its middle on a lane and 20 or 24 units to the next one. */
export const LANE = 24;
const LANE_X_OFFSET = 4;
/** No lane runs closer to a card than this. */
const MARGIN = 14;
/** Lanes round the outermost cards. */
const BORDER = 8;
/** Prices in canvas units of way: whole numbers, see PriceQueue. */
const BEND_PRICE = 40;
const CROSSING_PRICE = 14;
const SHARED_PRICE = 48;
/** What a lane cell counts as on the way still to go: above LANE the search runs straighter at
 *  its goal and looks at far fewer cells, and a line may bend once more than it had to. */
const AHEAD_PRICE = 38;
const CORNER_RADIUS = 6;
/** When more lines than this share of the board need a new course, all of them get one. */
const START_OVER_SHARE = 0.5;
/** A board spread so wide that its net would be larger keeps React Flow's lines. */
const MAX_CELLS = 1_500_000;

const grown = (array: Int32Array, least: number): Int32Array<ArrayBuffer> => {
  const larger = new Int32Array(Math.max(least, array.length * 2));
  larger.set(array);
  return larger;
};

/**
 * States in order of a whole-numbered price: one chain per price, read from the cheapest on, the
 * newest first. A board has millions of them, so they lie in arrays that every search uses again.
 */
class PriceQueue {
  /** By price, the newest entry of its chain, counted from 1; 0 for none. */
  private chains = new Int32Array(4096);
  /** By entry, the one before it in its chain, and its state. */
  private before = new Int32Array(4096);
  private states = new Int32Array(4096);
  private entries = 0;
  private cheapest = 0;
  private dearest = -1;
  private count = 0;

  get size() {
    return this.count;
  }

  clear() {
    this.chains.fill(0, 0, this.dearest + 1);
    this.entries = 0;
    this.cheapest = 0;
    this.dearest = -1;
    this.count = 0;
  }

  push(price: number, state: number) {
    this.entries += 1;
    const entry = this.entries;
    if (price >= this.chains.length) this.chains = grown(this.chains, price + 1);
    if (entry >= this.states.length) {
      this.before = grown(this.before, entry + 1);
      this.states = grown(this.states, entry + 1);
    }
    this.before[entry] = this.chains[price] ?? 0;
    this.states[entry] = state;
    this.chains[price] = entry;
    if (price < this.cheapest || this.count === 0) this.cheapest = price;
    if (price > this.dearest) this.dearest = price;
    this.count += 1;
  }

  /** Only while there is a state left. */
  pop(): number {
    while (!this.chains[this.cheapest]) this.cheapest += 1;
    const entry = this.chains[this.cheapest] ?? 0;
    this.chains[this.cheapest] = this.before[entry] ?? 0;
    this.count -= 1;
    return this.states[entry] ?? 0;
  }
}

/** Right, down, left, up. */
const DIRECTION_X = [1, 0, -1, 0] as const;
const DIRECTION_Y = [0, 1, 0, -1] as const;

/** Where a line meets its card, and the direction that leads away from the card there. */
type End = { card: string; point: GraphPoint; away: number };

function lineEnd(
  { id, rect }: CourseCard,
  handle: string | null | undefined,
  source: boolean,
): End {
  const middleX = rect.x + rect.width / 2;
  const middleY = rect.y + rect.height / 2;
  const right = { card: id, point: { x: rect.x + rect.width, y: middleY }, away: 0 };
  const left = { card: id, point: { x: rect.x, y: middleY }, away: 2 };
  switch (handle) {
    case GRAPH_CONNECTION_HANDLES.outgoing:
      return right;
    case GRAPH_CONNECTION_HANDLES.incoming:
      return left;
    case GRAPH_CONNECTION_HANDLES.neutralBottom:
      return { card: id, point: { x: middleX, y: rect.y + rect.height }, away: 1 };
    case GRAPH_CONNECTION_HANDLES.neutralTop:
      return { card: id, point: { x: middleX, y: rect.y }, away: 3 };
    default:
      return source ? right : left;
  }
}

/** The card with what hangs below it: what a line goes round. */
const obstacle = ({ rect, below = 0 }: CourseCard): GraphRect =>
  below ? { ...rect, height: rect.height + below } : rect;

/** The lanes of one board, which cards block and which lines took them. */
class LaneNet {
  readonly columns: number;
  readonly rows: number;
  private readonly left: number;
  private readonly top: number;
  private readonly blocked: Uint8Array;
  /** Lines in the lane from a cell to its right and to its lower neighbour. */
  private readonly across: Uint8Array;
  private readonly down: Uint8Array;
  private readonly cost: Int32Array;
  private readonly cameFrom: Int32Array;
  /** The search that last wrote a state, and the one that settled it. */
  private readonly seen: Int32Array;
  private readonly settled: Int32Array;
  private readonly open = new PriceQueue();
  private run = 0;

  private constructor(left: number, top: number, columns: number, rows: number) {
    this.left = left;
    this.top = top;
    this.columns = columns;
    this.rows = rows;
    const cells = columns * rows;
    this.blocked = new Uint8Array(cells);
    this.across = new Uint8Array(cells);
    this.down = new Uint8Array(cells);
    this.cost = new Int32Array(cells * 4);
    this.cameFrom = new Int32Array(cells * 4);
    this.seen = new Int32Array(cells * 4);
    this.settled = new Int32Array(cells * 4);
  }

  /** Null for a board without cards, with a place that is no number, or spread too wide. */
  static of(cards: readonly CourseCard[]): LaneNet | null {
    let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const card of cards) {
      const rect = obstacle(card);
      left = Math.min(left, rect.x);
      top = Math.min(top, rect.y);
      right = Math.max(right, rect.x + rect.width);
      bottom = Math.max(bottom, rect.y + rect.height);
    }
    const firstColumn = Math.floor(left / LANE) - BORDER;
    const firstRow = Math.floor(top / LANE) - BORDER;
    const columns = Math.ceil(right / LANE) + BORDER - firstColumn + 1;
    const rows = Math.ceil(bottom / LANE) + BORDER - firstRow + 1;
    if (!(columns * rows <= MAX_CELLS)) return null;
    const net = new LaneNet(firstColumn, firstRow, columns, rows);
    for (const card of cards) net.block(obstacle(card));
    return net;
  }

  private block(rect: GraphRect) {
    const first = Math.floor((rect.x - MARGIN - LANE_X_OFFSET) / LANE) + 1 - this.left;
    const last = Math.ceil((rect.x + rect.width + MARGIN - LANE_X_OFFSET) / LANE) - 1 - this.left;
    const from = Math.floor((rect.y - MARGIN) / LANE) + 1 - this.top;
    const to = Math.ceil((rect.y + rect.height + MARGIN) / LANE) - 1 - this.top;
    for (let row = from; row <= to; row += 1) {
      this.blocked.fill(1, row * this.columns + first, row * this.columns + last + 1);
    }
  }

  /** Marks the cells in and round a place a card has left. */
  clear(rect: GraphRect, cells: Uint8Array) {
    const reach = 2 * LANE;
    for (let row = 0; row < this.rows; row += 1) {
      const y = (row + this.top) * LANE;
      if (y < rect.y - reach || y > rect.y + rect.height + reach) continue;
      for (let column = 0; column < this.columns; column += 1) {
        const x = (column + this.left) * LANE + LANE_X_OFFSET;
        if (x < rect.x - reach || x > rect.x + rect.width + reach) continue;
        cells[row * this.columns + column] = 1;
      }
    }
  }

  /** The first free cell in front of a handle; -1 where cards leave none. */
  private port({ point, away }: End): number {
    const dx = DIRECTION_X[away] ?? 0;
    const dy = DIRECTION_Y[away] ?? 0;
    let column = Math.round((point.x + dx * 20 - LANE_X_OFFSET) / LANE) - this.left;
    let row = Math.round(point.y / LANE) + dy - this.top;
    for (let step = 0; step < 4; step += 1) {
      const inside = column >= 0 && row >= 0 && column < this.columns && row < this.rows;
      if (inside && !this.blocked[row * this.columns + column]) return row * this.columns + column;
      column += dx;
      row += dy;
    }
    return -1;
  }

  /** The cheapest way from one end to the other, as its corner cells; null where there is none. */
  search(source: End, target: End): number[] | null {
    const start = this.port(source);
    const goal = this.port(target);
    if (start < 0 || goal < 0) return null;
    const { columns, rows, blocked, across, down } = this;
    const [cost, cameFrom, seen, settled] = [this.cost, this.cameFrom, this.seen, this.settled];
    this.run += 1;
    const run = this.run;
    const goalColumn = goal % columns;
    const goalRow = Math.floor(goal / columns);
    const goalState = goal * 4 + ((target.away + 2) % 4);
    const open = this.open;
    open.clear();
    const ahead = (column: number, row: number) =>
      (Math.abs(column - goalColumn) + Math.abs(row - goalRow)) * AHEAD_PRICE;
    const reach = (state: number, price: number, from: number, column: number, row: number) => {
      if (settled[state] === run || (seen[state] === run && price >= (cost[state] ?? 0))) return;
      cost[state] = price;
      seen[state] = run;
      cameFrom[state] = from;
      open.push(price + ahead(column, row), state);
    };
    reach(start * 4 + source.away, 0, -1, start % columns, Math.floor(start / columns));
    while (open.size) {
      const state = open.pop();
      if (settled[state] === run) continue;
      settled[state] = run;
      if (state === goalState) return this.corners(state);
      const cell = state >> 2;
      const direction = state & 3;
      const column = cell % columns;
      const row = (cell - column) / columns;
      const price = cost[state] ?? 0;
      reach(cell * 4 + ((direction + 1) & 3), price + BEND_PRICE, state, column, row);
      reach(cell * 4 + ((direction + 3) & 3), price + BEND_PRICE, state, column, row);
      const nextColumn = column + (DIRECTION_X[direction] ?? 0);
      const nextRow = row + (DIRECTION_Y[direction] ?? 0);
      if (nextColumn < 0 || nextRow < 0 || nextColumn >= columns || nextRow >= rows) continue;
      const next = nextRow * columns + nextColumn;
      if (blocked[next]) continue;
      const level = (direction & 1) === 0;
      const lane = Math.min(cell, next);
      const taken = (level ? across[lane] : down[lane]) ?? 0;
      const crossed = level
        ? down[next] && nextRow > 0 && down[next - columns]
        : across[next] && nextColumn > 0 && across[next - 1];
      reach(
        next * 4 + direction,
        price + LANE + taken * SHARED_PRICE + (crossed ? CROSSING_PRICE : 0),
        state,
        nextColumn,
        nextRow,
      );
    }
    return null;
  }

  private corners(goal: number): number[] {
    const corners = [goal >> 2];
    let state = goal;
    for (;;) {
      const before = this.cameFrom[state] ?? -1;
      // A turn stays in its cell: that cell is a corner.
      if (before < 0 || before >> 2 === state >> 2) corners.push(state >> 2);
      if (before < 0) break;
      state = before;
    }
    return corners.reverse().filter((cell, index, all) => cell !== all[index - 1]);
  }

  /** Every cell from corner to corner, with the lane that leads to it; stops when told to. */
  private walk(
    corners: readonly number[],
    visit: (cell: number, lanes: Uint8Array | null, lane: number) => boolean,
  ) {
    for (let index = 0; index < corners.length; index += 1) {
      const to = corners[index] ?? 0;
      const from = corners[index - 1];
      if (from === undefined) {
        if (!visit(to, null, 0)) return false;
        continue;
      }
      const level = Math.floor(from / this.columns) === Math.floor(to / this.columns);
      const step = Math.sign(to - from) * (level ? 1 : this.columns);
      const lanes = level ? this.across : this.down;
      for (let cell = from; cell !== to; cell += step) {
        if (!visit(cell + step, lanes, Math.min(cell, cell + step))) return false;
      }
    }
    return true;
  }

  lay(corners: readonly number[], amount: 1 | -1) {
    this.walk(corners, (_, lanes, lane) => {
      const taken = lanes?.[lane] ?? 0;
      if (lanes && (amount > 0 ? taken < 255 : taken > 0)) lanes[lane] = taken + amount;
      return true;
    });
  }

  /** No card stands on the course, and it does not go round a place a card has left. */
  stillFits(corners: readonly number[], left: Uint8Array | null): boolean {
    return this.walk(corners, (cell) => !this.blocked[cell] && !left?.[cell]);
  }

  /** Whether another line lies in one of its lanes; for a course that is laid itself. */
  isShared(corners: readonly number[]): boolean {
    return !this.walk(corners, (_, lanes, lane) => (lanes?.[lane] ?? 0) < 2);
  }

  /** Cells as columns and rows that mean the same on the net of a board that has grown. */
  store(corners: readonly number[]): number[] {
    return corners.flatMap((cell) => [
      (cell % this.columns) + this.left,
      Math.floor(cell / this.columns) + this.top,
    ]);
  }

  /** The stored corners as cells of this net; null where it does not reach that far. */
  restore(stored: readonly number[]): number[] | null {
    const corners: number[] = [];
    for (let index = 0; index + 1 < stored.length; index += 2) {
      const column = (stored[index] ?? 0) - this.left;
      const row = (stored[index + 1] ?? 0) - this.top;
      if (column < 0 || row < 0 || column >= this.columns || row >= this.rows) return null;
      corners.push(row * this.columns + column);
    }
    return corners;
  }
}

/** Where a line meets its two cards as they stand in `rects`; undefined without both. */
export function courseEnds(
  line: CourseLine,
  rects: ReadonlyMap<string, GraphRect>,
): { source: GraphPoint; target: GraphPoint } | undefined {
  const source = rects.get(line.source);
  const target = rects.get(line.target);
  if (!source || !target) return undefined;
  return {
    source: lineEnd({ id: line.source, rect: source }, line.sourceHandle, true).point,
    target: lineEnd({ id: line.target, rect: target }, line.targetHandle, false).point,
  };
}

/**
 * The course of a line in a plan, as long as it still holds for the line as it is now: its
 * handles are the same and neither of its cards has moved since.
 */
export function courseOf(
  { courses, cards }: CoursePlan,
  line: CourseLine,
  sourceAt: GraphPoint,
  targetAt: GraphPoint,
): LineCourse | undefined {
  const course = courses.get(line.id);
  const source = cards.get(line.source);
  const target = cards.get(line.target);
  if (!course || !source || !target) return undefined;
  if (source.x !== sourceAt.x || source.y !== sourceAt.y) return undefined;
  if (target.x !== targetAt.x || target.y !== targetAt.y) return undefined;
  const ends = endsKey(
    lineEnd({ id: line.source, rect: source }, line.sourceHandle, true),
    lineEnd({ id: line.target, rect: target }, line.targetHandle, false),
  );
  return course.ends === ends ? course : undefined;
}

/** Without the points that lie on the straight way between their neighbours. */
function bends(points: readonly GraphPoint[]): GraphPoint[] {
  const result: GraphPoint[] = [];
  for (const point of points) {
    const last = result.at(-1);
    const before = result.at(-2);
    if (last && last.x === point.x && last.y === point.y) continue;
    const straight =
      last &&
      before &&
      ((before.x === last.x && last.x === point.x) || (before.y === last.y && last.y === point.y));
    if (straight) result[result.length - 1] = point;
    else result.push(point);
  }
  return result;
}

/** The course as SVG path data, its corners rounded like those of React Flow's own lines. */
function roundedPath(points: readonly GraphPoint[]): string {
  const at = (point: GraphPoint) =>
    `${Math.round(point.x * 100) / 100} ${Math.round(point.y * 100) / 100}`;
  const towards = (from: GraphPoint, to: GraphPoint, way: number): GraphPoint => {
    const length = Math.hypot(to.x - from.x, to.y - from.y);
    return {
      x: from.x + ((to.x - from.x) / length) * way,
      y: from.y + ((to.y - from.y) / length) * way,
    };
  };
  return points
    .map((point, index) => {
      const before = points[index - 1];
      const after = points[index + 1];
      if (!before) return `M${at(point)}`;
      if (!after) return `L${at(point)}`;
      const radius = Math.min(
        CORNER_RADIUS,
        Math.hypot(point.x - before.x, point.y - before.y) / 2,
        Math.hypot(after.x - point.x, after.y - point.y) / 2,
      );
      const enter = towards(point, before, radius);
      const leave = towards(point, after, radius);
      return `L${at(enter)}Q${at(point)} ${at(leave)}`;
    })
    .join("");
}

/** The M/L/Q path of a course between the two points where the line meets its cards now. */
export function drawCourse(course: LineCourse, source: GraphPoint, target: GraphPoint): string {
  const lanes: GraphPoint[] = [];
  for (let index = 0; index + 1 < course.corners.length; index += 2) {
    lanes.push({
      x: (course.corners[index] ?? 0) * LANE + LANE_X_OFFSET,
      y: (course.corners[index + 1] ?? 0) * LANE,
    });
  }
  // Two handles at one height, or one above the other, with a lane all the way between them: the
  // line is straight, also where the lane lies a little beside them. Lanes keep farther from the
  // cards (MARGIN) than this moves the line.
  const axis = course.level[0] ? "y" : "x";
  const beside = Math.abs((lanes[0]?.[axis] ?? Number.NaN) - source[axis]);
  if (
    course.level[0] === course.level[1] &&
    source[axis] === target[axis] &&
    beside <= LANE / 2 &&
    lanes.every((lane) => lane[axis] === lanes[0]?.[axis])
  ) {
    return roundedPath([source, target]);
  }
  // A handle between two lanes, of a card off the grid or drawn in another size: the line steps
  // over on the lane next to the card.
  const join = (point: GraphPoint, lane: GraphPoint | undefined, level: boolean): GraphPoint =>
    lane ? (level ? { x: lane.x, y: point.y } : { x: point.x, y: lane.y }) : point;
  return roundedPath(
    bends([
      source,
      join(source, lanes[0], course.level[0]),
      ...lanes,
      join(target, lanes.at(-1), course.level[1]),
      target,
    ]),
  );
}

const endsKey = (source: End, target: End) =>
  [source, target]
    .map(({ card, point, away }) => `${card} ${point.x},${point.y},${away}`)
    .join(" ");

const NO_PLAN: CoursePlan = { courses: new Map(), cards: new Map(), below: new Map() };

const sameRect = (one: GraphRect, other: GraphRect) =>
  one.x === other.x &&
  one.y === other.y &&
  one.width === other.width &&
  one.height === other.height;

/**
 * A course round the cards for every line that finds one.
 *
 * With the plan of `before`, a line keeps its course while both its ends are where they were, no
 * card stands in its way and none has left a place it goes round; only the others look for a new
 * one. That is the quick way after one card has moved. Without it every line is worked out, and
 * the same cards and lines always give the same courses.
 */
export function planLineCourses(
  cards: readonly CourseCard[],
  lines: readonly CourseLine[],
  before: CoursePlan = NO_PLAN,
): CoursePlan {
  const net = LaneNet.of(cards);
  if (!net) return NO_PLAN;
  const rects = new Map(cards.map((card) => [card.id, card.rect]));
  const below = new Map(
    cards.flatMap(({ id, below = 0 }) => (below ? [[id, below] as const] : [])),
  );
  const gone = [...before.cards].flatMap(([id, rect]) => {
    const now = rects.get(id);
    const same = now && sameRect(now, rect) && below.get(id) === before.below.get(id);
    return same ? [] : [obstacle({ id, rect, below: before.below.get(id) ?? 0 })];
  });
  const left = gone.length ? new Uint8Array(net.columns * net.rows) : null;
  if (left) for (const rect of gone) net.clear(rect, left);
  const cardOf = new Map(cards.map((card) => [card.id, card]));
  const jobs = lines.flatMap((line, index) => {
    const from = cardOf.get(line.source);
    const to = cardOf.get(line.target);
    if (!from || !to || from === to) return [];
    const source = lineEnd(from, line.sourceHandle, true);
    const target = lineEnd(to, line.targetHandle, false);
    const ends = endsKey(source, target);
    const length =
      Math.abs(source.point.x - target.point.x) + Math.abs(source.point.y - target.point.y);
    return [{ id: line.id, index, source, target, ends, length }];
  });
  const result = new Map<string, LineCourse>();
  const open = jobs.filter(({ id, ends }) => {
    const known = before.courses.get(id);
    const corners = known?.ends === ends ? net.restore(known.corners) : null;
    if (!known || !corners || !net.stillFits(corners, left)) return true;
    net.lay(corners, 1);
    result.set(id, known);
    return false;
  });
  if (result.size && open.length > jobs.length * START_OVER_SHARE) {
    return planLineCourses(cards, lines);
  }
  // Short lines first: they have the least choice.
  open.sort((a, b) => a.length - b.length || a.index - b.index);
  const found = new Map<string, number[]>();
  const look = (job: (typeof open)[number]) => {
    const corners = net.search(job.source, job.target);
    if (!corners) return;
    found.set(job.id, corners);
    net.lay(corners, 1);
  };
  for (const job of open) look(job);
  // Later lines may lie on an earlier one. Those look once more, now that all are there.
  for (const job of open) {
    const corners = found.get(job.id);
    if (!corners || !net.isShared(corners)) continue;
    net.lay(corners, -1);
    look(job);
  }
  for (const { id, source, target, ends } of open) {
    const corners = found.get(id);
    if (!corners) continue;
    result.set(id, {
      ends,
      corners: net.store(corners),
      level: [source.away % 2 === 0, target.away % 2 === 0],
    });
  }
  return { courses: result, cards: rects, below };
}
