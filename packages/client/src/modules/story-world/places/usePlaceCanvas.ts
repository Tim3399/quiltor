import {
  applyNodeChanges,
  type CoordinateExtent,
  type Edge,
  type FitViewOptions,
  getViewportForBounds,
  type NodeChange,
  type ReactFlowInstance,
  useUpdateNodeInternals,
  type Viewport,
} from "@xyflow/react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../../../i18n";
import { useLatest } from "../../../shared/hooks/useLatest";
import { uid } from "../../../shared/id";
import {
  keepMovedCards,
  type MeasuredSizes,
  NO_MEASURED_SIZES,
  rememberMeasured,
  settledPlaces,
  useArrowKeyMoves,
  useMinimapFitReserve,
  withMeasured,
} from "../../graph";
import { roundedBoardZoom } from "../boardZoom";
import { GRID_SIZE, type SemanticZoomTier, semanticZoomTier } from "../figures/relationships";
import type { FigureNode, FigureState, MapScale } from "../model";
import type { PlaceGroundNode } from "./PlaceGround";
import type { MapBox, PlaceMapFlowNode } from "./PlaceMapNode";
import { type PlaceFlowNode, placePosition } from "./PlaceNode";
import {
  atMapEdge,
  createGroundNode,
  createMeasurementPoints,
  createMeasurePointNodes,
  createPinNodes,
  createPlaceFlowNodes,
  createPlaceMapNodes,
  groundRect,
  isExpandedMap,
  isPlaceDisplayPin,
  type LivePositions,
  MEASURE_POINT_PREFIX,
} from "./placeCanvasModel";
import { type DragClientPoint, dragClientPoint, placeDropFrame } from "./placeDragModel";
import type { ImageCrop } from "./placeImageCrop";
import { type MeasureEndpoint, placementForDrop, scaleForPoints } from "./placeLevels";
import { mapDistance, type ResizeGesture } from "./placeMap";
import { createPlaceMeasurementEdges } from "./placeMeasurementGraph";

export type PlaceCanvasController = {
  nodes: (PlaceFlowNode | PlaceMapFlowNode | PlaceGroundNode)[];
  edges: Edge[];
  zoomTier: SemanticZoomTier;
  dragPreview: { id: string; name: string; clientX: number; clientY: number } | null;
  /**
   * Add a place, complete.
   *
   * `overrides` exists so a caller never has to create and then patch: the two
   * writes read different copies of the state, and the second lands on one that
   * does not know about the first -- which silently drops the place that was
   * just made.
   */
  addPlace: (overrides?: Partial<FigureNode>) => FigureNode;
  duplicatePlace: (place: FigureNode) => FigureNode;
  centerOnPlace: (place: FigureNode) => void;
  /** What the level should be framed on, which is never the paper itself. */
  fitViewOptions: FitViewOptions;
  onInit: (instance: ReactFlowInstance<PlaceFlowNode, Edge>) => void;
  onMove: (viewport: Viewport) => void;
  /** Whether the ruling is drawn, and whether things come to rest on it. */
  snapToGrid: boolean;
  setSnapToGrid: (snap: boolean) => void;
  /** Whether the map pictures are drawn, or only the ground they rule. */
  picturesVisible: boolean;
  setPicturesVisible: (visible: boolean) => void;
  /** Whether the view is held to the picture the open level stands on. */
  boundToGround: boolean;
  setBoundToGround: (bound: boolean) => void;
  /** Whether this level has a picture to be held to at all. */
  hasGround: boolean;
  /**
   * True while a zoom-out has just run into the map's edge. Short-lived: it
   * clears itself, and as soon as the view leaves the edge or is let go.
   */
  mapEdgeReached: boolean;
  /** How far the view may travel, when it is being held. */
  translateExtent: CoordinateExtent | undefined;
  /** How far out it may go: until the sheet fills the surface, never above life size. */
  minZoom: number | undefined;
  /** Told how large the surface is, since the floor is measured from it. */
  onSurfaceResize: (size: { width: number; height: number }) => void;
  onNodesChange: (changes: NodeChange<PlaceFlowNode>[]) => void;
  /** The picked stretch in flow units, when two ends are picked. */
  targetedLength: number | undefined;
  /** Where a point on screen lies on the surface, once the canvas is ready. */
  toFlowPosition: (client: { x: number; y: number }) => { x: number; y: number } | undefined;
  onNodeDragStart: (event: MouseEvent | TouchEvent, node: PlaceFlowNode) => void;
  onNodeDrag: (event: MouseEvent | TouchEvent, node: PlaceFlowNode) => void;
  onNodeDragStop: (
    event: MouseEvent | TouchEvent,
    node: PlaceFlowNode,
    dragged?: PlaceFlowNode[],
  ) => void;
};

/** How long the map-edge hint stays before it goes by itself. */
const MAP_EDGE_HINT_MS = 6000;

/** What React Flow adds to the `zIndex` of a selected node (`elevateNodesOnSelect`). */
const SELECTED_NODE_RAISE = 1000;

const NOTHING_DRAGGED: LivePositions = new Map();

export function usePlaceCanvas({
  state,
  places,
  levelId,
  measuring,
  measureSelection,
  measurePoints,
  measureMode = "distances",
  onOpenLevel,
  mapImageUrl,
  onExpandMap: expandMap,
  onPlaceDisplayChange,
  onResizeMap: resizeMap,
  onCropMap: cropMap,
  adjustingId,
  levelScale,
  expandRequest,
  onChange,
}: {
  state: FigureState;
  /** The places drawn on the open level, not every place in the world. */
  places: FigureNode[];
  /** Which level is open; a new place is created on it. */
  levelId: string | undefined;
  measuring: boolean;
  measureSelection: string[];
  /** Free points set while measuring; point n is the node `measure-point:n`. */
  measurePoints: readonly { x: number; y: number }[];
  /** Distances between places, or the one stretch a scale is measured from. */
  measureMode?: "distances" | "calibrate";
  onOpenLevel: (place: FigureNode) => void;
  /** Where a stored picture can be shown from. */
  mapImageUrl: (imageId: string) => string;
  onExpandMap: (place: FigureNode) => void;
  onPlaceDisplayChange: (place: FigureNode, display: "card" | "pin") => void;
  onResizeMap: (place: FigureNode, box: MapBox, gesture: ResizeGesture | null) => void;
  onCropMap: (place: FigureNode, crop: ImageCrop) => void;
  /** Which map's picture is being adjusted, if any. */
  adjustingId: string | undefined;
  /** What a distance on the open level means, for the map's width readout. */
  levelScale: MapScale | undefined;
  /** Only an explicit expand gesture requests camera motion. Persisted maps do not. */
  expandRequest?: { id: string; sequence: number };
  onChange: (state: FigureState) => void;
}): PlaceCanvasController {
  const { t, locale } = useI18n();
  const [zoomTier, setZoomTier] = useState<SemanticZoomTier>("detail");
  const [viewportZoom, setViewportZoom] = useState(1);
  // What a handle is being dragged to right now, so the map follows the
  // gesture instead of jumping to its new size when the handle is let go.
  const [liveSize, setLiveSize] = useState<({ id: string } & MapBox) | null>(null);
  // The crop being dragged, held here until the gesture ends so a run of tiny
  // movements is one edit rather than a hundred.
  const [cropDraft, setCropDraft] = useState<{ id: string; crop: ImageCrop } | null>(null);
  const [livePositions, setLivePositions] = useState(NOTHING_DRAGGED);
  const [dragPreview, setDragPreview] = useState<{
    id: string;
    name: string;
    clientX: number;
    clientY: number;
  } | null>(null);
  const dragSession = useRef<{ id: string; cancelled: boolean } | null>(null);
  // What the surface shows, as opposed to what it holds. Neither is written to
  // the world: how somebody is looking at a level is not part of the level.
  const [snapToGrid, setSnapToGrid] = useState(true);
  const [picturesVisible, setPicturesVisible] = useState(true);
  const [boundToGround, setBoundToGround] = useState(true);
  const flow = useRef<ReactFlowInstance<PlaceFlowNode, Edge> | null>(null);
  const updateNodeInternals = useUpdateNodeInternals();
  // Written by the drag commit, addPlace and duplicatePlace too: each moves it ahead to the
  // state it passes on.
  const latestStateRef = useLatest(state);

  const level = useMemo(
    () => (levelId ? state.nodes.find((node) => node.id === levelId) : undefined),
    [state.nodes, levelId],
  );
  const ground = useMemo(
    () =>
      createGroundNode({
        level,
        sourceUrl: mapImageUrl,
        gridSize: GRID_SIZE,
        gridVisible: snapToGrid,
        zoom: viewportZoom,
        picturesVisible,
      }),
    [level, mapImageUrl, snapToGrid, picturesVisible, viewportZoom],
  );
  const levelGround = useMemo(() => groundRect(level), [level]);
  /**
   * How far the view may travel while standing inside a map.
   *
   * A map is the ground of the level it opens onto, so the sheet is the world
   * down here and there is nothing beyond its edges to go and look at. The
   * extent is the sheet exactly -- no slack, because slack is somewhere past
   * the edge to end up, and not ending up there is the whole of what this is
   * for. Nothing needs reaching out there either: the ground is not something
   * that gets dragged or resized, it is what everything else stands on.
   *
   * Only where there is a picture. A level without one is the open grid it has
   * always been, and holding a view to nothing would just be a smaller canvas.
   */
  /**
   * The furthest out the view may go while it is held to the ground.
   *
   * The scale at which the sheet fills the surface it is drawn on, so zooming
   * out stops where the sheet stops -- but never above life size. A sheet smaller
   * than the surface opens at life size with a margin round it (D-782); a floor
   * above that would make the first zoom gesture jump, even one that zooms out.
   * Measured from the surface rather than assumed, and re-measured when it
   * changes size, because the answer is different on a phone and on a wide window.
   */
  const [surface, setSurface] = useState<{ width: number; height: number } | null>(null);
  const minZoom = useMemo(() => {
    if (!boundToGround || !levelGround || !surface) return undefined;
    if (!(levelGround.width > 0) || !(levelGround.height > 0)) return undefined;
    const fills = Math.max(surface.width / levelGround.width, surface.height / levelGround.height);
    return Number.isFinite(fills) && fills > 0 ? Math.min(fills, 1) : undefined;
  }, [boundToGround, levelGround, surface]);

  const translateExtent = useMemo<CoordinateExtent | undefined>(() => {
    if (!boundToGround || !levelGround) return undefined;
    return [
      [levelGround.x, levelGround.y],
      [levelGround.x + levelGround.width, levelGround.y + levelGround.height],
    ];
  }, [boundToGround, levelGround]);
  const latestGroundRef = useLatest(levelGround);

  // The hint belongs to the moment of arriving at the edge, not to the edge:
  // a view that opens on it, or rests there, has nothing new to say.
  const [edgeArrival, setMapEdgeReached] = useState(false);
  const wasAtMapEdge = useRef(false);
  // True while the fit that frames an entered level moves the view: landing on the edge that way
  // is where the view opens, not an arrival the user made (T-572).
  const fitting = useRef(false);
  // Without a bound there is no edge: the hint is derived away rather than reset
  // from an effect, and the arrival memory starts over.
  const edgeExists = boundToGround && minZoom !== undefined;
  const mapEdgeReached = edgeArrival && edgeExists;
  useEffect(() => {
    if (!edgeExists) wasAtMapEdge.current = false;
  }, [edgeExists]);
  useEffect(() => {
    if (!edgeArrival) return undefined;
    // An arrival outlives a lost bound only until the next tick, so rebinding
    // does not bring back a hint from before.
    const timer = window.setTimeout(
      () => setMapEdgeReached(false),
      edgeExists ? MAP_EDGE_HINT_MS : 0,
    );
    return () => window.clearTimeout(timer);
  }, [edgeArrival, edgeExists]);

  // Arriving on a level should show what is on it, at the size it deserves:
  // without this you land at whatever zoom the level above happened to be at,
  // and a map entered from a distant view opens as a postage stamp.
  //
  // Armed on the change and spent once the new level's nodes have actually been
  // handed to the flow -- fitting before that would frame the level you just
  // left, which is what a plain timeout ends up doing.
  //
  // A drag on the level just left ends with it, in the same render.
  const [fitLevel, setFitLevel] = useState(levelId);
  const [pendingFit, setPendingFit] = useState(false);
  if (fitLevel !== levelId) {
    setFitLevel(levelId);
    setPendingFit(true);
    setDragPreview(null);
    setLivePositions(NOTHING_DRAGGED);
  }

  const derivedNodes = useMemo(
    () =>
      createPlaceFlowNodes({
        nodes: state.nodes,
        places,
        measuring,
        measureSelection,
        onOpenLevel,
        onExpandMap: expandMap,
        onPlaceDisplayChange,
        sourceUrl: mapImageUrl,
        host: levelGround,
        zoomTier,
        viewportZoom,
        t,
      }),
    [
      state.nodes,
      places,
      levelGround,
      measuring,
      measureSelection,
      onOpenLevel,
      expandMap,
      onPlaceDisplayChange,
      mapImageUrl,
      zoomTier,
      viewportZoom,
      t,
    ],
  );
  const [nodes, setFlowNodes] = useState<PlaceFlowNode[]>(derivedNodes);
  const latestDerivedNodesRef = useLatest(derivedNodes);
  // Read inside a change handler, where the render's own `nodes` would be the
  // list from before the gesture started.
  const latestFlowNodesRef = useLatest(nodes);
  // The cards last moved with the keys (keepMovedCards).
  const movedByKeys = useRef<ReadonlySet<string>>(new Set());
  // React Flow owns this list during a gesture (onNodesChange applies drags to it); it is replaced
  // from derivedNodes only when those change, after the commit, so a render cannot overwrite a drag
  // in progress.
  useEffect(
    () => setFlowNodes((shown) => keepMovedCards(derivedNodes, shown, movedByKeys.current)),
    [derivedNodes],
  );
  // The drag session is a ref, so it is ended after the commit; the preview already went in render.
  useEffect(() => {
    void levelId;
    if (dragSession.current) dragSession.current.cancelled = true;
  }, [levelId]);
  // A place that vanishes while it is dragged (undo, deletion elsewhere) ends the drag.
  const dragPreviewId = dragPreview?.id;
  if (dragPreviewId && !state.nodes.some((node) => node.id === dragPreviewId)) {
    setDragPreview(null);
    setLivePositions(NOTHING_DRAGGED);
    setFlowNodes(derivedNodes);
  }
  useEffect(() => {
    const session = dragSession.current;
    if (session && !state.nodes.some((node) => node.id === session.id)) session.cancelled = true;
  }, [state.nodes]);
  useEffect(() => {
    if (!dragPreviewId) return;
    const cancel = () => {
      if (dragSession.current) dragSession.current.cancelled = true;
      setDragPreview(null);
      setLivePositions(NOTHING_DRAGGED);
      setFlowNodes(latestDerivedNodesRef.current);
    };
    window.addEventListener("blur", cancel);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("touchcancel", cancel);
    return () => {
      window.removeEventListener("blur", cancel);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("touchcancel", cancel);
    };
  }, [dragPreviewId]);
  // Maps and the places on them are derived from the level and are not in this list.
  // Their measurement would otherwise have nowhere to go.
  const [measured, setMeasured] = useState<MeasuredSizes>(NO_MEASURED_SIZES);
  const displayModes = useRef(
    new Map(state.nodes.map((place) => [place.id, isPlaceDisplayPin(place)])),
  );
  useLayoutEffect(() => {
    const next = new Map(state.nodes.map((place) => [place.id, isPlaceDisplayPin(place)]));
    const changed = new Set<string>();
    for (const [id, pin] of next) {
      if (displayModes.current.has(id) && displayModes.current.get(id) !== pin) changed.add(id);
    }
    displayModes.current = next;
    if (changed.size === 0) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a place switched between card and pin: its old measured size must go before paint, together with the re-measure scheduled below, and the switch is only known by comparing with the modes of the previous commit
    setMeasured((known) => {
      const clean = new Map(known);
      for (const id of changed) clean.delete(id);
      return clean;
    });
    setFlowNodes(
      derivedNodes.map((node) => (changed.has(node.id) ? { ...node, measured: undefined } : node)),
    );
    const frame = window.requestAnimationFrame(() => updateNodeInternals([...changed]));
    return () => window.cancelAnimationFrame(frame);
  }, [derivedNodes, state.nodes, updateNodeInternals]);

  // Maps are derived rather than kept in the dragging state: rebuilding them
  // from the level makes a freshly created map appear at once instead of waiting
  // for the next node change.
  const laidOutMaps = useMemo(() => places.filter(isExpandedMap), [places]);
  const latestMapsRef = useLatest(laidOutMaps);
  const pins = useMemo(
    () =>
      createPinNodes({
        nodes: state.nodes,
        maps: laidOutMaps,
        measuring,
        measureSelection,
        onOpenLevel,
        onExpandMap: expandMap,
        onPlaceDisplayChange,
        sourceUrl: mapImageUrl,
        livePositions,
        zoomTier,
        viewportZoom,
        t,
      }),
    [
      state.nodes,
      laidOutMaps,
      measuring,
      measureSelection,
      onOpenLevel,
      expandMap,
      onPlaceDisplayChange,
      mapImageUrl,
      livePositions,
      zoomTier,
      viewportZoom,
      t,
    ],
  );

  // A map folded back into its card takes the sheet the view was framed on with it, and
  // leaves the card where the sheet's corner was -- often outside the view, so the author
  // watches the map vanish and nothing take its place. The level is framed again, as on
  // arrival. Before T-79 this happened only by accident: the arrival fit on a level that held
  // nothing but the map never ran, stayed armed, and fired at the collapse.
  const openMapIds = laidOutMaps.map((place) => place.id).join("\n");
  const [framedMapIds, setFramedMapIds] = useState(openMapIds);
  if (framedMapIds !== openMapIds) {
    const open = new Set(openMapIds.split("\n"));
    const folded = framedMapIds
      .split("\n")
      .some((id) => id && !open.has(id) && places.some((place) => place.id === id));
    setFramedMapIds(openMapIds);
    if (folded) setPendingFit(true);
  }

  const maps = useMemo(
    () =>
      createPlaceMapNodes({
        places,
        picturesVisible,
        sourceUrl: mapImageUrl,
        onResize: (place, box, gesture) => {
          setLiveSize(null);
          resizeMap(place, box, gesture);
        },
        onResizeLive: (place, box) => setLiveSize({ id: place.id, ...box }),
        onCropDraft: (place, crop) => setCropDraft({ id: place.id, crop }),
        onCropCommit: (place, crop) => {
          // The draft goes as the write lands, in the same batch, or the buttons
          // beside the canvas would be arguing with a draft nobody is dragging.
          setCropDraft(null);
          cropMap(place, crop);
        },
        cropOverride: cropDraft,
        adjustingId,
        liveSize,
        livePositions,
        gridSize: GRID_SIZE,
        gridVisible: snapToGrid,
        zoom: viewportZoom,
      }),
    [
      places,
      mapImageUrl,
      resizeMap,
      cropMap,
      cropDraft,
      adjustingId,
      picturesVisible,
      snapToGrid,
      liveSize,
      livePositions,
      viewportZoom,
    ],
  );

  // Opened-out maps and the places on them do not move with the arrow keys (T-698): a key's step is
  // finer than the ruling a map is held to. React Flow has moved its own copy of them by the time
  // it reports the step, so it gets new ones, which stand where the places are stored. A new copy
  // forgets the selection, which is why that is kept here.
  const [heldPlaces, setHeldPlaces] = useState<{ selected: ReadonlySet<string> }>({
    selected: new Set(),
  });
  // One that is no longer drawn here is no longer selected either: the level has changed, the map is
  // folded, the place has left it. React Flow reports nothing for a node that disappears.
  const heldIds = new Set([...maps, ...pins].map((node) => node.id));
  if ([...heldPlaces.selected].some((id) => !heldIds.has(id)))
    setHeldPlaces({ selected: new Set([...heldPlaces.selected].filter((id) => heldIds.has(id))) });
  const heldNodes = useMemo(
    () =>
      [...maps, ...pins].map((node) => {
        const selected = heldPlaces.selected.has(node.id);
        // A selected card comes to the front. A map stays the ground its places stand on: raised
        // with them, it would cover them and take their clicks.
        const zIndex =
          selected && node.type === "placeMap"
            ? (node.zIndex ?? 0) - SELECTED_NODE_RAISE
            : node.zIndex;
        return { ...node, selected, zIndex } as PlaceFlowNode;
      }),
    [maps, pins, heldPlaces],
  );

  const framedExpansion = useRef<typeof expandRequest>(undefined);
  useEffect(() => {
    if (!expandRequest || framedExpansion.current === expandRequest || !surface) return;
    const map = maps.find((node) => node.id === expandRequest.id);
    if (!map?.width || !map.height || !flow.current) return;
    const width = map.width;
    const height = map.height;
    // Wait until the map and the inspector's new canvas width have landed. The
    // map already has its real size; only the camera travels to reveal it.
    const settle = window.setTimeout(() => {
      framedExpansion.current = expandRequest;
      const reduced =
        typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
      const token = getComputedStyle(document.documentElement)
        .getPropertyValue("--motion-medium")
        .trim();
      const milliseconds = Number.parseFloat(token) * (token.endsWith("ms") ? 1 : 1000);
      const duration = reduced ? 0 : Number.isFinite(milliseconds) ? milliseconds : 300;
      // fitBounds uses the canvas-wide maxZoom and has no per-call cap. The
      // public projection helper lets this one reveal stop at natural size.
      const viewport = getViewportForBounds(
        { ...map.position, width, height },
        surface.width,
        surface.height,
        minZoom ?? 0.08,
        1,
        0.18,
      );
      void flow.current?.setViewport(viewport, { duration });
    }, 60);
    return () => window.clearTimeout(settle);
  }, [expandRequest, maps, minZoom, surface]);

  const measurePointNodes = useMemo(
    () => (measuring ? (createMeasurePointNodes(measurePoints) as PlaceFlowNode[]) : []),
    [measuring, measurePoints],
  );
  const measurablePoints = useMemo(
    () => [
      ...createMeasurementPoints([...nodes, ...pins], laidOutMaps),
      ...measurePoints.map((point, index) => ({
        id: `${MEASURE_POINT_PREFIX}${index}`,
        name: t("measurePointName"),
        mapX: point.x,
        mapY: point.y,
        free: true,
      })),
    ],
    [nodes, pins, laidOutMaps, measurePoints, t],
  );

  const edges = useMemo(
    () =>
      measuring
        ? createPlaceMeasurementEdges({
            points: measurablePoints,
            selection: measureSelection,
            nearest: measureMode === "distances",
            // Called while the edges are built, so it reads the nodes of this render.
            scaleFor: (from, to) => {
              const nodes = state.nodes;
              const endpoint = (id: string): MeasureEndpoint | undefined => {
                if (id.startsWith(MEASURE_POINT_PREFIX)) {
                  const point = measurePoints[Number(id.slice(MEASURE_POINT_PREFIX.length))];
                  return point ? { point } : undefined;
                }
                const place = nodes.find((node) => node.id === id);
                return place ? { place } : undefined;
              };
              const first = endpoint(from);
              const second = endpoint(to);
              // Two ends on the same laid-out map are read in that map's own
              // units; anything else in the units of the level they are on.
              return first && second
                ? scaleForPoints(nodes, laidOutMaps, first, second, levelScale)
                : levelScale;
            },
            t,
            locale,
          })
        : [],
    [
      measuring,
      measureSelection,
      measurablePoints,
      measurePoints,
      measureMode,
      laidOutMaps,
      state.nodes,
      levelScale,
      t,
      locale,
    ],
  );

  // The stretch between the two picked ends, in flow units, for a scale taken from it.
  const targetedLength = useMemo(() => {
    if (measureSelection.length !== 2) return undefined;
    const [from, to] = measureSelection.map((id) =>
      measurablePoints.find((point) => point.id === id),
    );
    return from && to ? mapDistance(from, to) : undefined;
  }, [measureSelection, measurablePoints]);

  /**
   * What framing the level is supposed to show.
   *
   * A laid-out map is the ground, drawn at the size of the country it stands
   * for. Fitting to it frames a sheet of paper and pushes everything an author
   * put on it down to specks -- so the fit targets the places and the collapsed
   * maps, and lets the paper fall where it may. With nothing standing on the
   * level yet there is nothing to aim at, and framing everything is right again.
   */
  const fitTargets = useMemo(() => {
    // Held to the ground, the sheet is the world and framing it is framing
    // everything -- which is also what puts it in the middle of the view, with
    // whatever surround is left evenly round it, so that it reads as the whole of
    // the place rather than as one more thing lying on a surface that carries on.
    if (ground && boundToGround) return [{ id: ground.id }];
    return [...nodes, ...pins].map((node) => ({ id: node.id }));
  }, [ground, boundToGround, nodes, pins]);
  const minimapReserve = useMinimapFitReserve();
  const fitViewOptions = useMemo(
    // Capped at life size: fitting to a single card would otherwise magnify it
    // until the level around it is gone, which is the opposite of framing.
    // The lower edge keeps clear of the minimap: a fit that framed the far corner of a level
    // put a whole opened-out map under it (T-379). Held to the ground the sheet is all there is
    // to frame, centred and at most at life size, so there is no corner to keep clear: reserving
    // the strip there only slid the sheet up and showed its lower edge (T-572).
    () => {
      const reserve = ground && boundToGround ? 0 : minimapReserve;
      // On a phone the dock stands as a tower at the left edge; the places keep clear of it (T-373).
      const phone = typeof matchMedia === "function" && matchMedia("(max-width: 719px)").matches;
      const around = phone ? ({ x: 0.12, y: 0.12, left: "72px" } as const) : 0.12;
      return {
        padding: reserve ? { x: 0.12, top: 0.12, bottom: `${reserve}px` as const } : around,
        maxZoom: 1,
        ...(fitTargets.length ? { nodes: fitTargets } : {}),
      };
    },
    [fitTargets, ground, boundToGround, minimapReserve],
  );
  const latestFitOptionsRef = useLatest(fitViewOptions);

  // Keyed on what the flow actually renders rather than on what was derived for
  // it: the derived list changes a commit earlier, and fitting then would frame
  // the level just left. The short wait on top gives React Flow time to measure
  // the new nodes, without which the fit has nothing to fit to.
  //
  // A timer rather than an animation frame, and no animation on the fit itself:
  // both hang on frames a backgrounded tab never runs, and arriving somewhere
  // should have framed it by the time it is looked at rather than travelling
  // there once it is.
  //
  // The flag is spent when the fit runs, not when it is scheduled: strict mode
  // runs an effect, cleans it up and runs it again, and spending it up front
  // left the first attempt cancelled and the second with nothing to do.
  //
  // An opened-out map counts as something to frame: a level can hold nothing else, and
  // waiting for cards there left the fit to a race between its timer and the emptying of the
  // level just left -- one it lost under load, leaving the map unframed (T-79).
  // biome-ignore lint/correctness/useExhaustiveDependencies: `pendingFit` is read, not a trigger: arming it must not fit before the new level's nodes are in the flow
  useEffect(() => {
    if (!pendingFit || (nodes.length === 0 && maps.length === 0)) return;
    const settle = window.setTimeout(() => {
      setPendingFit(false);
      fitting.current = true;
      Promise.resolve(flow.current?.fitView(latestFitOptionsRef.current)).finally(() => {
        fitting.current = false;
      });
    }, 60);
    return () => window.clearTimeout(settle);
  }, [nodes, maps.length]);

  /**
   * Where a drag came to rest decides what the place now belongs to.
   *
   * Dropped on a laid-out map, it becomes something standing on that map and is
   * remembered as a fraction of it -- which is what carries it along when the
   * map is later moved or resized. Dropped anywhere else, it goes back to being
   * a place on the level itself, positioned outright.
   */
  const placeDropped = useCallback(
    (
      current: FigureState,
      node: {
        id: string;
        position: { x: number; y: number };
        measured?: { width?: number; height?: number };
      },
      pointer?: DragClientPoint,
    ): FigureState => {
      const { x, y } = node.position;
      if (!Number.isFinite(x) || !Number.isFinite(y)) return current;
      const dragged = current.nodes.find((item) => item.id === node.id);
      if (!dragged) return current;
      const pin = isPlaceDisplayPin(dragged);
      // As they stand in `current`: a map dragged along is already in its new place.
      const openMaps = current.nodes.filter((item) =>
        latestMapsRef.current.some((map) => map.id === item.id),
      );

      // An anchored place is drawn around its centre, so React Flow reports the centre too.
      // Everything else here works from the top-left corner -- a place only now being
      // dragged onto a map still comes from the level and reports the corner, and an opened-out
      // map is drawn from its corner wherever it lies.
      const anchored =
        !isExpandedMap(dragged) &&
        (Boolean(latestGroundRef.current) ||
          openMaps.some((map) => map.id === dragged.parentPlaceId));
      const drop = placeDropFrame({
        pointer: isExpandedMap(dragged) ? undefined : pointer,
        position: { x, y },
        size: node.measured,
        anchored,
        pin,
      });

      const patch = placementForDrop({
        dragged,
        nodes: current.nodes,
        maps: openMaps,
        levelId,
        levelGround: latestGroundRef.current,
        position: drop.position,
        size: drop.size,
        // Only a map is held to the ruling, and only while the ruling is drawn.
        // A place is anchored as a fraction of whatever it stands on, so
        // rounding it would fight the thing that keeps it in place -- and
        // snapping to a grid nobody can see moves an author's work without
        // telling them.
        grid: snapToGrid ? GRID_SIZE : 0,
      });

      const next = { ...dragged, ...patch };
      const keys = Object.keys(patch) as (keyof typeof patch)[];
      if (keys.every((key) => next[key] === dragged[key])) return current;
      return {
        ...current,
        nodes: current.nodes.map((item) => (item.id === node.id ? next : item)),
      };
    },
    [levelId, snapToGrid],
  );
  const commitPlaces = useCallback(
    (next: FigureState, ids: string[]) => {
      if (next === latestStateRef.current) {
        // Back where it was: no change to save or to undo, but it may be drawn beside its place.
        setFlowNodes((shown) => keepMovedCards(latestDerivedNodesRef.current, shown, new Set(ids)));
        return;
      }
      latestStateRef.current = next;
      onChange(next);
      window.requestAnimationFrame(() => updateNodeInternals(ids));
    },
    [onChange, updateNodeInternals],
  );
  // A place moved with the arrow keys has come to rest like a dropped one, only without a pointer.
  // A map and a place on one stay: the flow does not hold them in its own list.
  const trackArrowKeys = useArrowKeyMoves((places) => {
    const moved = [...places].filter(([id]) =>
      latestFlowNodesRef.current.some((node) => node.id === id),
    );
    if (moved.length === 0) return;
    const ids = moved.map(([id]) => id);
    movedByKeys.current = new Set(ids);
    let next = latestStateRef.current;
    for (const [id, position] of moved)
      next = placeDropped(next, { id, position, measured: measured.get(id) });
    commitPlaces(next, ids);
  });
  // A second finger ends a drag without onNodeDragStop, which stores it: the places go back to
  // where they are stored. A drag that was let go reports both, one right after the other.
  const dragStopAwaited = useRef(false);
  const awaitDragStop = () => {
    dragStopAwaited.current = true;
    queueMicrotask(() => {
      if (!dragStopAwaited.current) return;
      dragStopAwaited.current = false;
      dragSession.current = null;
      setDragPreview(null);
      setLivePositions(NOTHING_DRAGGED);
      setFlowNodes((shown) =>
        keepMovedCards(latestDerivedNodesRef.current, shown, new Set(shown.map((node) => node.id))),
      );
    });
  };

  const previewForDrag = useCallback((event: MouseEvent | TouchEvent, node: PlaceFlowNode) => {
    const item = latestStateRef.current.nodes.find((place) => place.id === node.id);
    const point = dragClientPoint(event);
    if (node.type !== "place" || !item || item.pinned || isExpandedMap(item) || !point) return;
    setDragPreview({ id: item.id, name: item.name, clientX: point.x, clientY: point.y });
  }, []);
  const startPlaceDrag = useCallback(
    (event: MouseEvent | TouchEvent, node: PlaceFlowNode) => {
      dragSession.current = null;
      setDragPreview(null);
      setLivePositions(NOTHING_DRAGGED);
      setFlowNodes(latestDerivedNodesRef.current);
      const item = latestStateRef.current.nodes.find((place) => place.id === node.id);
      if (node.type !== "place" || !item || item.pinned || isExpandedMap(item)) return;
      dragSession.current = { id: node.id, cancelled: false };
      previewForDrag(event, node);
    },
    [previewForDrag],
  );
  const movePlaceDrag = useCallback(
    (event: MouseEvent | TouchEvent, node: PlaceFlowNode) => {
      const session = dragSession.current;
      if (!session || session.cancelled || session.id !== node.id) return;
      previewForDrag(event, node);
    },
    [previewForDrag],
  );

  return {
    nodes: withMeasured(
      [
        ...(ground ? [ground] : []),
        ...heldNodes.slice(0, maps.length),
        ...nodes,
        ...heldNodes.slice(maps.length),
        ...measurePointNodes,
      ],
      measured,
    ).map((node) =>
      node.id === dragPreview?.id && "measuring" in node.data
        ? ({ ...node, data: { ...node.data, dragPreview: true } } as PlaceFlowNode)
        : node,
    ),
    edges,
    targetedLength,
    fitViewOptions,
    zoomTier,
    dragPreview,
    addPlace: (overrides) => {
      const current = latestStateRef.current;
      const center = flow.current?.screenToFlowPosition({
        x: window.innerWidth / 2,
        y: window.innerHeight / 2,
      }) ?? { x: 240, y: 180 };
      const place: FigureNode = {
        id: uid("n"),
        type: "ort",
        name: t("newPlace"),
        label: t("place"),
        sub: "",
        x: center.x,
        y: center.y,
        mapX: center.x,
        mapY: center.y,
        // A new place belongs to the level it was created on, not to the world.
        ...(levelId ? { parentPlaceId: levelId } : {}),
        profile: { fields: [] },
        ...overrides,
      };
      const next = { ...current, nodes: [...current.nodes, place] };
      latestStateRef.current = next;
      onChange(next);
      return place;
    },
    duplicatePlace: (place) => {
      const current = latestStateRef.current;
      const copy: FigureNode = {
        ...place,
        id: uid("n"),
        name: t("copyName", { name: place.name }),
        x: place.x + GRID_SIZE,
        y: place.y + GRID_SIZE,
        mapX: placePosition(place).x + GRID_SIZE,
        mapY: placePosition(place).y + GRID_SIZE,
        // A copy is a sibling, and it does not inherit what the original holds.
        ...(levelId ? { parentPlaceId: levelId } : { parentPlaceId: undefined }),
      };
      const next = { ...current, nodes: [...current.nodes, copy] };
      latestStateRef.current = next;
      onChange(next);
      return copy;
    },
    centerOnPlace: (place) => {
      const position = placePosition(place);
      window.setTimeout(
        () => flow.current?.setCenter(position.x, position.y, { zoom: 1, duration: 350 }),
        0,
      );
    },
    onInit: (instance) => {
      flow.current = instance;
      const zoom = instance.getZoom();
      setViewportZoom(zoom);
      setZoomTier(semanticZoomTier(zoom));
      wasAtMapEdge.current = atMapEdge(zoom, minZoom);
    },
    onMove: (viewport) => {
      const zoom = roundedBoardZoom(viewport.zoom, 10_000);
      const atEdge = atMapEdge(zoom, minZoom);
      if (atEdge && !wasAtMapEdge.current && !fitting.current) setMapEdgeReached(true);
      if (!atEdge) setMapEdgeReached(false);
      wasAtMapEdge.current = atEdge;
      setViewportZoom((current) => (current === zoom ? current : zoom));
      setZoomTier((current) => {
        const next = semanticZoomTier(zoom);
        return current === next ? current : next;
      });
    },
    snapToGrid,
    setSnapToGrid,
    picturesVisible,
    setPicturesVisible,
    boundToGround,
    setBoundToGround,
    hasGround: Boolean(levelGround),
    mapEdgeReached,
    translateExtent,
    minZoom,
    onSurfaceResize: setSurface,
    toFlowPosition: (client) => flow.current?.screenToFlowPosition(client),
    onNodesChange: (reported) => {
      const { changes, byKeys } = trackArrowKeys(reported);
      if (!byKeys && settledPlaces(reported).size > 0) awaitDragStop();
      const current = latestFlowNodesRef.current;
      const session = dragSession.current;
      const acceptedChanges = changes.filter(
        (change) => !(session?.cancelled && change.type === "position" && change.id === session.id),
      );
      // A map is derived from the level rather than held in the flow's own list,
      // so applyNodeChanges has nothing to apply its movement to. Catching the
      // position here is what lets a map follow the pointer instead of standing
      // still and reappearing somewhere else when the pointer is let go.
      for (const change of acceptedChanges) {
        if (change.type !== "position" || !change.position) continue;
        // Anything the flow does not hold in its own list: a laid-out map, and a
        // card standing on one. Both are derived from the level, so this is the
        // only place their movement can be kept while the pointer is down.
        if (current.some((node) => node.id === change.id)) continue;
        const { x, y } = change.position;
        // By id: a map and a place on it dragged together are reported one after the other.
        setLivePositions((shown) => {
          if (!change.dragging && !shown.has(change.id)) return shown;
          const next = new Map(shown);
          if (change.dragging) next.set(change.id, { x, y });
          else next.delete(change.id);
          return next;
        });
      }
      const isHeld = (id: string) => !current.some((node) => node.id === id);
      if (
        acceptedChanges.some(
          (change) =>
            (change.type === "select" ||
              (change.type === "position" && change.dragging === false)) &&
            isHeld(change.id),
        )
      )
        setHeldPlaces(({ selected }) => {
          const next = new Set(selected);
          for (const change of acceptedChanges) {
            if (change.type !== "select") continue;
            if (change.selected && isHeld(change.id)) next.add(change.id);
            else next.delete(change.id);
          }
          return { selected: next };
        });
      setMeasured((known) => rememberMeasured(known, acceptedChanges));
      setFlowNodes((current) => applyNodeChanges(acceptedChanges, current));
    },
    onNodeDragStart: startPlaceDrag,
    onNodeDrag: movePlaceDrag,
    onNodeDragStop: (event, node, dragged = []) => {
      dragStopAwaited.current = false;
      const session = dragSession.current;
      const cancelledEvent = event.type === "touchcancel" || event.type === "pointercancel";
      if (cancelledEvent && session) session.cancelled = true;
      dragSession.current = null;
      const client = dragClientPoint(event);
      const pointer = client ? flow.current?.screenToFlowPosition(client) : undefined;
      setDragPreview(null);
      setLivePositions(NOTHING_DRAGGED);
      if (cancelledEvent || session?.cancelled || (session && session.id !== node.id)) {
        setFlowNodes(derivedNodes);
        return;
      }
      // One place alone is put under the pointer. Several keep their arrangement: they stay where
      // they are drawn, whichever of them, or their common frame, the pointer holds. The maps come
      // first, and a place on one of them goes along by itself.
      const together = dragged.length > 1 ? dragged : [node];
      const stored = new Map(latestStateRef.current.nodes.map((item) => [item.id, item]));
      const isOpenMap = (id: string) => {
        const item = stored.get(id);
        return item !== undefined && isExpandedMap(item);
      };
      const draggedMaps = together.filter(({ id }) => isOpenMap(id));
      const draggedMapIds = new Set(draggedMaps.map(({ id }) => id));
      const cards = together.filter(
        ({ id }) => !isOpenMap(id) && !draggedMapIds.has(stored.get(id)?.parentPlaceId ?? ""),
      );
      let next = latestStateRef.current;
      for (const moved of [...draggedMaps, ...cards])
        next = placeDropped(next, moved, together.length > 1 ? undefined : pointer);
      commitPlaces(
        next,
        together.map(({ id }) => id),
      );
    },
  };
}
