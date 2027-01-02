import { type GraphPoint, type GraphRect, sampleGraphSmoothStepPath } from "../modules/graph";

/** How often things cover each other on a board, each pair counted once (T-663). */
export type BoardOverlaps = {
  cardCard: number;
  /** A line under a card that is neither of its ends. */
  lineCard: number;
  /** A line that runs back under one of its own two cards. */
  lineOwnCard: number;
  labelCard: number;
  labelLabel: number;
  /** A label with a line under it that is not its own. */
  labelLine: number;
  /** Two lines without a common end that run on top of each other for LEAST_RUN or more. */
  lineLine: number;
};

export const NO_OVERLAPS: BoardOverlaps = {
  cardCard: 0,
  lineCard: 0,
  lineOwnCard: 0,
  labelCard: 0,
  labelLabel: 0,
  labelLine: 0,
  lineLine: 0,
};

/** A line as it is drawn: the path and the label its edge carries after the label pass. */
type DrawnLine = { id: string; source: string; target: string; data?: unknown };
type Placed = {
  pathData?: string;
  labelPlacement?: GraphPoint;
  labelSize?: { width: number; height: number };
};

const LEAST_RUN = 24;

const covers = (a: GraphRect, b: GraphRect) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** Whether the segment passes through the inside of the rectangle (Liang-Barsky). */
function segmentInside(from: GraphPoint, to: GraphPoint, rect: GraphRect): boolean {
  const inset = 1;
  let [start, end] = [0, 1];
  const clip = (step: number, room: number) => {
    if (step === 0) return room > 0;
    if (step < 0) start = Math.max(start, room / step);
    else end = Math.min(end, room / step);
    return start < end;
  };
  const [dx, dy] = [to.x - from.x, to.y - from.y];
  return (
    clip(-dx, from.x - rect.x - inset) &&
    clip(dx, rect.x + rect.width - inset - from.x) &&
    clip(-dy, from.y - rect.y - inset) &&
    clip(dy, rect.y + rect.height - inset - from.y)
  );
}

const segments = (points: readonly GraphPoint[]) =>
  points.slice(1).flatMap((to, index) => {
    const from = points[index];
    return from ? [{ from, to }] : [];
  });

const runsUnder = (points: readonly GraphPoint[], rect: GraphRect) =>
  segments(points).some(({ from, to }) => segmentInside(from, to, rect));

type Run = { level: boolean; at: number; from: number; to: number };

/** The level and upright stretches of a line that are long enough to hide another one. */
function straightRuns(points: readonly GraphPoint[]): Run[] {
  return segments(points).flatMap(({ from, to }) => {
    const level = Math.abs(from.y - to.y) < 0.5;
    if (!level && Math.abs(from.x - to.x) >= 0.5) return [];
    const run = level
      ? { level, at: from.y, from: Math.min(from.x, to.x), to: Math.max(from.x, to.x) }
      : { level, at: from.x, from: Math.min(from.y, to.y), to: Math.max(from.y, to.y) };
    return run.to - run.from >= LEAST_RUN ? [run] : [];
  });
}

const lieOnEachOther = (a: readonly Run[], b: readonly Run[]) =>
  a.some((run) =>
    b.some(
      (other) =>
        run.level === other.level &&
        Math.abs(run.at - other.at) < 2 &&
        Math.min(run.to, other.to) - Math.max(run.from, other.from) >= LEAST_RUN,
    ),
  );

/**
 * Counts what covers what on a board as it is drawn: `cards` at their size, `edges` as
 * `positionGraphRelationshipEdgeLabels` returns them. Every line must carry its path, so that
 * a board whose lines were never placed cannot count as free of overlaps.
 */
export function measureOverlaps(
  cards: readonly { id: string; rect: GraphRect }[],
  edges: readonly DrawnLine[],
): BoardOverlaps {
  const count = { ...NO_OVERLAPS };
  const lines = edges.map(({ id, source, target, data }) => {
    const { pathData, labelPlacement: at, labelSize: size } = (data ?? {}) as Placed;
    const points = sampleGraphSmoothStepPath(pathData ?? "");
    if (points.length < 2) throw new Error(`The line ${id} has no path`);
    const label = at && size && { x: at.x - size.width / 2, y: at.y - size.height / 2, ...size };
    return { source, target, points, runs: straightRuns(points), label };
  });
  cards.forEach(({ rect }, index) => {
    for (const other of cards.slice(index + 1)) if (covers(rect, other.rect)) count.cardCard += 1;
  });
  lines.forEach((line, index) => {
    const ends = [line.source, line.target];
    for (const { id, rect } of cards) {
      if (runsUnder(line.points, rect)) {
        if (ends.includes(id)) count.lineOwnCard += 1;
        else count.lineCard += 1;
      }
      if (line.label && covers(line.label, rect)) count.labelCard += 1;
    }
    for (const other of lines.slice(index + 1)) {
      const related = ends.includes(other.source) || ends.includes(other.target);
      if (!related && lieOnEachOther(line.runs, other.runs)) count.lineLine += 1;
      if (line.label && other.label && covers(line.label, other.label)) count.labelLabel += 1;
    }
    const { label } = line;
    if (!label) return;
    for (const other of lines) {
      if (other !== line && runsUnder(other.points, label)) count.labelLine += 1;
    }
  });
  return count;
}
