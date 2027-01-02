import type { Edge } from "@xyflow/react";
import {
  type GraphPoint,
  type GraphRect,
  type GraphRelationshipEdgeData,
  graphEdgeRoute,
  positionGraphRelationshipEdgeLabels,
  sampleGraphSmoothStepPath,
} from "../../graph";
import type { FigureNode, FigureState, TimelineMoment } from "../model";
import { belongsOnFigureBoard, createRelationshipFlowEdges } from "./figureCanvasModel";

/** How often things cover each other on the figure board, each pair counted once (T-663). */
export type BoardOverlaps = {
  cardCard: number;
  /** A line under a card that is neither of its ends. */
  lineCard: number;
  /** A line that runs back under one of its own two cards. */
  lineOwnCard: number;
  labelCard: number;
  labelLabel: number;
  /** A label on a point where two other lines cross or where a foreign line runs under it. */
  labelLine: number;
  /** Two lines without a common end that run on top of each other for 24 or more. */
  lineLine: number;
};

export const CARD = { width: 200, height: 96 };
export const FAVOURITE = { width: 240, height: 112 };

export function cardRect(node: FigureNode): GraphRect {
  return { x: node.x, y: node.y, ...(node.important ? FAVOURITE : CARD) };
}

const covers = (a: GraphRect, b: GraphRect) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** Whether the segment passes through the inside of the rectangle (Liang-Barsky). */
export function segmentInside(from: GraphPoint, to: GraphPoint, rect: GraphRect, inset = 1) {
  const left = rect.x + inset;
  const right = rect.x + rect.width - inset;
  const top = rect.y + inset;
  const bottom = rect.y + rect.height - inset;
  let start = 0;
  let end = 1;
  const clip = (p: number, q: number) => {
    if (p === 0) return q > 0;
    const r = q / p;
    if (p < 0) start = Math.max(start, r);
    else end = Math.min(end, r);
    return start < end;
  };
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  return (
    clip(-dx, from.x - left) &&
    clip(dx, right - from.x) &&
    clip(-dy, from.y - top) &&
    clip(dy, bottom - from.y)
  );
}

export const routeInside = (points: readonly GraphPoint[], rect: GraphRect) =>
  points.some((point, index) => index > 0 && segmentInside(points[index - 1], point, rect));

type Run = { level: boolean; at: number; from: number; to: number };

/** The level and upright stretches of a route that are long enough to hide another line. */
export function straightRuns(points: readonly GraphPoint[], least = 24): Run[] {
  const runs: Run[] = [];
  for (let index = 1; index < points.length; index += 1) {
    const [p, q] = [points[index - 1], points[index]];
    const level = Math.abs(p.y - q.y) < 0.5;
    if (!level && Math.abs(p.x - q.x) >= 0.5) continue;
    const run = level
      ? { level, at: p.y, from: Math.min(p.x, q.x), to: Math.max(p.x, q.x) }
      : { level, at: p.x, from: Math.min(p.y, q.y), to: Math.max(p.y, q.y) };
    if (run.to - run.from >= least) runs.push(run);
  }
  return runs;
}

const lieOnEachOther = (a: readonly Run[], b: readonly Run[]) =>
  a.some((run) =>
    b.some(
      (other) =>
        run.level === other.level &&
        Math.abs(run.at - other.at) < 2 &&
        Math.min(run.to, other.to) - Math.max(run.from, other.from) >= 24,
    ),
  );

/** The board as React Flow is given it: cards with their size, lines with their labels placed. */
export function drawnBoard(
  state: FigureState,
  timeline: TimelineMoment[],
  route?: (nodes: FigureNode[], edges: Edge[]) => Edge[],
) {
  const figures = state.nodes.filter(belongsOnFigureBoard);
  const ids = new Set(figures.map((figure) => figure.id));
  const flowNodes = figures.map((figure) => {
    const { x, y, width, height } = cardRect(figure);
    return { id: figure.id, position: { x, y }, data: {}, width, height };
  });
  const edges = createRelationshipFlowEdges(state, timeline, null).filter(
    (edge) => ids.has(edge.source) && ids.has(edge.target),
  );
  const drawn = positionGraphRelationshipEdgeLabels(
    flowNodes,
    route ? route(figures, edges) : edges,
    { onLabelClick: () => {}, avoidLines: Boolean(route) },
  );
  return { figures, edges: drawn };
}

export function measureOverlaps(figures: FigureNode[], edges: readonly Edge[]): BoardOverlaps {
  const rects = new Map(figures.map((figure) => [figure.id, cardRect(figure)]));
  const cards = [...rects];
  const count: BoardOverlaps = {
    cardCard: 0,
    lineCard: 0,
    lineOwnCard: 0,
    labelCard: 0,
    labelLabel: 0,
    labelLine: 0,
    lineLine: 0,
  };
  cards.forEach(([, a], index) => {
    for (const [, b] of cards.slice(index + 1)) if (covers(a, b)) count.cardCard += 1;
  });
  const lines = edges.flatMap((edge) => {
    const source = rects.get(edge.source);
    const target = rects.get(edge.target);
    if (!source || !target) return [];
    const data = edge.data as GraphRelationshipEdgeData;
    const path = data.pathData ?? graphEdgeRoute(edge, source, target).pathData;
    const points = sampleGraphSmoothStepPath(path);
    const { labelPlacement: at, labelSize: size } = data;
    const label = at && size && { x: at.x - size.width / 2, y: at.y - size.height / 2, ...size };
    return [{ edge, points, label }];
  });
  for (const { edge, points, label } of lines) {
    for (const [id, rect] of cards) {
      if (routeInside(points, rect)) {
        if (id === edge.source || id === edge.target) count.lineOwnCard += 1;
        else count.lineCard += 1;
      }
      if (label && covers(label, rect)) count.labelCard += 1;
    }
  }
  const runs = new Map(lines.map(({ edge, points }) => [edge.id, straightRuns(points)]));
  lines.forEach(({ edge }, index) => {
    for (const other of lines.slice(index + 1)) {
      const ends = [other.edge.source, other.edge.target];
      if (ends.includes(edge.source) || ends.includes(edge.target)) continue;
      if (lieOnEachOther(runs.get(edge.id) ?? [], runs.get(other.edge.id) ?? []))
        count.lineLine += 1;
    }
  });
  lines.forEach(({ label, edge }, index) => {
    if (!label) return;
    for (const other of lines.slice(index + 1))
      if (other.label && covers(label, other.label)) count.labelLabel += 1;
    for (const other of lines)
      if (other.edge.id !== edge.id && routeInside(other.points, label)) count.labelLine += 1;
  });
  return count;
}
