import {
  type BoardLine,
  type BoardPlan,
  NO_BOARD_PLAN,
  planBoard,
  rectsOverlap,
} from "./boardPlan";
import { alignNodesToGrid, GRID_SIZE } from "./cardGrid";
import { graphConnectionHandles } from "./connectionModel";
import {
  type GraphPoint,
  type GraphRect,
  type GraphSize,
  sampleGraphSmoothStepPath,
} from "./edgeLabelPlacement";
import { courseEnds, drawCourse, LANE } from "./lineCourses";

/*
 * "Arrange" (T-663): cards snap to the grid and keep clear of each other as before, and where
 * lines or a label find no room between two rows or columns of cards, everything beyond moves on
 * by whole grid cells. Rows, columns and neighbours stay as the author put them.
 */

export type ArrangeCard = {
  id: string;
  rect: GraphRect;
  /** Stays where it is, and the others give way to it. */
  pinned?: boolean;
  /** Not on the board now: stays, and its place stays free, but no line goes round it. */
  hidden?: boolean;
};

export type ArrangeLine = {
  id: string;
  source: string;
  target: string;
  directed: boolean;
  label?: GraphSize;
};

export type ArrangeRequest = {
  cards: readonly ArrangeCard[];
  lines: readonly ArrangeLine[];
  /** Nodes that count for the side a line leaves on (`graphConnectionHandles`) and no more. */
  elsewhere?: readonly (GraphPoint & { id: string })[];
};

export type Arrangement = { places: ReadonlyMap<string, GraphPoint>; plan: BoardPlan };

/** A gap never grows beyond this many lanes. */
const MOST_LANES = 24;
/** What a gap that grows gets beyond the lines that run in it now: others will come. */
const SPARE_LANES = 2;
/**
 * A gap grows only when more lanes than this are missing. With SPARE_LANES this is what lets the
 * board come to rest: lines that find a new way do not open the gaps again, and arranging an
 * arranged board moves no card.
 */
const MISSING_LANES = 4;
/** Room beside a label, both sides together. */
const LABEL_ROOM = 72;
const MOST_ROUNDS = 12;

type Run = { level: boolean; at: number; from: number; to: number };

/** The level and upright stretches of a line that take up a lane. */
function straightRuns(points: readonly GraphPoint[]): Run[] {
  return points.slice(1).flatMap((to, index) => {
    const from = points[index];
    if (!from) return [];
    const level = from.y === to.y;
    if (!level && from.x !== to.x) return [];
    const run = level
      ? { level, at: from.y, from: Math.min(from.x, to.x), to: Math.max(from.x, to.x) }
      : { level, at: from.x, from: Math.min(from.y, to.y), to: Math.max(from.y, to.y) };
    return run.to - run.from >= LANE ? [run] : [];
  });
}

/** How many of the runs lie beside each other where they are most. */
function mostBeside(runs: readonly Run[]): number {
  const ends = runs
    .flatMap(({ from, to }) => [
      { at: from, step: 1 },
      { at: to, step: -1 },
    ])
    .sort((a, b) => a.at - b.at || a.step - b.step);
  let [now, most] = [0, 0];
  for (const { step } of ends) {
    now += step;
    most = Math.max(most, now);
  }
  return most;
}

/** By how much everything from a place on has to move, by that place. */
type Growth = Map<number, number>;

type Axis = "x" | "y";
const spanOf = ({ rect }: ArrangeCard, axis: Axis) =>
  axis === "y"
    ? { from: rect.y, to: rect.y + rect.height }
    : { from: rect.x, to: rect.x + rect.width };

/** Whether moving all but the pinned cards from `from` on opens the gap by `room`. */
const opens = (cards: readonly ArrangeCard[], axis: Axis, from: number, room: number) =>
  !cards.some((card) => {
    const start = spanOf(card, axis).from;
    return card.pinned && start >= from && start < from + room;
  });

/** The gaps between rows (or columns) of the whole board with too few lanes for their lines. */
function crowdedGaps(cards: readonly ArrangeCard[], runs: readonly Run[], axis: Axis): Growth {
  const growth: Growth = new Map();
  const spans = cards.map((card) => spanOf(card, axis)).sort((a, b) => a.from - b.from);
  let end = spans[0]?.to ?? 0;
  for (const { from, to } of spans) {
    if (from > end) {
      const inside = runs.filter(
        (run) => run.level === (axis === "y") && run.at > end && run.at < from,
      );
      const lanes = Math.floor((from - end) / LANE) - 1;
      const missing = Math.min(mostBeside(inside) + SPARE_LANES, MOST_LANES) - lanes;
      const room = Math.ceil((missing * LANE) / GRID_SIZE) * GRID_SIZE;
      if (missing > MISSING_LANES && opens(cards, axis, from, room)) growth.set(from, room);
    }
    end = Math.max(end, to);
  }
  return growth;
}

/** The gaps between two neighbours in a row that are too narrow for the label between them. */
function narrowGaps(cards: readonly ArrangeCard[], plan: BoardPlan): Growth {
  const growth: Growth = new Map();
  for (const { at, size } of plan.labels.values()) {
    const label = { x: at.x - size.width / 2, y: at.y - size.height / 2, ...size };
    if (!cards.some(({ rect }) => rectsOverlap(rect, label))) continue;
    const row = cards
      .map(({ rect }) => rect)
      .filter(({ y, height }) => y < label.y + label.height && label.y < y + height);
    const isRight = ({ x, width }: GraphRect) => x + width / 2 > at.x;
    const right = Math.min(...row.filter(isRight).map(({ x }) => x));
    const left = Math.max(...row.filter((rect) => !isRight(rect)).map(({ x, width }) => x + width));
    const missing = size.width + LABEL_ROOM - (right - left);
    if (!Number.isFinite(missing) || missing <= 0) continue;
    const room = Math.ceil(missing / GRID_SIZE) * GRID_SIZE;
    if (!opens(cards, "x", right, room)) continue;
    growth.set(right, Math.max(growth.get(right) ?? 0, room));
  }
  return growth;
}

const pushed = (value: number, growth: Growth) => {
  let result = value;
  for (const [from, room] of growth) if (value >= from) result += room;
  return result;
};

/** Snapped to the grid and apart from each other; pinned and hidden cards stay. */
function settle(cards: readonly ArrangeCard[]): ArrangeCard[] {
  const aligned = alignNodesToGrid(
    cards.map(({ rect, pinned, hidden }) => ({
      x: rect.x,
      y: rect.y,
      pinned: !!(pinned || hidden),
    })),
  );
  return cards.map((card, index) => {
    const { x, y } = aligned[index] ?? card.rect;
    return { ...card, rect: { ...card.rect, x, y } };
  });
}

/** The same request always gives the same places. */
export function arrangeCards({ cards, lines, elsewhere = [] }: ArrangeRequest): Arrangement {
  let placed = settle(cards);
  let plan = NO_BOARD_PLAN;
  for (let round = 0; ; round += 1) {
    const shown = placed.filter((card) => !card.hidden);
    const nodes = [...placed.map(({ id, rect: { x, y } }) => ({ id, x, y })), ...elsewhere];
    const drawn = lines.map(({ id, source, target, directed, label }): BoardLine => {
      const ends = { sourceId: source, targetId: target, directed };
      const handles = graphConnectionHandles(ends, nodes, GRID_SIZE);
      return {
        id,
        source,
        target,
        sourceHandle: handles.source,
        targetHandle: handles.target,
        ...(label ? { label } : {}),
      };
    });
    const last = round === MOST_ROUNDS;
    plan = planBoard(shown, drawn, NO_BOARD_PLAN, { labelled: last });
    if (last) break;
    const rects = new Map(shown.map(({ id, rect }) => [id, rect]));
    const runs = drawn.flatMap((line) => {
      const course = plan.courses.get(line.id);
      const ends = course && courseEnds(line, rects);
      if (!course || !ends) return [];
      return straightRuns(sampleGraphSmoothStepPath(drawCourse(course, ends.source, ends.target)));
    });
    const down = crowdedGaps(shown, runs, "y");
    let across = crowdedGaps(shown, runs, "x");
    if (!down.size && !across.size) {
      // The labels take as long as the lines, so they are looked at once the lines have room.
      plan = planBoard(shown, drawn, plan);
      across = narrowGaps(shown, plan);
      if (!across.size) break;
    }
    placed = settle(
      placed.map((card) =>
        card.pinned || card.hidden
          ? card
          : {
              ...card,
              rect: {
                ...card.rect,
                x: pushed(card.rect.x, across),
                y: pushed(card.rect.y, down),
              },
            },
      ),
    );
  }
  return {
    places: new Map(placed.map(({ id, rect: { x, y } }) => [id, { x, y }])),
    plan,
  };
}
