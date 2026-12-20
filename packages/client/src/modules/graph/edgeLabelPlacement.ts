export type GraphPoint = { x: number; y: number };

export type GraphSize = { width: number; height: number };

/** Axis-aligned rectangle in React Flow's unscaled canvas coordinates. */
export type GraphRect = GraphPoint & GraphSize;

export type GraphEdgeLabelRequest = {
  id: string;
  source: GraphPoint;
  target: GraphPoint;
  /** Preferred center returned by the edge path helper. */
  idealCenter: GraphPoint;
  size: GraphSize;
  /**
   * The area that takes the label's clicks, centred on the label, when it is larger than the
   * visible label. Placement keeps this area, not just the visible card, off the nodes and the
   * other labels: an invisible part of a label must not take the clicks of a card's controls.
   */
  hitTarget?: GraphSize;
  /** Exact M/L/Q SVG path rendered for this edge. */
  pathData?: string;
  /** Sampled compatibility form of the rendered path. */
  pathPoints?: readonly GraphPoint[];
};

export type GraphEdgeLabelPlacement = {
  id: string;
  center: GraphPoint;
  bounds: GraphRect;
  /** Index in the deterministic, midpoint-first candidate set. */
  candidateIndex: number;
  /** Arc-length ratio that anchors the label to the rendered path. */
  pathRatio: number;
  /** True when no collision-free position exists on the edge. */
  collides: boolean;
};

/** The drawn course of an edge, in the forms a label request accepts. */
export type GraphEdgeRoute = {
  pathData?: string;
  pathPoints?: readonly GraphPoint[];
};

export type GraphEdgeLabelPlacementOptions = {
  clearance?: number;
  /** Legacy name: now controls the maximum candidate spacing along the path. */
  normalStep?: number;
  /**
   * Label areas that are already placed and stay where they are. New labels keep off them
   * as they keep off each other; they are not placed again and are not returned.
   */
  reserved?: readonly GraphRect[];
  /**
   * Routes of edges that are drawn but take no label in this pass: edges without a label, and
   * edges whose label is kept in `reserved`. A trunk they share with a labelled edge is still
   * shared, so the labelled edge's own part is worked out against them as well (T-579).
   */
  otherRoutes?: readonly GraphEdgeRoute[];
};

type LineSegment = {
  kind: "line";
  from: GraphPoint;
  to: GraphPoint;
  length: number;
};

type CurveSample = { t: number; length: number; point: GraphPoint };

type QuadraticSegment = {
  kind: "quadratic";
  from: GraphPoint;
  control: GraphPoint;
  to: GraphPoint;
  length: number;
  samples: readonly CurveSample[];
};

type PathSegment = LineSegment | QuadraticSegment;
type PathGeometry = { segments: readonly PathSegment[]; length: number };

type CandidateScore = {
  collisions: number;
  /** 0: the label lies on a part of the edge no other edge uses; 1: only its centre does; 2: neither. */
  ownership: number;
  overlapArea: number;
  displacementSquared: number;
  candidateIndex: number;
};

const DEFAULT_CLEARANCE = 8;
const DEFAULT_PATH_STEP = 18;
const MAX_CANDIDATES = 81;
const CURVE_SUBDIVISIONS = 24;
/** Arc-length step at which a route is tested for parts it shares with other routes. */
const SHARE_STEP = 4;
/** Distance within which another route counts as running along this one. */
const SHARE_TOLERANCE = 1.5;
/**
 * A shared run shorter than this is two routes crossing or touching, not a trunk they share;
 * it does not cut the route's own part in two.
 */
const MIN_SHARED_RUN = 12;
const PATH_TOKEN_PATTERN = /[MLQ]|[-+]?(?:\d*\.?\d+)(?:e[-+]?\d+)?/giu;

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

function nonNegative(value: number, fallback: number): number {
  return Math.max(0, finiteOr(value, fallback));
}

function normalizedRect(rect: GraphRect): GraphRect {
  const x = finiteOr(rect.x, 0);
  const y = finiteOr(rect.y, 0);
  const width = finiteOr(rect.width, 0);
  const height = finiteOr(rect.height, 0);
  return {
    x: width >= 0 ? x : x + width,
    y: height >= 0 ? y : y + height,
    width: Math.abs(width),
    height: Math.abs(height),
  };
}

function expandRect(rect: GraphRect, amount: number): GraphRect {
  return {
    x: rect.x - amount,
    y: rect.y - amount,
    width: rect.width + amount * 2,
    height: rect.height + amount * 2,
  };
}

function overlapArea(first: GraphRect, second: GraphRect): number {
  const width =
    Math.min(first.x + first.width, second.x + second.width) - Math.max(first.x, second.x);
  const height =
    Math.min(first.y + first.height, second.y + second.height) - Math.max(first.y, second.y);
  return width > 0 && height > 0 ? width * height : 0;
}

function boundsAt(center: GraphPoint, size: GraphSize): GraphRect {
  return {
    x: center.x - size.width / 2,
    y: center.y - size.height / 2,
    width: size.width,
    height: size.height,
  };
}

function distance(first: GraphPoint, second: GraphPoint): number {
  return Math.hypot(second.x - first.x, second.y - first.y);
}

function linePoint(from: GraphPoint, to: GraphPoint, t: number): GraphPoint {
  return { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t };
}

function quadraticPoint(
  from: GraphPoint,
  control: GraphPoint,
  to: GraphPoint,
  t: number,
): GraphPoint {
  const inverse = 1 - t;
  return {
    x: inverse * inverse * from.x + 2 * inverse * t * control.x + t * t * to.x,
    y: inverse * inverse * from.y + 2 * inverse * t * control.y + t * t * to.y,
  };
}

function curveSamples(
  from: GraphPoint,
  control: GraphPoint,
  to: GraphPoint,
): readonly CurveSample[] {
  const result: CurveSample[] = [{ t: 0, length: 0, point: from }];
  let previous = from;
  let total = 0;
  for (let index = 1; index <= CURVE_SUBDIVISIONS; index += 1) {
    const t = index / CURVE_SUBDIVISIONS;
    const point = quadraticPoint(from, control, to, t);
    total += distance(previous, point);
    result.push({ t, length: total, point });
    previous = point;
  }
  return result;
}

function tokenNumber(tokens: readonly string[], index: number): number | undefined {
  const value = Number(tokens[index]);
  return Number.isFinite(value) ? value : undefined;
}

function parsePath(pathData: string): PathGeometry | null {
  const tokens = pathData.match(PATH_TOKEN_PATTERN) ?? [];
  const segments: PathSegment[] = [];
  let cursor: GraphPoint | null = null;
  let index = 0;
  while (index < tokens.length) {
    const command = tokens[index]?.toUpperCase();
    index += 1;
    if (command === "M" || command === "L") {
      const x = tokenNumber(tokens, index);
      const y = tokenNumber(tokens, index + 1);
      index += 2;
      if (x === undefined || y === undefined) return null;
      const point = { x, y };
      if (command === "M") cursor = point;
      else {
        if (!cursor) return null;
        const length = distance(cursor, point);
        if (length > 0) segments.push({ kind: "line", from: cursor, to: point, length });
        cursor = point;
      }
      continue;
    }
    if (command !== "Q" || !cursor) return null;
    const controlX = tokenNumber(tokens, index);
    const controlY = tokenNumber(tokens, index + 1);
    const targetX = tokenNumber(tokens, index + 2);
    const targetY = tokenNumber(tokens, index + 3);
    index += 4;
    if (
      controlX === undefined ||
      controlY === undefined ||
      targetX === undefined ||
      targetY === undefined
    ) {
      return null;
    }
    const control = { x: controlX, y: controlY };
    const to = { x: targetX, y: targetY };
    const samples = curveSamples(cursor, control, to);
    const length = samples.at(-1)?.length ?? 0;
    if (length > 0) {
      segments.push({ kind: "quadratic", from: cursor, control, to, length, samples });
    }
    cursor = to;
  }
  const length = segments.reduce((total, segment) => total + segment.length, 0);
  return length > 0 ? { segments, length } : null;
}

/**
 * Samples the M/L/Q subset emitted by XYFlow's Smooth-Step renderer.
 * Consumers that only understand polylines can therefore use the exact same
 * route without inventing a second edge geometry.
 */
export function sampleGraphSmoothStepPath(pathData: string): GraphPoint[] {
  const geometry = parsePath(pathData);
  if (!geometry?.segments.length) return [];
  const points: GraphPoint[] = [geometry.segments[0].from];
  for (const segment of geometry.segments) {
    if (segment.kind === "line") points.push(segment.to);
    else points.push(...segment.samples.slice(1).map((sample) => sample.point));
  }
  return points;
}

function pathDataFromPoints(points: readonly GraphPoint[] | undefined): string | undefined {
  if (!points || points.length < 2) return undefined;
  const finite = points.map((point) => ({
    x: finiteOr(point.x, 0),
    y: finiteOr(point.y, 0),
  }));
  return finite.map((point, index) => `${index === 0 ? "M" : "L"}${point.x} ${point.y}`).join("");
}

function segmentPointAt(segment: PathSegment, requestedDistance: number): GraphPoint {
  const offset = Math.min(Math.max(requestedDistance, 0), segment.length);
  if (segment.kind === "line") return linePoint(segment.from, segment.to, offset / segment.length);
  for (let index = 1; index < segment.samples.length; index += 1) {
    const before = segment.samples[index - 1];
    const after = segment.samples[index];
    if (!before || !after || after.length < offset) continue;
    const span = after.length - before.length;
    const ratio = span > 0 ? (offset - before.length) / span : 0;
    const t = before.t + (after.t - before.t) * ratio;
    return quadraticPoint(segment.from, segment.control, segment.to, t);
  }
  return segment.to;
}

function pathPointAt(geometry: PathGeometry, ratio: number): GraphPoint {
  let offset = Math.min(Math.max(ratio, 0), 1) * geometry.length;
  for (const segment of geometry.segments) {
    if (offset <= segment.length) return segmentPointAt(segment, offset);
    offset -= segment.length;
  }
  return geometry.segments.at(-1)?.to ?? { x: 0, y: 0 };
}

function nearestPathRatio(geometry: PathGeometry, point: GraphPoint): number {
  let traversed = 0;
  let nearestRatio = 0.5;
  let nearestDistance = Number.POSITIVE_INFINITY;
  for (const segment of geometry.segments) {
    const samples: readonly CurveSample[] =
      segment.kind === "line"
        ? [
            { t: 0, length: 0, point: segment.from },
            { t: 1, length: segment.length, point: segment.to },
          ]
        : segment.samples;
    for (let index = 1; index < samples.length; index += 1) {
      const before = samples[index - 1];
      const after = samples[index];
      if (!before || !after) continue;
      const deltaX = after.point.x - before.point.x;
      const deltaY = after.point.y - before.point.y;
      const squaredLength = deltaX * deltaX + deltaY * deltaY;
      const projection =
        squaredLength > 0
          ? Math.min(
              Math.max(
                ((point.x - before.point.x) * deltaX + (point.y - before.point.y) * deltaY) /
                  squaredLength,
                0,
              ),
              1,
            )
          : 0;
      const projected = linePoint(before.point, after.point, projection);
      const squaredDistance = (point.x - projected.x) ** 2 + (point.y - projected.y) ** 2;
      if (squaredDistance >= nearestDistance) continue;
      nearestDistance = squaredDistance;
      nearestRatio =
        (traversed + before.length + (after.length - before.length) * projection) / geometry.length;
    }
    traversed += segment.length;
  }
  return nearestRatio;
}

type RouteShape = {
  bounds: GraphRect;
  /** Each segment as a polyline, with its bounding box. */
  pieces: readonly { bounds: GraphRect; points: readonly GraphPoint[] }[];
};

function pointsBounds(points: readonly GraphPoint[]): GraphRect {
  let left = Number.POSITIVE_INFINITY;
  let top = Number.POSITIVE_INFINITY;
  let right = Number.NEGATIVE_INFINITY;
  let bottom = Number.NEGATIVE_INFINITY;
  for (const point of points) {
    left = Math.min(left, point.x);
    top = Math.min(top, point.y);
    right = Math.max(right, point.x);
    bottom = Math.max(bottom, point.y);
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function routeShape(geometry: PathGeometry): RouteShape {
  const pieces = geometry.segments.map((segment) => {
    const points =
      segment.kind === "line"
        ? [segment.from, segment.to]
        : segment.samples.map((sample) => sample.point);
    return { bounds: expandRect(pointsBounds(points), SHARE_TOLERANCE), points };
  });
  return {
    bounds: expandRect(pointsBounds(pieces.flatMap((piece) => piece.points)), SHARE_TOLERANCE),
    pieces,
  };
}

function containsPoint(rect: GraphRect, point: GraphPoint): boolean {
  return (
    point.x >= rect.x &&
    point.x <= rect.x + rect.width &&
    point.y >= rect.y &&
    point.y <= rect.y + rect.height
  );
}

function distanceToSegmentSquared(point: GraphPoint, from: GraphPoint, to: GraphPoint): number {
  const deltaX = to.x - from.x;
  const deltaY = to.y - from.y;
  const squaredLength = deltaX * deltaX + deltaY * deltaY;
  const projection =
    squaredLength > 0
      ? Math.min(
          Math.max(((point.x - from.x) * deltaX + (point.y - from.y) * deltaY) / squaredLength, 0),
          1,
        )
      : 0;
  const projected = linePoint(from, to, projection);
  return (point.x - projected.x) ** 2 + (point.y - projected.y) ** 2;
}

function onRoute(point: GraphPoint, shape: RouteShape): boolean {
  if (!containsPoint(shape.bounds, point)) return false;
  const limit = SHARE_TOLERANCE * SHARE_TOLERANCE;
  for (const piece of shape.pieces) {
    if (!containsPoint(piece.bounds, point)) continue;
    for (let index = 1; index < piece.points.length; index += 1) {
      const from = piece.points[index - 1];
      const to = piece.points[index];
      if (from && to && distanceToSegmentSquared(point, from, to) <= limit) return true;
    }
  }
  return false;
}

/** A stretch of a route, as arc lengths from its start, that no other route runs along. */
type OwnStretch = { start: number; end: number };

/**
 * The parts of a route that no other route runs along (T-579). Edges that leave one card
 * towards several others share a trunk until they part; a label there could belong to any of
 * them. The route is tested every SHARE_STEP units; a shared run shorter than MIN_SHARED_RUN is
 * a crossing and stays own. Returns every own stretch in order and whether anything is shared.
 */
function ownStretches(
  geometry: PathGeometry,
  others: readonly RouteShape[],
): { stretches: OwnStretch[]; shared: boolean } {
  const near = others.filter(
    (shape) => overlapArea(shape.bounds, expandRect(routeBounds(geometry), 1)) > 0,
  );
  const count = Math.max(1, Math.ceil(geometry.length / SHARE_STEP));
  const offsets = Array.from(
    { length: count + 1 },
    (_, index) => (geometry.length * index) / count,
  );
  const own = offsets.map((offset) => {
    const point = pathPointAt(geometry, offset / geometry.length);
    return !near.some((shape) => onRoute(point, shape));
  });
  for (let start = 0; start < own.length; ) {
    if (own[start]) {
      start += 1;
      continue;
    }
    let end = start;
    while (end + 1 < own.length && !own[end + 1]) end += 1;
    const startOffset = offsets[start] ?? 0;
    const endOffset = offsets[end] ?? 0;
    if (endOffset - startOffset < MIN_SHARED_RUN) own.fill(true, start, end + 1);
    start = end + 1;
  }
  const stretches: OwnStretch[] = [];
  let shared = false;
  own.forEach((isOwn, index) => {
    const offset = offsets[index] ?? 0;
    if (!isOwn) {
      shared = true;
      return;
    }
    const last = stretches.at(-1);
    if (last && own[index - 1]) last.end = offset;
    else stretches.push({ start: offset, end: offset });
  });
  return { stretches, shared };
}

function routeBounds(geometry: PathGeometry): GraphRect {
  return pointsBounds(
    geometry.segments.flatMap((segment) =>
      segment.kind === "line"
        ? [segment.from, segment.to]
        : segment.samples.map((sample) => sample.point),
    ),
  );
}

/** How far a label of this size reaches along the route at this arc length, end to end. */
function extentAlongRoute(geometry: PathGeometry, offset: number, size: GraphSize): number {
  const before = pathPointAt(geometry, Math.max(0, offset - 1) / geometry.length);
  const after = pathPointAt(geometry, Math.min(geometry.length, offset + 1) / geometry.length);
  return Math.abs(after.x - before.x) >= Math.abs(after.y - before.y) ? size.width : size.height;
}

function scoreCandidate(
  bounds: GraphRect,
  idealCenter: GraphPoint,
  expandedRects: readonly GraphRect[],
  candidateIndex: number,
  ownership = 0,
): CandidateScore {
  let collisions = 0;
  let totalOverlapArea = 0;
  for (const rect of expandedRects) {
    const area = overlapArea(bounds, rect);
    if (area <= 0) continue;
    collisions += 1;
    totalOverlapArea += area;
  }
  const centerX = bounds.x + bounds.width / 2;
  const centerY = bounds.y + bounds.height / 2;
  return {
    collisions,
    ownership,
    overlapArea: totalOverlapArea,
    displacementSquared: (centerX - idealCenter.x) ** 2 + (centerY - idealCenter.y) ** 2,
    candidateIndex,
  };
}

/**
 * The obstacles and placed labels, widened by the clearance, that can touch any of the
 * candidates at all. Every candidate lies inside the box around all of them, so a rect
 * outside that box scores nothing for any candidate; leaving it out changes no result and
 * turns a pass over every card and label of the board into one over the few near this edge.
 */
export function rectsInReach(
  candidates: readonly GraphRect[],
  groups: readonly (readonly GraphRect[])[],
  clearance: number,
): GraphRect[] {
  let left = Number.POSITIVE_INFINITY;
  let top = Number.POSITIVE_INFINITY;
  let right = Number.NEGATIVE_INFINITY;
  let bottom = Number.NEGATIVE_INFINITY;
  for (const rect of candidates) {
    left = Math.min(left, rect.x);
    top = Math.min(top, rect.y);
    right = Math.max(right, rect.x + rect.width);
    bottom = Math.max(bottom, rect.y + rect.height);
  }
  const reach = { x: left, y: top, width: right - left, height: bottom - top };
  const result: GraphRect[] = [];
  for (const group of groups) {
    for (const rect of group) {
      const expanded = expandRect(rect, clearance);
      if (overlapArea(reach, expanded) > 0) result.push(expanded);
    }
  }
  return result;
}

function better(candidate: CandidateScore, current: CandidateScore): boolean {
  return (
    candidate.collisions < current.collisions ||
    (candidate.collisions === current.collisions &&
      (candidate.ownership < current.ownership ||
        (candidate.ownership === current.ownership &&
          (candidate.overlapArea < current.overlapArea ||
            (candidate.overlapArea === current.overlapArea &&
              (candidate.displacementSquared < current.displacementSquared ||
                (candidate.displacementSquared === current.displacementSquared &&
                  candidate.candidateIndex < current.candidateIndex)))))))
  );
}

function candidateRatios(
  geometry: PathGeometry,
  idealRatio: number,
  step: number,
  home?: OwnStretch,
): readonly number[] {
  const intervals = Math.min(
    MAX_CANDIDATES - 1,
    Math.max(2, Math.ceil(geometry.length / Math.max(step, 1))),
  );
  const ratios = [idealRatio];
  for (let index = 0; index <= intervals; index += 1) ratios.push(index / intervals);
  // The label's own stretch may be shorter than the step along the whole route: it gets
  // candidates of its own, so a free point on it is found whenever one exists.
  if (home) {
    const homeIntervals = Math.min(
      MAX_CANDIDATES - 1,
      Math.max(2, Math.ceil((home.end - home.start) / SHARE_STEP)),
    );
    for (let index = 0; index <= homeIntervals; index += 1) {
      const offset = home.start + ((home.end - home.start) * index) / homeIntervals;
      ratios.push(offset / geometry.length);
    }
  }
  return [...new Set(ratios.map((ratio) => Math.round(ratio * 1_000_000) / 1_000_000))].sort(
    (first, second) =>
      Math.abs(first - idealRatio) - Math.abs(second - idealRatio) || first - second,
  );
}

function compareRects(first: GraphRect, second: GraphRect): number {
  return (
    first.x - second.x ||
    first.y - second.y ||
    first.width - second.width ||
    first.height - second.height
  );
}

function requestGeometry(request: GraphEdgeLabelRequest): PathGeometry | null {
  const source = { x: finiteOr(request.source.x, 0), y: finiteOr(request.source.y, 0) };
  const target = {
    x: finiteOr(request.target.x, source.x),
    y: finiteOr(request.target.y, source.y),
  };
  const fallbackPath = `M${source.x} ${source.y}L${target.x} ${target.y}`;
  return (
    parsePath(request.pathData ?? pathDataFromPoints(request.pathPoints) ?? fallbackPath) ??
    parsePath(fallbackPath)
  );
}

/**
 * The straight pieces of a route as arc-length ranges. Consecutive lines that run on in the
 * same direction are one piece: the Smooth-Step renderer ends a route with a short stub before
 * the handle, and the stub belongs to the segment that leads into the card.
 */
function straightPieces(geometry: PathGeometry): OwnStretch[] {
  const pieces: OwnStretch[] = [];
  let offset = 0;
  let previous: LineSegment | undefined;
  for (const segment of geometry.segments) {
    const start = offset;
    offset += segment.length;
    if (segment.kind !== "line") {
      previous = undefined;
      continue;
    }
    const last = pieces.at(-1);
    if (previous && last && last.end === start && sameDirection(previous, segment)) {
      last.end = offset;
    } else pieces.push({ start, end: offset });
    previous = segment;
  }
  return pieces;
}

function sameDirection(first: LineSegment, second: LineSegment): boolean {
  const firstX = (first.to.x - first.from.x) / first.length;
  const firstY = (first.to.y - first.from.y) / first.length;
  const secondX = (second.to.x - second.from.x) / second.length;
  const secondY = (second.to.y - second.from.y) / second.length;
  return (
    Math.abs(firstX * secondY - firstY * secondX) < 1e-6 && firstX * secondX + firstY * secondY > 0
  );
}

/**
 * Where on its own part the label of an edge with a shared trunk aims (T-579): on the last own
 * stretch before the target that is long enough for the label, and there on the last straight
 * piece of it that is long enough as well -- the segment that leads into the target card --
 * else in the middle of that stretch.
 *
 * Fallback: when no own stretch is long enough, the middle of the longest one (the later one
 * on a tie) takes the label's centre; the label may then reach over the trunk line, but its
 * centre stays on the edge's own part. An edge with no own stretch at all -- two edges drawn on
 * the very same course -- gets nothing here and is placed by the rules for an unshared edge.
 */
function homeOnOwnPart(
  geometry: PathGeometry,
  stretches: readonly OwnStretch[],
  size: GraphSize,
): { stretch: OwnStretch; offset: number } | undefined {
  const usable = stretches.filter((stretch) => stretch.end > stretch.start);
  const reaches = (start: number, end: number) =>
    end - start >= extentAlongRoute(geometry, (start + end) / 2, size);
  for (const stretch of [...usable].reverse()) {
    if (!reaches(stretch.start, stretch.end)) continue;
    for (const piece of [...straightPieces(geometry)].reverse()) {
      const from = Math.max(piece.start, stretch.start);
      const to = Math.min(piece.end, stretch.end);
      if (to > from && reaches(from, to)) return { stretch, offset: (from + to) / 2 };
    }
    return { stretch, offset: (stretch.start + stretch.end) / 2 };
  }
  let longest: OwnStretch | undefined;
  for (const stretch of usable) {
    if (!longest || stretch.end - stretch.start >= longest.end - longest.start) longest = stretch;
  }
  return longest && { stretch: longest, offset: (longest.start + longest.end) / 2 };
}

/**
 * Places labels exclusively on their own rendered edge. If a dense graph has
 * no collision-free path point, the least-overlapping on-edge point wins and
 * is reported through `collides` rather than being detached from the edge.
 *
 * Where edges share a trunk, a label prefers the part of its edge that no other edge runs
 * along (T-579; see homeOnOwnPart for the fallback). Freedom from collisions still ranks first:
 * when every point of the own part collides with a card or another label, the least-colliding
 * point of the whole edge wins, as before.
 */
export function placeGraphEdgeLabels(
  requests: readonly GraphEdgeLabelRequest[],
  obstacles: readonly GraphRect[],
  options: GraphEdgeLabelPlacementOptions = {},
): ReadonlyMap<string, GraphEdgeLabelPlacement> {
  const clearance = nonNegative(options.clearance ?? DEFAULT_CLEARANCE, DEFAULT_CLEARANCE);
  const step = Math.max(1, nonNegative(options.normalStep ?? DEFAULT_PATH_STEP, DEFAULT_PATH_STEP));
  const normalizedObstacles = obstacles.map(normalizedRect).sort(compareRects);
  const placements = new Map<string, GraphEdgeLabelPlacement>();
  const placedBounds: GraphRect[] = (options.reserved ?? []).map(normalizedRect);
  const sorted = [...requests].sort((first, second) => first.id.localeCompare(second.id));
  const geometries = new Map(sorted.map((request) => [request, requestGeometry(request)]));
  const shapes = new Map(
    [...geometries].flatMap(([request, geometry]) =>
      geometry ? [[request, routeShape(geometry)] as const] : [],
    ),
  );
  const otherShapes = (options.otherRoutes ?? []).flatMap((route) => {
    const geometry = parsePath(route.pathData ?? pathDataFromPoints(route.pathPoints) ?? "");
    return geometry ? [routeShape(geometry)] : [];
  });

  for (const request of sorted) {
    if (placements.has(request.id)) throw new Error(`Duplicate graph edge label id: ${request.id}`);
    const source = { x: finiteOr(request.source.x, 0), y: finiteOr(request.source.y, 0) };
    const target = {
      x: finiteOr(request.target.x, source.x),
      y: finiteOr(request.target.y, source.y),
    };
    const idealCenter = {
      x: finiteOr(request.idealCenter.x, (source.x + target.x) / 2),
      y: finiteOr(request.idealCenter.y, (source.y + target.y) / 2),
    };
    const size = {
      width: nonNegative(request.size.width, 0),
      height: nonNegative(request.size.height, 0),
    };
    const hitSize = {
      width: Math.max(size.width, nonNegative(request.hitTarget?.width ?? 0, 0)),
      height: Math.max(size.height, nonNegative(request.hitTarget?.height ?? 0, 0)),
    };
    const geometry = geometries.get(request);
    if (!geometry) continue;
    const others = [
      ...[...shapes].flatMap(([other, shape]) => (other === request ? [] : [shape])),
      ...otherShapes,
    ];
    const { stretches, shared } = ownStretches(geometry, others);
    const aim = shared ? homeOnOwnPart(geometry, stretches, size) : undefined;
    const home = aim?.stretch;
    const idealRatio = aim ? aim.offset / geometry.length : nearestPathRatio(geometry, idealCenter);
    const ideal = home ? pathPointAt(geometry, idealRatio) : idealCenter;
    const ownership = (pathRatio: number): number => {
      if (!home) return 0;
      const offset = pathRatio * geometry.length;
      const stretch = stretches.find(
        (candidate) => offset >= candidate.start && offset <= candidate.end,
      );
      if (!stretch) return 2;
      const reach = extentAlongRoute(geometry, offset, size) / 2;
      return offset - reach >= stretch.start && offset + reach <= stretch.end ? 0 : 1;
    };
    let bestPlacement: GraphEdgeLabelPlacement | undefined;
    let bestHitBounds: GraphRect | undefined;
    let bestScore: CandidateScore | undefined;
    const candidates = candidateRatios(geometry, idealRatio, step, home).map((pathRatio) => {
      const center = pathPointAt(geometry, pathRatio);
      return { pathRatio, center, hitBounds: boundsAt(center, hitSize) };
    });
    const inReach = rectsInReach(
      candidates.map((candidate) => candidate.hitBounds),
      [normalizedObstacles, placedBounds],
      clearance,
    );
    candidates.forEach(({ pathRatio, center, hitBounds }, candidateIndex) => {
      const score = scoreCandidate(hitBounds, ideal, inReach, candidateIndex, ownership(pathRatio));
      if (bestScore && !better(score, bestScore)) return;
      bestScore = score;
      bestHitBounds = hitBounds;
      bestPlacement = {
        id: request.id,
        center,
        bounds: boundsAt(center, size),
        candidateIndex,
        pathRatio,
        collides: score.collisions > 0,
      };
    });
    if (!bestPlacement || !bestHitBounds) continue;
    placements.set(request.id, bestPlacement);
    placedBounds.push(bestHitBounds);
  }
  return placements;
}
