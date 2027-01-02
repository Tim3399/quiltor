import {
  type BoardLine,
  type BoardPlan,
  NO_BOARD_PLAN,
  planBoard,
  rectsOverlap,
} from "./boardPlan";
import { alignNodesToGrid, GRID_SIZE, tooClose } from "./cardGrid";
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
/** How far a gap is opened for a label that lies on a card, in grid cells. */
const MOST_CELLS = 3;
/** So many boards are looked at for a better one, and fewer where a board has many lines. */
const MOST_TRIES = 48;
const LEAST_TRIES = 4;
const LINES_TRIED = 1_200;
/** With more labels on cards than this, room is first made for all of them together. */
const LABELS_ONE_BY_ONE = 4;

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

const shownOf = (cards: readonly ArrangeCard[]) => cards.filter((card) => !card.hidden);

/** By how much everything from a place on has to move, by that place. */
type Growth = Map<number, number>;

type Axis = "x" | "y";
const spanOf = ({ rect }: ArrangeCard, axis: Axis) =>
  axis === "y"
    ? { from: rect.y, to: rect.y + rect.height }
    : { from: rect.x, to: rect.x + rect.width };

/**
 * Whether moving everything from `from` on opens the gap by `room`. Not where a pinned card stands
 * in it, and not where a card would come to lie on one that stays: it would give way to where it
 * was, the gap would stay as it is, and every press would move the cards beyond on again.
 */
function opens(cards: readonly ArrangeCard[], axis: Axis, from: number, room: number): boolean {
  const staying = cards.filter((card) => card.pinned || card.hidden);
  return !cards.some((card) => {
    const start = spanOf(card, axis).from;
    if (start < from) return false;
    if (card.pinned) return start < from + room;
    const moved = { ...card.rect, [axis]: start + room };
    return !card.hidden && staying.some(({ rect }) => tooClose(moved, rect));
  });
}

/** The gaps between rows (or columns) of the whole board with too few lanes for their lines. */
function crowdedGaps(cards: readonly ArrangeCard[], runs: readonly Run[], axis: Axis): Growth {
  const growth: Growth = new Map();
  const spans = shownOf(cards)
    .map((card) => spanOf(card, axis))
    .sort((a, b) => a.from - b.from);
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
  const shown = shownOf(cards);
  const growth: Growth = new Map();
  for (const { at, size } of plan.labels.values()) {
    const label = { x: at.x - size.width / 2, y: at.y - size.height / 2, ...size };
    if (!shown.some(({ rect }) => rectsOverlap(rect, label))) continue;
    const row = shown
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
      ...rect,
      pinned: !!(pinned || hidden),
    })),
  );
  return cards.map((card, index) => {
    const { x, y } = aligned[index] ?? card.rect;
    return { ...card, rect: { ...card.rect, x, y } };
  });
}

/** Everything from those places on moves, but for pinned and hidden cards. */
const moveOn = (cards: readonly ArrangeCard[], across: Growth, down: Growth) =>
  cards.map((card) => {
    if (card.pinned || card.hidden) return card;
    const { x, y } = card.rect;
    return { ...card, rect: { ...card.rect, x: pushed(x, across), y: pushed(y, down) } };
  });

type Board = { placed: readonly ArrangeCard[]; plan: BoardPlan };

/** The cards apart, and the gaps between them as wide as their lines need. */
function layOut(cards: readonly ArrangeCard[], { lines, elsewhere = [] }: ArrangeRequest): Board {
  let placed = settle(cards);
  let plan = NO_BOARD_PLAN;
  for (let round = 0; ; round += 1) {
    const shown = shownOf(placed);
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
    const down = crowdedGaps(placed, runs, "y");
    let across = crowdedGaps(placed, runs, "x");
    if (!down.size && !across.size) {
      // The labels take as long as the lines, so they are looked at once the lines have room.
      plan = planBoard(shown, drawn, plan);
      across = narrowGaps(placed, plan);
      if (!across.size) break;
    }
    placed = settle(moveOn(placed, across, down));
  }
  return { placed, plan };
}

/** The labels that lie on a card or on another label. */
function coveredLabels({ placed, plan }: Board): GraphRect[] {
  const labels = [...plan.labels.values()].map(({ at, size }) => ({
    x: at.x - size.width / 2,
    y: at.y - size.height / 2,
    ...size,
  }));
  const covers = [...shownOf(placed).map(({ rect }) => rect), ...labels];
  return labels.filter((label) =>
    covers.some((cover) => cover !== label && rectsOverlap(cover, label)),
  );
}

type Opening = { across: Growth; down: Growth };

/** The places next to a label from which everything can move on by `room`. */
function waysToOpen(placed: readonly ArrangeCard[], label: GraphRect, room: number): Opening[] {
  return (["x", "y"] as const).flatMap((axis) => {
    const middle = axis === "x" ? label.x + label.width / 2 : label.y + label.height / 2;
    const starts = [...new Set(placed.map((card) => spanOf(card, axis).from))].sort(
      (a, b) => a - b,
    );
    const next = starts.findIndex((start) => start > middle);
    if (next < 0) return [];
    return starts
      .slice(Math.max(next - 1, 0), next + 1)
      .filter((from) => opens(placed, axis, from, room))
      .map((from): Opening => {
        const growth: Growth = new Map([[from, room]]);
        return axis === "x"
          ? { across: growth, down: new Map() }
          : { across: new Map(), down: growth };
      });
  });
}

/** More room around the covered labels of a board, the smallest step first. */
function openings(board: Board): Opening[] {
  const covered = coveredLabels(board);
  return Array.from({ length: MOST_CELLS }, (_, index) => (index + 1) * GRID_SIZE).flatMap(
    (room) => {
      const ways = covered.map((label) => waysToOpen(board.placed, label, room));
      // On a large board one label at a time would take minutes, so first all of them at once.
      const together = covered.length > LABELS_ONE_BY_ONE ? [merged(ways.flat())] : [];
      // Where no single gap helps, all those around one label may.
      const around = ways.filter((each) => each.length > 1).map(merged);
      return [...together, ...ways.flat(), ...around];
    },
  );
}

/**
 * The first board with fewer covered labels that a little more room gives. Room for one label can
 * cost another one its place, so the search goes on from boards that are as good.
 */
function withRoomForLabels(board: Board, request: ArrangeRequest): Board | undefined {
  const most = coveredLabels(board).length;
  const share = Math.floor(LINES_TRIED / Math.max(request.lines.length, 1));
  let tries = Math.min(Math.max(share, LEAST_TRIES), MOST_TRIES);
  const asGood = [board];
  for (const from of asGood) {
    for (const { across, down } of openings(from)) {
      if (tries === 0) return undefined;
      tries -= 1;
      const wider = layOut(moveOn(from.placed, across, down), request);
      const left = coveredLabels(wider).length;
      if (left < most) return wider;
      if (left === most) asGood.push(wider);
    }
  }
  return undefined;
}

const merged = (ways: readonly Opening[]): Opening => ({
  across: new Map(ways.flatMap(({ across }) => [...across])),
  down: new Map(ways.flatMap(({ down }) => [...down])),
});

/**
 * The same request always gives the same places. Where several lines leave a card together, what
 * a line has to itself can be a short piece beside the other card, too close for its label. No
 * gap says so beforehand, so more room is tried there, and kept where it helps (F-663s1-2).
 * An arranged board is one that no such try makes better, so arranging it again moves no card.
 */
export function arrangeCards(request: ArrangeRequest): Arrangement {
  let board = layOut(request.cards, request);
  for (let next: Board | undefined = board; next; next = withRoomForLabels(board, request)) {
    board = next;
  }
  const { placed, plan } = board;
  return {
    places: new Map(placed.map(({ id, rect: { x, y } }) => [id, { x, y }])),
    plan,
  };
}
