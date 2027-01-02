import type { MessageKey } from "../../../i18n";
import {
  graphConnectionHandles,
  graphConnectionKey,
  graphConnectionKind,
  graphEdgeAppearanceLabels,
  graphEdgeLineStyle,
  graphRelationshipKind,
} from "../../graph";
import type {
  FigureEdge,
  FigureKind,
  FigureNode,
  RelationshipVersion,
  TimelineMoment,
} from "../model";

export type SemanticZoomTier = "detail" | "compact" | "overview";

export const GRID_SIZE = 48;

function relationshipColor(edge: FigureEdge): NonNullable<FigureEdge["color"]> {
  return edge.color ?? (edge.style === "gold" ? "gold" : "auto");
}

export function kindLabel(kind: FigureKind | undefined, t: (key: MessageKey) => string): string {
  if (kind === "ort") return t("place");
  if (kind === "konzept") return t("concept");
  if (kind === "tier") return t("animal");
  if (kind === "organisation") return t("organisation");
  if (kind === "objekt") return t("object");
  return t("figure");
}

/** The labels the two relationship inspectors of the figure board share. */
export function relationshipInspectorLabels(t: (key: MessageKey) => string) {
  return {
    title: t("relationship"),
    directed: t("directed"),
    conflict: t("relationConflict"),
    ...graphEdgeAppearanceLabels(t),
  };
}

/** The zoom at which each tier begins. */
const TIER_BEGINS = { overview: 0, compact: 0.34, detail: 0.68 } as const;

export function semanticZoomTier(zoom: number): SemanticZoomTier {
  if (zoom < TIER_BEGINS.compact) return "overview";
  if (zoom < TIER_BEGINS.detail) return "compact";
  return "detail";
}

/** The same zooms in order, for a fit that has to know the cards of every tier. */
export const SEMANTIC_ZOOM_TIER_STARTS = Object.values(TIER_BEGINS);

/*
 * A card is 200x96 (see .story-node). Two cards clear each other once they are a card plus
 * a gutter apart; both distances are multiples of GRID_SIZE so a nudged card still sits on
 * the same grid a single drag snaps to.
 */
const CARD_CLEARANCE_X = 5 * GRID_SIZE;
const CARD_CLEARANCE_Y = 3 * GRID_SIZE;

/** Snap to the grid. The `|| 0` folds the negative zero that -24 would otherwise produce. */
function snap(value: number) {
  return Math.round(value / GRID_SIZE) * GRID_SIZE || 0;
}

function overlaps(a: { x: number; y: number }, b: { x: number; y: number }) {
  return Math.abs(a.x - b.x) < CARD_CLEARANCE_X && Math.abs(a.y - b.y) < CARD_CLEARANCE_Y;
}

/** Grid offsets ordered by how far they move a card, nearest first. */
function* nearbyCells(): Generator<{ x: number; y: number }> {
  yield { x: 0, y: 0 };
  for (let ring = 1; ring <= 40; ring += 1) {
    for (let column = -ring; column <= ring; column += 1) {
      for (let row = -ring; row <= ring; row += 1) {
        if (Math.max(Math.abs(column), Math.abs(row)) !== ring) continue;
        yield { x: column * GRID_SIZE, y: row * GRID_SIZE };
      }
    }
  }
}

/**
 * Tidy the surface: snap every element to the grid, then move apart the ones that would
 * still sit on top of each other.
 *
 * Rounding alone was not enough -- it could even push two overlapping cards onto exactly the
 * same coordinates. Elements are visited top-to-bottom and left-to-right, and one that has
 * room where it already stands does not move at all, so the arrangement the author built
 * survives and the result is the same on every run.
 *
 * A pinned card keeps its place, on the grid or off it, and the others give way to it.
 */
export function alignNodesToGrid(nodes: FigureNode[]) {
  const order = nodes
    .map((node, index) => ({ node, index }))
    .filter(({ node }) => !node.pinned)
    .sort(
      (left, right) =>
        left.node.y - right.node.y || left.node.x - right.node.x || left.index - right.index,
    );
  const placed: Array<{ x: number; y: number }> = nodes.filter((node) => node.pinned);
  const positions = new Map<number, { x: number; y: number }>();

  for (const { node, index } of order) {
    const snapped = { x: snap(node.x), y: snap(node.y) };
    let spot = snapped;
    for (const offset of nearbyCells()) {
      spot = { x: snapped.x + offset.x, y: snapped.y + offset.y };
      if (!placed.some((other) => overlaps(spot, other))) break;
    }
    placed.push(spot);
    positions.set(index, spot);
  }

  return nodes.map((node, index) => ({ ...node, ...positions.get(index) }));
}

export function resolveRelationship(
  edge: FigureEdge,
  timeline: TimelineMoment[],
  activeId: string | null,
): FigureEdge & { active: boolean } {
  const base = { ...edge, active: edge.active !== false };
  if (!activeId) return base;
  const activeIndex = timeline.findIndex((moment) => moment.id === activeId);
  const versions = (edge.versions || [])
    .filter((item) => {
      const index = timeline.findIndex((moment) => moment.id === item.momentId);
      return index >= 0 && index <= activeIndex;
    })
    .sort(
      (a, b) =>
        timeline.findIndex((moment) => moment.id === a.momentId) -
        timeline.findIndex((moment) => moment.id === b.momentId),
    );
  return versions.reduce<FigureEdge & { active: boolean }>(
    // biome-ignore lint/performance/noAccumulatingSpread: a relationship has a handful of versions, and a fresh object per step keeps `base` untouched.
    (current, version) => ({ ...current, ...version, id: edge.id, active: version.active }),
    base,
  );
}

export function resolveRelationshipOverview(
  edge: FigureEdge,
  timeline: TimelineMoment[],
): FigureEdge & { active: boolean } {
  const ordered = [...(edge.versions || [])].sort(
    (a, b) =>
      timeline.findIndex((moment) => moment.id === a.momentId) -
      timeline.findIndex((moment) => moment.id === b.momentId),
  );
  const labels = [
    edge.label,
    ...ordered.filter((version) => version.active).map((version) => version.label),
  ].filter((label): label is string => !!label?.trim());
  const distinctLabels = labels.filter((label, index) => labels.indexOf(label) === index);
  const latestActive = [...ordered].reverse().find((version) => version.active);
  return {
    ...edge,
    ...(latestActive || {}),
    id: edge.id,
    from: edge.from,
    to: edge.to,
    label: distinctLabels.join(" → "),
    active: edge.active !== false || ordered.some((version) => version.active),
  };
}

export function patchRelationship(
  edge: FigureEdge,
  timeline: TimelineMoment[],
  activeId: string | null,
  patch: Partial<FigureEdge>,
): FigureEdge {
  if (!activeId) {
    const next = { ...edge, ...patch };
    if (
      patch.lineStyle !== undefined ||
      patch.relationshipKind !== undefined ||
      patch.color !== undefined
    ) {
      next.lineStyle = patch.lineStyle ?? graphEdgeLineStyle(edge);
      next.relationshipKind = patch.relationshipKind ?? graphRelationshipKind(edge);
      next.color = patch.color ?? relationshipColor(edge);
      delete next.style;
    }
    return next;
  }
  const current = resolveRelationship(edge, timeline, activeId);
  const version: RelationshipVersion = {
    momentId: activeId,
    from: current.from,
    to: current.to,
    label: current.label,
    lineStyle: graphEdgeLineStyle(current),
    relationshipKind: graphRelationshipKind(current),
    directed: current.directed,
    color: relationshipColor(current),
    active: patch.active ?? current.active,
  };
  if (patch.from !== undefined) version.from = patch.from;
  if (patch.to !== undefined) version.to = patch.to;
  if (patch.label !== undefined) {
    if (patch.label.trim()) version.label = patch.label;
    else delete version.label;
  }
  if (patch.style !== undefined) version.style = patch.style;
  if (patch.lineStyle !== undefined) version.lineStyle = patch.lineStyle;
  if (patch.relationshipKind !== undefined) version.relationshipKind = patch.relationshipKind;
  if (patch.directed !== undefined) version.directed = patch.directed;
  if (patch.color !== undefined) version.color = patch.color;
  return {
    ...edge,
    versions: [...(edge.versions || []).filter((item) => item.momentId !== activeId), version],
  };
}

export function relationshipLabelEditor(
  edge: FigureEdge,
  timeline: TimelineMoment[],
  activeId: string | null,
) {
  if (!activeId) return { value: edge.label || "", inherited: "" };
  const version = edge.versions?.find((item) => item.momentId === activeId);
  const index = timeline.findIndex((moment) => moment.id === activeId);
  const inherited =
    index > 0
      ? resolveRelationship(edge, timeline, timeline[index - 1].id).label || ""
      : edge.label || "";
  return { value: version?.label || "", inherited: version?.label ? "" : inherited };
}

export function figureIsDeceased(
  figure: FigureNode,
  timeline: TimelineMoment[],
  activeId: string | null,
) {
  if (!figure.diedMomentId || !activeId) return false;
  const death = timeline.findIndex((moment) => moment.id === figure.diedMomentId);
  const active = timeline.findIndex((moment) => moment.id === activeId);
  return death >= 0 && active >= death;
}

export function connectionKind(
  sourceHandle?: string | null,
  targetHandle?: string | null,
): "directed" | "undirected" | null {
  return graphConnectionKind(sourceHandle, targetHandle);
}

export function relationshipKey(from: string, to: string, directed: boolean) {
  return graphConnectionKey(from, to, directed);
}

/** The relationship that already connects these two in the same way at the active moment. */
export function activeRelationshipLike(
  edges: FigureEdge[],
  timeline: TimelineMoment[],
  activeId: string | null,
  candidate: Pick<FigureEdge, "from" | "to" | "directed">,
) {
  const candidateKey = relationshipKey(candidate.from, candidate.to, !!candidate.directed);
  return edges.find((edge) => {
    const resolved = resolveRelationship(edge, timeline, activeId);
    return (
      resolved.active &&
      relationshipKey(resolved.from, resolved.to, !!resolved.directed) === candidateKey
    );
  });
}

/** Whether a relationship changed to `candidate` would be there twice. */
export function relationshipConflicts(
  edges: FigureEdge[],
  timeline: TimelineMoment[],
  activeId: string | null,
  edgeId: string,
  candidate: Pick<FigureEdge, "from" | "to" | "directed">,
) {
  const others = edges.filter((edge) => edge.id !== edgeId);
  return Boolean(activeRelationshipLike(others, timeline, activeId, candidate));
}

/** A new relationship. Drawn at a moment, it exists from that moment on and not before. */
export function newRelationship(
  ends: Pick<FigureEdge, "id" | "from" | "to" | "fromHandle" | "toHandle"> & { directed: boolean },
  activeMomentId: string | null,
): FigureEdge {
  const look = {
    label: "",
    lineStyle: "solid",
    relationshipKind: "general",
    color: "auto",
  } as const;
  return {
    ...ends,
    ...look,
    ...(activeMomentId
      ? {
          active: false,
          versions: [{ momentId: activeMomentId, ...look, directed: ends.directed, active: true }],
        }
      : {}),
  };
}

export function relationshipHandles(edge: FigureEdge, nodes: FigureNode[]) {
  const handles = graphConnectionHandles(
    {
      sourceId: edge.from,
      targetId: edge.to,
      directed: !!edge.directed,
    },
    nodes,
    GRID_SIZE,
  );
  return { from: handles.source, to: handles.target };
}
