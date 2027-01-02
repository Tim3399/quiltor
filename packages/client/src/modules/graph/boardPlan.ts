import {
  type GraphEdgeRouteShape,
  type GraphPoint,
  type GraphRect,
  type GraphSize,
  graphEdgeRouteShape,
  placeGraphEdgeLabels,
  routeMeets,
} from "./edgeLabelPlacement";
import {
  type CourseCard,
  type CourseLine,
  type CoursePlan,
  courseEnds,
  drawCourse,
  planLineCourses,
} from "./lineCourses";

/*
 * Everything about a board's lines that takes long: their courses round the cards and the places
 * of their labels (T-663). Like lineCourses.ts it knows neither React nor React Flow, so a worker
 * can do it while the page stays free.
 */

/** The area that takes a label's clicks: 44 screen pixels are 44 canvas units at zoom 1. */
export const LABEL_TARGET_SIZE = 44;

/**
 * Room round that area. Lanes run 24 units from the cards of an arranged board, so with more the
 * long straight piece next to a card would have no place, and the label would go to a corner.
 */
export const LABEL_CLEARANCE = 2;

/** A card of the board; a line goes round its full size. */
export type BoardCard = CourseCard & {
  /** The size it is drawn in where that is not its full one; a label keeps off both. */
  drawn?: GraphSize;
};

/** A line of the board; one without a label has no `label`. */
export type BoardLine = CourseLine & { label?: GraphSize };

/** Where a label lies, and the path of the line it was placed on. */
type PlannedLabel = {
  at: GraphPoint;
  size: GraphSize;
  /** Where along its line it lies, from 0 to 1. */
  ratio: number;
  /** No place on the line was free. */
  collides: boolean;
  pathData: string;
};

export type BoardPlan = CoursePlan & { labels: ReadonlyMap<string, PlannedLabel> };

export const NO_BOARD_PLAN: BoardPlan = {
  courses: new Map(),
  cards: new Map(),
  below: new Map(),
  labels: new Map(),
};

const around = ({ x, y }: GraphPoint, { width, height }: GraphSize): GraphRect => ({
  x: x - width / 2,
  y: y - height / 2,
  width,
  height,
});

/** What a label at full zoom keeps free: itself and the area that takes its clicks. */
export const labelTarget = ({ width, height }: GraphSize): GraphSize => ({
  width: Math.max(width, LABEL_TARGET_SIZE),
  height: Math.max(height, LABEL_TARGET_SIZE),
});

export const rectsOverlap = (a: GraphRect, b: GraphRect) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** The shapes of a plan's lines, for the next plan: most lines are the same then. */
const shapesOfPlan = new WeakMap<BoardPlan, ReadonlyMap<string, GraphEdgeRouteShape>>();
const pathsOfPlan = new WeakMap<BoardPlan, ReadonlyMap<string, string>>();

/**
 * The courses and label places of a board. With the plan of `before` a line keeps its course
 * (`planLineCourses`), and a label its place while its line is the same and no card, and no line
 * that is new, has come to lie there. Without it everything is worked out, and the same board
 * always gives the same plan. `labelled: false` leaves the labels out.
 */
export function planBoard(
  cards: readonly BoardCard[],
  lines: readonly BoardLine[],
  before: BoardPlan = NO_BOARD_PLAN,
  { labelled = true }: { labelled?: boolean } = {},
): BoardPlan {
  const plan = planLineCourses(cards, lines, before);
  const labels = new Map<string, PlannedLabel>();
  const result: BoardPlan = { ...plan, labels };
  if (!labelled) return result;

  const drawnRects = new Map(
    cards.map(({ id, rect, drawn }) => [id, drawn ? { ...rect, ...drawn } : rect]),
  );
  const obstacles = cards.map(({ rect, below = 0, drawn }) => ({
    x: rect.x,
    y: rect.y,
    width: Math.max(rect.width, drawn?.width ?? 0),
    height: Math.max(rect.height, drawn?.height ?? 0) + below,
  }));
  const knownShapes = shapesOfPlan.get(before);
  const knownPaths = pathsOfPlan.get(before);
  const shapes = new Map<string, GraphEdgeRouteShape>();
  const paths = new Map<string, string>();
  const news: GraphEdgeRouteShape[] = [];
  for (const line of lines) {
    const course = plan.courses.get(line.id);
    const ends = course && courseEnds(line, drawnRects);
    if (!course || !ends) continue;
    const pathData = drawCourse(course, ends.source, ends.target);
    const known = knownPaths?.get(line.id) === pathData ? knownShapes?.get(line.id) : undefined;
    const shape = known ?? graphEdgeRouteShape({ pathData });
    if (!shape) continue;
    if (!known) news.push(shape);
    shapes.set(line.id, shape);
    paths.set(line.id, pathData);
  }
  shapesOfPlan.set(result, shapes);
  pathsOfPlan.set(result, paths);

  const reserved: GraphRect[] = [];
  const otherRoutes: GraphEdgeRouteShape[] = [];
  const requests = lines.flatMap(({ id, label: size }) => {
    const shape = shapes.get(id);
    const pathData = paths.get(id);
    if (!shape || !pathData) return [];
    const placed = before.labels.get(id);
    if (placed && size && placed.pathData === pathData && stays(placed, size, obstacles, news)) {
      labels.set(id, placed);
      reserved.push(around(placed.at, labelTarget(size)));
    }
    if (!size || labels.has(id)) {
      otherRoutes.push(shape);
      return [];
    }
    const [source, target] = [pointAt(shape, 0), pointAt(shape, -1)];
    const idealCenter = middleOf(shape);
    return [
      { id, source, target, idealCenter, size, hitTarget: labelTarget(size), pathData, shape },
    ];
  });
  const placements = placeGraphEdgeLabels(requests, obstacles, {
    reserved,
    otherRoutes,
    avoidLines: true,
    clearance: LABEL_CLEARANCE,
  });
  for (const { id, size, pathData } of requests) {
    const placement = placements.get(id);
    if (!placement) continue;
    const { center: at, pathRatio: ratio, collides } = placement;
    labels.set(id, { at, size, ratio, collides, pathData });
  }
  return result;
}

const pointAt = (shape: GraphEdgeRouteShape, piece: 0 | -1): GraphPoint =>
  shape.pieces.at(piece)?.points.at(piece) ?? { x: shape.bounds.x, y: shape.bounds.y };

/** The middle of a line's longest straight piece: most room for a label, and easy to follow. */
function middleOf(shape: GraphEdgeRouteShape): GraphPoint {
  let [longest, middle] = [-1, pointAt(shape, 0)];
  for (const { points } of shape.pieces) {
    const from = points[0];
    const to = points.at(-1);
    if (!from || !to) continue;
    const length = Math.hypot(to.x - from.x, to.y - from.y);
    if (length <= longest) continue;
    longest = length;
    middle = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
  }
  return middle;
}

/** Whether a label can stay where it was, on a line that is the same. */
function stays(
  placed: PlannedLabel,
  size: GraphSize,
  obstacles: readonly GraphRect[],
  news: readonly GraphEdgeRouteShape[],
): boolean {
  if (placed.collides) return false;
  if (placed.size.width !== size.width || placed.size.height !== size.height) return false;
  const target = around(placed.at, labelTarget(size));
  const label = around(placed.at, size);
  return (
    !obstacles.some((card) => rectsOverlap(card, target)) &&
    !news.some((shape) => routeMeets(shape, label))
  );
}
