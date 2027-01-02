import {
  BaseEdge,
  type Edge,
  EdgeLabelRenderer,
  type EdgeProps,
  getSmoothStepPath,
  type Node,
  Position,
  useStoreApi,
} from "@xyflow/react";
import { Clock3, GitFork } from "lucide-react";
import {
  type CSSProperties,
  memo,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from "react";
import { Button } from "../../design";
import { GRAPH_CONNECTION_HANDLES } from "./connectionModel";
import {
  type GraphEdgeLabelMetrics,
  type GraphEdgeRouteShape,
  type GraphPoint,
  type GraphRect,
  type GraphSize,
  graphEdgeLabelMinZoom,
  graphEdgeRouteShape,
  placeGraphEdgeLabels,
  routeMeets,
} from "./edgeLabelPlacement";
import { GRAPH_RELATIONSHIP_EDGE_TYPE } from "./edgePresentation";
import { type CoursePlan, courseOf, drawCourse } from "./lineCourses";
import "./GraphRelationshipEdge.css";

const FALLBACK_NODE_SIZE = { width: 200, height: 96 } as const;
const LABEL_HEIGHT = 24;
const LABEL_MIN_WIDTH = 44;
const LABEL_MAX_WIDTH = 220;
const INTERACTIVE_TARGET_SIZE = 44;
// Below this zoom a 44px target no longer fits into the room placement keeps free of cards.
const POINTER_TARGET_MIN_ZOOM = graphEdgeLabelMinZoom(INTERACTIVE_TARGET_SIZE);
const JOURNEY_HANDLE_INLINE_RATIO = 0.26;

export type GraphEdgeLabelBadge = "kinship" | "temporal";

type GraphLabelNode = Pick<Node, "id" | "position"> &
  Partial<Pick<Node, "data" | "measured" | "width" | "height" | "style">>;

export type GraphRelationshipEdgeData = {
  [key: string]: unknown;
  labelPlacement?: { x: number; y: number };
  labelSize?: GraphSize;
  labelCollisionFallback?: boolean;
  labelPathRatio?: number;
  pathData?: string;
  labelBadges?: readonly GraphEdgeLabelBadge[];
  labelTitle?: string;
  onLabelClick?: (edgeId: string) => void;
};

/** The badges this version draws; a stored edge may carry others. */
function labelBadgesOf(data: GraphRelationshipEdgeData | undefined): GraphEdgeLabelBadge[] {
  return (data?.labelBadges ?? []).filter((badge) => badge === "kinship" || badge === "temporal");
}

export type GraphRelationshipFlowEdge = Edge<
  GraphRelationshipEdgeData,
  typeof GRAPH_RELATIONSHIP_EDGE_TYPE
>;

function numericDimension(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value !== "string" || !value.endsWith("px")) return undefined;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function nodeSize(node: GraphLabelNode): GraphSize {
  return {
    width:
      node.measured?.width ??
      node.width ??
      numericDimension(node.style?.width) ??
      FALLBACK_NODE_SIZE.width,
    height:
      node.measured?.height ??
      node.height ??
      numericDimension(node.style?.height) ??
      FALLBACK_NODE_SIZE.height,
  };
}

function nodeObstacle(node: GraphLabelNode) {
  const size = nodeSize(node);
  const data = (node.data ?? {}) as {
    guests?: readonly unknown[];
    item?: { kind?: string };
  };
  const isStoryboardGroup = data.item?.kind === "group";
  return {
    x: node.position.x,
    y: node.position.y,
    width: size.width,
    // A group is a container. Only its named header is content that labels
    // must avoid; treating the full group as blocked would eject internal labels.
    height: isStoryboardGroup
      ? Math.min(size.height, 52)
      : size.height + (data.guests?.length ? 22 : 0),
  };
}

function graphHandleAnchor(
  rect: GraphRect,
  handleId: string | null | undefined,
  role: "source" | "target",
): { point: GraphPoint; position: Position } {
  const horizontalCenter = rect.x + rect.width / 2;
  const verticalCenter = rect.y + rect.height / 2;
  switch (handleId) {
    case GRAPH_CONNECTION_HANDLES.incoming:
      return { point: { x: rect.x, y: verticalCenter }, position: Position.Left };
    case GRAPH_CONNECTION_HANDLES.outgoing:
      return {
        point: { x: rect.x + rect.width, y: verticalCenter },
        position: Position.Right,
      };
    case GRAPH_CONNECTION_HANDLES.neutralTop:
      return { point: { x: horizontalCenter, y: rect.y }, position: Position.Top };
    case GRAPH_CONNECTION_HANDLES.neutralBottom:
      return {
        point: { x: horizontalCenter, y: rect.y + rect.height },
        position: Position.Bottom,
      };
    case "journey-top":
      return {
        point: { x: rect.x + rect.width * JOURNEY_HANDLE_INLINE_RATIO, y: rect.y },
        position: Position.Top,
      };
    case "journey-bottom":
      return {
        point: {
          x: rect.x + rect.width * JOURNEY_HANDLE_INLINE_RATIO,
          y: rect.y + rect.height,
        },
        position: Position.Bottom,
      };
    default:
      return role === "source"
        ? {
            point: { x: rect.x + rect.width, y: verticalCenter },
            position: Position.Right,
          }
        : { point: { x: rect.x, y: verticalCenter }, position: Position.Left };
  }
}

function graphEdgeRoute(
  edge: Edge,
  sourceRect: GraphRect,
  targetRect: GraphRect,
  plan: CoursePlan | undefined,
) {
  const source = graphHandleAnchor(sourceRect, edge.sourceHandle, "source");
  const target = graphHandleAnchor(targetRect, edge.targetHandle, "target");
  const [pathData, labelX, labelY] = getSmoothStepPath({
    sourceX: source.point.x,
    sourceY: source.point.y,
    sourcePosition: source.position,
    targetX: target.point.x,
    targetY: target.point.y,
    targetPosition: target.position,
  });
  const course = plan && courseOf(plan, edge, sourceRect, targetRect);
  return {
    source: source.point,
    target: target.point,
    idealCenter: { x: labelX, y: labelY },
    pathData: course ? drawCourse(course, source.point, target.point) : pathData,
  };
}

/**
 * The route shapes of every edge of a full pass, keyed by the pass's result. A drag keeps that
 * result (`keep.positioned`); an edge that touches no moved card keeps its course, so its
 * shape is taken from here instead of being routed again on every frame (T-579).
 */
const routeShapesOfPass = new WeakMap<readonly Edge[], ReadonlyMap<string, GraphEdgeRouteShape>>();

export function graphEdgeLabelSize(label: string, badgeCount = 0): GraphSize {
  const normalizedLength = Array.from(label.trim().replace(/\s+/g, " ")).length;
  const badgeWidth = badgeCount ? badgeCount * 14 + (normalizedLength ? 6 : 0) : 0;
  return {
    width: Math.min(
      LABEL_MAX_WIDTH,
      Math.max(LABEL_MIN_WIDTH, 18 + normalizedLength * 6.5 + badgeWidth),
    ),
    height: LABEL_HEIGHT,
  };
}

type OnLabelClick = ((edgeId: string) => void) | undefined;
type Shape = ReturnType<typeof graphEdgeRouteShape>;

/** How large the label of an edge is; undefined for an edge that shows none. */
function edgeLabelSizeOf(edge: Edge): GraphSize | undefined {
  const label = typeof edge.label === "string" ? edge.label.trim() : "";
  const badges = labelBadgesOf(edge.data as GraphRelationshipEdgeData | undefined);
  return label || badges.length ? graphEdgeLabelSize(label, badges.length) : undefined;
}

/** What a placed label covers; where it takes clicks, with the area that takes them. */
function labelRoom(at: GraphPoint, size: GraphSize, onLabelClick?: OnLabelClick): GraphRect {
  const { width, height } = onLabelClick ? labelHitTargetSize(size, 1) : size;
  return { x: at.x - width / 2, y: at.y - height / 2, width, height };
}

const overlap = (a: GraphRect, b: GraphRect) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

const pathOf = (edge: Edge | undefined) =>
  (edge?.data as GraphRelationshipEdgeData | undefined)?.pathData;

function withData<EdgeType extends Edge>(
  edge: EdgeType,
  data: GraphRelationshipEdgeData,
): EdgeType {
  return { ...edge, data: { ...(edge.data ?? {}), ...data } };
}

const clickable = (edge: Edge, onLabelClick: OnLabelClick) =>
  edge.selectable === false || !onLabelClick ? {} : { onLabelClick };

/** The label of an unchanged line where it was, unless a card or a new line has come there. */
function stayingLabel(
  edge: Edge,
  before: GraphRelationshipEdgeData,
  around: {
    obstacles: readonly GraphRect[];
    news: readonly GraphEdgeRouteShape[];
    onLabelClick: OnLabelClick;
  },
): { data: GraphRelationshipEdgeData; room: GraphRect } | undefined {
  const { labelPlacement, labelSize, labelCollisionFallback, labelPathRatio } = before;
  const size = edgeLabelSizeOf(edge);
  if (!labelPlacement || !labelSize || !size || labelCollisionFallback) return undefined;
  if (!sameFields(size, labelSize)) return undefined;
  const room = labelRoom(labelPlacement, labelSize, around.onLabelClick);
  const card = labelRoom(labelPlacement, labelSize);
  if (around.obstacles.some((obstacle) => overlap(obstacle, room))) return undefined;
  if (around.news.some((shape) => routeMeets(shape, card))) return undefined;
  return {
    data: {
      labelPlacement,
      labelSize,
      labelCollisionFallback,
      labelPathRatio,
      ...clickable(edge, around.onLabelClick),
    },
    room,
  };
}

/**
 * Adds deterministic label positions to relationship edges in unscaled Flow
 * coordinates. Keeping this outside the renderer makes all labels participate
 * in one collision pass, including parallel edges.
 */
export function positionGraphRelationshipEdgeLabels<EdgeType extends Edge>(
  nodes: readonly GraphLabelNode[],
  edges: readonly EdgeType[],
  options: {
    onLabelClick?: (edgeId: string) => void;
    /**
     * A previous result for the same edges, and the nodes that moved since. Labels of edges
     * that touch none of those nodes stay as they were placed; only the others are placed
     * again, around them. Meant for the frames of a drag -- the full pass after it settles
     * every label once more.
     */
    keep?: { positioned: readonly EdgeType[]; movedNodeIds: ReadonlySet<string> };
    /**
     * The courses of the lines that go round the cards (T-663). A line without one, or one at a
     * card that has moved since, runs as React Flow draws it. With courses the labels also keep
     * off the other lines where they can.
     */
    courses?: CoursePlan;
    /**
     * The full pass before this one, read only with courses. A label stays where it was while
     * its line is the same and no card, and no line that is new, has come to lie there. Only the
     * others are placed again, around them: on a large board a fraction of the work.
     */
    after?: readonly EdgeType[];
    /** Work counters for tests: see GraphEdgeLabelMetrics. */
    metrics?: GraphEdgeLabelMetrics;
  } = {},
): EdgeType[] {
  const kept = new Map<string, EdgeType>();
  const reserved: GraphRect[] = [];
  if (options.keep) {
    const { movedNodeIds } = options.keep;
    for (const previous of options.keep.positioned) {
      const data = previous.data as GraphRelationshipEdgeData | undefined;
      if (!data?.labelPlacement || !data.labelSize) continue;
      if (movedNodeIds.has(previous.source) || movedNodeIds.has(previous.target)) continue;
      kept.set(previous.id, previous);
      reserved.push(labelRoom(data.labelPlacement, data.labelSize, options.onLabelClick));
    }
  }
  const nodeRects = new Map(
    nodes.map((node) => {
      const size = nodeSize(node);
      return [
        node.id,
        { x: node.position.x, y: node.position.y, width: size.width, height: size.height },
      ] as const;
    }),
  );
  const obstacles = nodes.map(nodeObstacle);
  const routes = new Map<string, ReturnType<typeof graphEdgeRoute>>();
  const { courses, onLabelClick } = options;
  const route = (edge: Edge, sourceRect: GraphRect, targetRect: GraphRect) => {
    if (options.metrics) options.metrics.routes += 1;
    return graphEdgeRoute(edge, sourceRect, targetRect, courses);
  };
  const settledShapes = options.keep ? routeShapesOfPass.get(options.keep.positioned) : undefined;
  const movedNodeIds = options.keep?.movedNodeIds;
  const shapes = new Map<string, GraphEdgeRouteShape>();
  /** The paths of edges without a label: nothing else hands them the course they have. */
  const coursed = new Map<string, string>();
  /** The course of every edge, and the shapes of those that are not as they were (`after`). */
  const ahead = new Map<string, { route: ReturnType<typeof graphEdgeRoute>; shape: Shape }>();
  if (options.after && courses) {
    const before = new Map(options.after.map((edge) => [edge.id, edge]));
    const knownShapes = routeShapesOfPass.get(options.after);
    const news: GraphEdgeRouteShape[] = [];
    for (const edge of edges) {
      const sourceRect = nodeRects.get(edge.source);
      const targetRect = nodeRects.get(edge.target);
      if (edge.type !== GRAPH_RELATIONSHIP_EDGE_TYPE || !sourceRect || !targetRect) continue;
      const edgeRoute = route(edge, sourceRect, targetRect);
      const same = pathOf(before.get(edge.id)) === edgeRoute.pathData;
      const known = same ? knownShapes?.get(edge.id) : undefined;
      const shape = known ?? graphEdgeRouteShape(edgeRoute, options.metrics);
      if (!known && shape) news.push(shape);
      ahead.set(edge.id, { route: edgeRoute, shape });
    }
    for (const edge of edges) {
      const pathData = ahead.get(edge.id)?.route.pathData;
      const data = before.get(edge.id)?.data as GraphRelationshipEdgeData | undefined;
      if (!pathData || data?.pathData !== pathData) continue;
      const placed = stayingLabel(edge, data, { obstacles, news, onLabelClick });
      if (!placed) continue;
      kept.set(edge.id, withData(edge, { ...placed.data, pathData }));
      reserved.push(placed.room);
    }
  }
  // Edges drawn without a label of their own in this pass still share trunks with the
  // labelled ones; the placement needs their routes to find each label's own part (T-579).
  const otherRoutes: GraphEdgeRouteShape[] = [];
  const requests = edges.flatMap((edge) => {
    if (edge.type !== GRAPH_RELATIONSHIP_EDGE_TYPE) return [];
    const sourceRect = nodeRects.get(edge.source);
    const targetRect = nodeRects.get(edge.target);
    if (!sourceRect || !targetRect) return [];
    const size = edgeLabelSizeOf(edge);
    const known = ahead.get(edge.id);
    if (!size || kept.has(edge.id)) {
      const unmoved =
        movedNodeIds && !movedNodeIds.has(edge.source) && !movedNodeIds.has(edge.target);
      const settledShape = known?.shape ?? (unmoved ? settledShapes?.get(edge.id) : undefined);
      const needsPath = courses && !kept.has(edge.id);
      const edgeRoute =
        known?.route ??
        (settledShape && !needsPath ? undefined : route(edge, sourceRect, targetRect));
      const shape = settledShape ?? (edgeRoute && graphEdgeRouteShape(edgeRoute, options.metrics));
      if (needsPath && edgeRoute) coursed.set(edge.id, edgeRoute.pathData);
      if (shape) {
        otherRoutes.push(shape);
        shapes.set(edge.id, shape);
      }
      return [];
    }
    const edgeRoute = known?.route ?? route(edge, sourceRect, targetRect);
    const shape = known?.shape ?? graphEdgeRouteShape(edgeRoute, options.metrics);
    routes.set(edge.id, edgeRoute);
    if (shape) shapes.set(edge.id, shape);
    return [
      {
        id: edge.id,
        source: edgeRoute.source,
        target: edgeRoute.target,
        idealCenter: edgeRoute.idealCenter,
        size,
        // The rendered target is 44 screen pixels; at zoom 1 that is 44 canvas units.
        ...(options.onLabelClick
          ? { hitTarget: { width: INTERACTIVE_TARGET_SIZE, height: INTERACTIVE_TARGET_SIZE } }
          : {}),
        pathData: edgeRoute.pathData,
        ...(shape ? { shape } : {}),
      },
    ];
  });
  const settle = (result: EdgeType[]) => {
    if (!options.keep) routeShapesOfPass.set(result, shapes);
    return result;
  };
  const unplaced = (edge: EdgeType): EdgeType => {
    const pathData = coursed.get(edge.id);
    return kept.get(edge.id) ?? (pathData ? withData(edge, { pathData }) : edge);
  };
  if (!requests.length) return settle(edges.map(unplaced));

  const placements = placeGraphEdgeLabels(requests, obstacles, {
    reserved,
    otherRoutes,
    ...(courses ? { avoidLines: true } : {}),
    ...(options.metrics ? { metrics: options.metrics } : {}),
  });
  return settle(
    edges.map((edge) => {
      const placement = placements.get(edge.id);
      const route = routes.get(edge.id);
      if (!placement || !route) return unplaced(edge);
      return withData(edge, {
        labelPlacement: placement.center,
        labelSize: { width: placement.bounds.width, height: placement.bounds.height },
        labelCollisionFallback: placement.collides,
        labelPathRatio: placement.pathRatio,
        pathData: route.pathData,
        ...clickable(edge, options.onLabelClick),
      });
    }),
  );
}

const sameFields = (
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  same: (key: string) => boolean = () => false,
) => {
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key] || same(key))
  );
};

/**
 * A full pass with the edges of the one before it wherever nothing about them changed, so that
 * React Flow draws only the others again.
 */
export function keepUnchangedEdges<EdgeType extends Edge>(
  placed: EdgeType[],
  before: readonly EdgeType[],
): EdgeType[] {
  const known = new Map(before.map((edge) => [edge.id, edge]));
  const result = placed.map((edge) => {
    const previous = known.get(edge.id);
    if (!previous) return edge;
    const a = (edge.data ?? {}) as GraphRelationshipEdgeData;
    const b = (previous.data ?? {}) as GraphRelationshipEdgeData;
    const samePlace = (key: string) =>
      (key === "labelPlacement" && a.labelPlacement && b.labelPlacement
        ? sameFields({ ...a.labelPlacement }, { ...b.labelPlacement })
        : false) ||
      (key === "labelSize" && a.labelSize && b.labelSize
        ? sameFields({ ...a.labelSize }, { ...b.labelSize })
        : false);
    return sameFields(edge, previous, (key) => key === "data" && sameFields(a, b, samePlace))
      ? previous
      : edge;
  });
  const shapes = routeShapesOfPass.get(placed);
  if (shapes) routeShapesOfPass.set(result, shapes);
  return result;
}

function cssToken(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function visibleLabel(label: ReactNode): string | null {
  if (typeof label !== "string") return null;
  const normalized = label.trim().replace(/\s+/g, " ");
  return normalized || null;
}

type InteractiveGraphEdgeLabelProps = {
  id: string;
  className: string;
  labelTitle?: string;
  labelSize?: GraphSize;
  positionStyle: CSSProperties;
  onLabelClick: (edgeId: string) => void;
  children: ReactNode;
};

/** The size of the button: the 44px pointer target, or the visible card where that does not fit. */
function labelHitTargetSize(labelSize: GraphSize, viewportZoom: number): GraphSize {
  if (viewportZoom < POINTER_TARGET_MIN_ZOOM) return labelSize;
  return {
    width: Math.max(labelSize.width, INTERACTIVE_TARGET_SIZE / viewportZoom),
    height: Math.max(labelSize.height, INTERACTIVE_TARGET_SIZE / viewportZoom),
  };
}

/**
 * A label that opens its relationship. Below `POINTER_TARGET_MIN_ZOOM` it gives up its pointer
 * target only: clicks reach what lies under it, and the button stays a tab stop, because the edge
 * line takes no key (D-742). It is the same element at every zoom, so it keeps the focus.
 */
function InteractiveGraphEdgeLabel({
  id,
  className,
  labelTitle,
  labelSize,
  positionStyle,
  onLabelClick,
  children,
}: InteractiveGraphEdgeLabelProps) {
  // The zoom is read from the store, not subscribed to through React: a subscription rendered
  // every label of the board again on every step of the wheel (T-372). The listener below
  // writes the new hit area straight onto the button; a render for any other reason reads
  // the zoom of that moment, so both always agree.
  const store = useStoreApi();
  // A boolean, so the label renders when the threshold is crossed and not on every step.
  const takesPointer = useSyncExternalStore(
    store.subscribe,
    () => store.getState().transform[2] >= POINTER_TARGET_MIN_ZOOM,
  );
  const button = useRef<HTMLButtonElement>(null);
  const hitTargetSize = labelSize
    ? labelHitTargetSize(labelSize, store.getState().transform[2])
    : undefined;
  const hitTargetStyle = hitTargetSize
    ? {
        ...positionStyle,
        width: `${hitTargetSize.width}px`,
        height: `${hitTargetSize.height}px`,
        minWidth: `${hitTargetSize.width}px`,
        minHeight: `${hitTargetSize.height}px`,
      }
    : positionStyle;
  const labelWidth = labelSize?.width;
  const labelHeight = labelSize?.height;
  useLayoutEffect(() => {
    if (labelWidth === undefined || labelHeight === undefined) return;
    let zoom = store.getState().transform[2];
    return store.subscribe((state) => {
      if (state.transform[2] === zoom) return;
      zoom = state.transform[2];
      const element = button.current;
      if (!element) return;
      const size = labelHitTargetSize({ width: labelWidth, height: labelHeight }, zoom);
      element.style.width = `${size.width}px`;
      element.style.height = `${size.height}px`;
      element.style.minWidth = `${size.width}px`;
      element.style.minHeight = `${size.height}px`;
    });
  }, [store, labelWidth, labelHeight]);

  return (
    <Button
      ref={button}
      appearance="ghost"
      size="compact"
      labelOverflow="visible"
      className={takesPointer ? `${className} is-interactive` : className}
      data-edge-label-id={id}
      aria-label={labelTitle}
      title={labelTitle}
      style={hitTargetStyle}
      onClick={(event) => {
        event.stopPropagation();
        onLabelClick(id);
      }}
    >
      {children}
    </Button>
  );
}

/**
 * Whether an edge draws the same. Where its label is placed, the edge draws the route of that
 * placement (`data.pathData`) and not the ends React Flow hands it. When cards change their size,
 * React Flow moves the ends first and the placement follows a commit later, so without this every
 * edge of the board was drawn twice, the first time as it already stood there (T-393).
 */
export function graphRelationshipEdgePropsEqual(
  previous: EdgeProps<GraphRelationshipFlowEdge>,
  next: EdgeProps<GraphRelationshipFlowEdge>,
): boolean {
  const drawsPlacedRoute = Boolean(next.data?.pathData && next.data.labelPlacement);
  return (
    previous.id === next.id &&
    previous.data === next.data &&
    previous.selected === next.selected &&
    previous.label === next.label &&
    previous.style === next.style &&
    previous.labelStyle === next.labelStyle &&
    previous.labelBgStyle === next.labelBgStyle &&
    previous.markerStart === next.markerStart &&
    previous.markerEnd === next.markerEnd &&
    previous.interactionWidth === next.interactionWidth &&
    (drawsPlacedRoute ||
      (previous.sourceX === next.sourceX &&
        previous.sourceY === next.sourceY &&
        previous.targetX === next.targetX &&
        previous.targetY === next.targetY &&
        previous.sourcePosition === next.sourcePosition &&
        previous.targetPosition === next.targetPosition))
  );
}

export const GraphRelationshipEdge = memo(function GraphRelationshipEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  markerStart,
  markerEnd,
  interactionWidth,
  style,
  label,
  labelBgStyle,
  labelStyle,
  data,
  selected,
}: EdgeProps<GraphRelationshipFlowEdge>) {
  const [fallbackPath, defaultLabelX, defaultLabelY] = getSmoothStepPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
  });
  const path = data?.pathData ?? fallbackPath;
  const text = visibleLabel(label);
  const badges = labelBadgesOf(data);
  const hasLabelCard = Boolean(text || badges.length);
  const labelSize =
    data?.labelSize ?? (hasLabelCard ? graphEdgeLabelSize(text ?? "", badges.length) : undefined);
  const labelX = data?.labelPlacement?.x ?? defaultLabelX;
  const labelY = data?.labelPlacement?.y ?? defaultLabelY;
  const labelPositionStyle = {
    "--graph-edge-rendered-label-bg": cssToken(labelBgStyle?.fill, "var(--graph-edge-label-bg)"),
    "--graph-edge-rendered-label-border": cssToken(
      labelBgStyle?.stroke,
      "var(--graph-edge-undirected-stroke)",
    ),
    "--graph-edge-rendered-label-text": cssToken(labelStyle?.fill, "var(--graph-edge-label-text)"),
    width: labelSize ? `${labelSize.width}px` : undefined,
    height: labelSize ? `${labelSize.height}px` : undefined,
    minWidth: labelSize ? `${labelSize.width}px` : undefined,
    minHeight: labelSize ? `${labelSize.height}px` : undefined,
    padding: 0,
    borderColor: "var(--transparent)",
    background: "var(--transparent)",
    color: "var(--graph-edge-rendered-label-text)",
    transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
  } as CSSProperties;
  const labelCardStyle = {
    width: labelSize ? `${labelSize.width}px` : undefined,
    height: labelSize ? `${labelSize.height}px` : undefined,
  } as CSSProperties;
  const labelClassName = `graph-edge-label nodrag nopan nowheel${selected ? " is-selected" : ""}${data?.labelCollisionFallback ? " has-collision-fallback" : ""}`;
  const labelTitle = data?.labelTitle ?? text ?? undefined;
  const labelContent = (
    <span className="graph-edge-label__card" style={labelCardStyle}>
      <span className="graph-edge-label__content">
        {badges.map((badge) => (
          <span className="graph-edge-label__badge" data-edge-label-badge={badge} key={badge}>
            {badge === "kinship" ? <GitFork /> : <Clock3 />}
          </span>
        ))}
        {text && <span className="graph-edge-label__text">{text}</span>}
      </span>
    </span>
  );

  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        markerStart={markerStart}
        markerEnd={markerEnd}
        interactionWidth={interactionWidth}
        style={style}
      />
      {hasLabelCard && (
        <EdgeLabelRenderer>
          {data?.onLabelClick ? (
            <InteractiveGraphEdgeLabel
              id={id}
              className={labelClassName}
              labelTitle={labelTitle}
              labelSize={labelSize}
              positionStyle={labelPositionStyle}
              onLabelClick={data.onLabelClick}
            >
              {labelContent}
            </InteractiveGraphEdgeLabel>
          ) : (
            <div
              className={labelClassName}
              data-edge-label-id={id}
              aria-hidden="true"
              title={labelTitle}
              style={labelPositionStyle}
            >
              {labelContent}
            </div>
          )}
        </EdgeLabelRenderer>
      )}
    </>
  );
}, graphRelationshipEdgePropsEqual);

export const graphRelationshipEdgeTypes = {
  [GRAPH_RELATIONSHIP_EDGE_TYPE]: GraphRelationshipEdge,
};
