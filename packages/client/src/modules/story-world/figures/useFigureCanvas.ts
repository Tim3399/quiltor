import {
  applyNodeChanges,
  type Connection,
  type Edge,
  type FitViewOptions,
  type NodeChange,
  type ReactFlowInstance,
  useStoreApi,
  useUpdateNodeInternals,
  type Viewport,
} from "@xyflow/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../../../i18n";
import { useLatest } from "../../../shared/hooks/useLatest";
import { uid } from "../../../shared/id";
import { useCornerFitOptions } from "../../graph";
import { type BoardZoom, createBoardZoom, roundedBoardZoom } from "../boardZoom";
import type { FigureKind, FigureNode, FigureState, PresenceEntry, TimelineMoment } from "../model";
import type { FigureFlowNode } from "./FigureNode";
import {
  applyFigureNodeContext,
  belongsOnFigureBoard,
  combineFigureFlowEdges,
  createFigureFlowNodes,
  createJourneyFlowEdges,
  createRelationshipFlowEdges,
} from "./figureCanvasModel";
import { figureCardsAtZoom } from "./figureCardsAtZoom";
import { FIGURE_ELEMENT_TYPES } from "./figureTypes";
import { presenceByPlace } from "./presence";
import {
  alignNodesToGrid,
  connectionKind,
  GRID_SIZE,
  relationshipKey,
  resolveRelationship,
  type SemanticZoomTier,
  semanticZoomTier,
} from "./relationships";

type Position = { x: number; y: number };

/** The nodes with `id` alone selected; the same nodes where it is selected already. */
function selectOnly(nodes: FigureFlowNode[], id: string | null): FigureFlowNode[] {
  const settled = id
    ? nodes.some((node) => node.id === id && node.selected)
    : !nodes.some((node) => node.selected);
  if (settled) return nodes;
  return nodes.map((node) =>
    !!node.selected === (node.id === id) ? node : { ...node, selected: node.id === id },
  );
}

/** The room round the first view: React Flow's own. Round a tidied-up board it is larger. */
const FIT_PADDING = 0.1;
const ALIGNED_PADDING = 0.2;

export type UseFigureCanvasOptions = {
  state: FigureState;
  onChange: (state: FigureState) => void;
  selected: FigureNode | null;
  timeline: TimelineMoment[];
  presence: PresenceEntry[];
  activeMomentId: string | null;
  journeyOverlayOpen: boolean;
  relationshipsVisible: boolean;
  selectedEdgeId: string | null;
  onSelectNode: (id: string) => void;
  onDeselectNode: () => void;
  onSelectEdge: (id: string) => void;
  onStopConnecting: () => void;
  onEnsureRelationshipsVisible: () => void;
  onConnectionError: (message: string) => void;
};

export type FigureCanvasController = {
  nodes: FigureFlowNode[];
  /** None of them is marked as selected: that is `selectedEdgeId`. */
  edges: Edge[];
  selectedEdgeId: string | null;
  zoomTier: SemanticZoomTier;
  /** The zoom the cards are sized for; the tier above is read from it (T-372). */
  nodeZoom: BoardZoom;
  /** The first view and the dock's fit button: no card lies under the minimap (T-684). */
  fitViewOptions: FitViewOptions;
  snapToGrid: boolean;
  gridOverride: boolean;
  setSnapToGrid: (value: boolean | ((current: boolean) => boolean)) => void;
  addNode: (kind: FigureKind) => void;
  alignAllNodes: () => void;
  centerOnNode: (node: FigureNode) => void;
  /** Moves the viewport up by `dy` screen pixels without zooming. A docked strip above the
   *  canvas that grows by `dy` would otherwise push every node down by as much. */
  shiftViewport: (dy: number) => void;
  onConnect: (connection: Connection) => void;
  onInit: (instance: ReactFlowInstance<FigureFlowNode, Edge>) => void;
  onMove: (viewport: Viewport) => void;
  onNodesChange: (changes: NodeChange<FigureFlowNode>[]) => void;
  onNodeClick: (node: FigureFlowNode) => void;
  /** Enter, Space or Escape on the focused card, once React Flow has changed the selection. */
  onNodeKey: (id: string, key: "Enter" | " " | "Escape") => void;
  /** The end of a rectangle drawn with Shift: it may have left the inspector's figure out. */
  onSelectionEnd: () => void;
  /** `dragged` are all cards the drag moved, the one under the pointer among them. */
  onNodeDragStop: (node: FigureFlowNode, dragged?: readonly FigureFlowNode[]) => void;
};

export function useFigureCanvas({
  state,
  onChange,
  selected,
  timeline,
  presence,
  activeMomentId,
  journeyOverlayOpen,
  relationshipsVisible,
  selectedEdgeId,
  onSelectNode,
  onDeselectNode,
  onSelectEdge,
  onStopConnecting,
  onEnsureRelationshipsVisible,
  onConnectionError,
}: UseFigureCanvasOptions): FigureCanvasController {
  const { t } = useI18n();
  const [snapToGrid, setSnapToGrid] = useState(true);
  const [gridOverride, setGridOverride] = useState(false);
  const [zoomTier, setZoomTier] = useState<SemanticZoomTier>("detail");
  const [nodeZoom] = useState(createBoardZoom);
  const flow = useRef<ReactFlowInstance<FigureFlowNode, Edge> | null>(null);
  const updateNodeInternals = useUpdateNodeInternals();
  const store = useStoreApi();
  const cornerFitOptions = useCornerFitOptions(figureCardsAtZoom);
  const fitViewOptions = useMemo(() => cornerFitOptions(FIT_PADDING), [cornerFitOptions]);
  // Writable: commitNodePositions and alignAllNodes move it ahead to the value they hand to
  // onChange, so a second change before the next commit builds on the first.
  const latestStateRef = useLatest(state);

  useEffect(() => {
    const setOverride = (event: KeyboardEvent) => {
      if (event.key === "Alt") setGridOverride(event.type === "keydown");
    };
    const clearOverride = () => setGridOverride(false);
    window.addEventListener("keydown", setOverride);
    window.addEventListener("keyup", setOverride);
    window.addEventListener("blur", clearOverride);
    return () => {
      window.removeEventListener("keydown", setOverride);
      window.removeEventListener("keyup", setOverride);
      window.removeEventListener("blur", clearOverride);
    };
  }, []);

  const guestsByPlace = useMemo(
    () => presenceByPlace(state.nodes, presence, timeline, activeMomentId),
    [state.nodes, presence, timeline, activeMomentId],
  );
  // The nodes know neither the zoom nor its tier. The surface carries the zoom as CSS variables,
  // written from the board's own zoom (nodeZoom), so a step of the wheel inside a tier renders
  // neither a card nor the board (T-372). The tier reaches the cards through the canvas: a new
  // tier keeps these nodes, their measured sizes and the edges between them (T-393).
  const derivedNodes = useMemo(() => createFigureFlowNodes(state.nodes, t), [state.nodes, t]);
  // Read only, by the derivedNodes effect below.
  const nodeContextRef = useLatest({ timeline, activeMomentId, guestsByPlace });
  const [nodes, setFlowNodes] = useState<FigureFlowNode[]>(() =>
    applyFigureNodeContext(derivedNodes, timeline, activeMomentId, guestsByPlace),
  );
  useEffect(() => {
    const current = nodeContextRef.current;
    // Selection and measured size belong to the board, not to the document: a change of the
    // document keeps both. Without the size React Flow hides a card until it has measured it
    // again, and a hidden card loses the focus the next key press needs (T-698).
    setFlowNodes((shown) => {
      const kept = new Map(shown.map((node) => [node.id, node]));
      return applyFigureNodeContext(
        derivedNodes.map((node) => {
          const before = kept.get(node.id);
          return before ? { ...node, selected: before.selected, measured: before.measured } : node;
        }),
        current.timeline,
        current.activeMomentId,
        current.guestsByPlace,
      );
    });
  }, [derivedNodes]);
  // The ring is React Flow's own `selected`, which a click on a card sets. Whatever else selects a
  // figure (the lists, the inspector, a link) only says so to the workspace; the ring follows it
  // here. Cards selected together on the board stay so as long as the figure is among them.
  const selectedId = selected?.id ?? null;
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- as above: the ring is part of the nodes React Flow writes to, and it has to be laid over the current ones
    setFlowNodes((current) => selectOnly(current, selectedId));
  }, [selectedId]);
  // Moved ahead by onNodesChange: a click, a key and the end of a drag ask for the ring before the
  // change React Flow made just then is rendered (F-393s5-1).
  const shownRef = useLatest(nodes);
  const ringed = () => shownRef.current.filter((node) => node.selected).map((node) => node.id);
  /** The figure of the inspector is no longer ringed: another that is takes its place, or none. */
  const followRing = () => {
    const left = ringed();
    const next = left.at(-1);
    if (!selectedId || left.includes(selectedId)) return;
    if (next) onSelectNode(next);
    else onDeselectNode();
  };
  const onNodeClick = (node: FigureFlowNode) => {
    // `node` is the card as it was before the click. A click with Command or Ctrl on a card that
    // was selected takes it out, and React Flow has done so already (F-393s3-2).
    if (!node.selected || !store.getState().multiSelectionActive) {
      onSelectNode(node.id);
    } else followRing();
  };
  const onNodeKey: FigureCanvasController["onNodeKey"] = (id, key) => {
    const chosen = ringed().includes(id);
    if (key !== "Escape") {
      // As a click: also where the lock is closed and React Flow has selected nothing.
      const { elementsSelectable, multiSelectionActive } = store.getState();
      if (chosen || !elementsSelectable || !multiSelectionActive) onSelectNode(id);
      else followRing();
    } else if (!chosen) followRing();
    else {
      // React Flow selects a card that was not selected on Escape too. That chooses none.
      const before = new Set(nodes.filter((node) => node.selected).map((node) => node.id));
      setFlowNodes((current) =>
        current.map((node) =>
          !!node.selected === before.has(node.id)
            ? node
            : { ...node, selected: before.has(node.id) },
        ),
      );
    }
  };
  // React Flow selects a card when its drag begins, and no click tells the workspace. A move
  // chooses no figure, so the ring goes back to the one the inspector shows (F-393s3-1). Of
  // several it may have taken that one out: a click with Command or Ctrl that slips a little is a
  // drag. The inspector then goes on as after such a click (F-393s4-1).
  const settleDragRef = useLatest((cards: number) => {
    if (cards === 1) {
      setFlowNodes((current) => selectOnly(current, selectedId));
    } else followRing();
  });
  // The timeline context is merged into the flow nodes React Flow already holds: onNodesChange
  // writes positions, dimensions and selection into `nodes`, and this update maps over those
  // current nodes. Deriving it during render would have to start from derivedNodes and lose what
  // React Flow wrote, so the mirror stays an effect until a canvas spec holds that rewrite
  // (T-17 P4 plan, S2).
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- `nodes` is React Flow's controlled node state, written by onNodesChange; the update must map over those current nodes to keep what React Flow wrote, which a render-time derivation from derivedNodes could not
    setFlowNodes((current) =>
      applyFigureNodeContext(current, timeline, activeMomentId, guestsByPlace),
    );
  }, [timeline, activeMomentId, guestsByPlace]);

  const relationshipEdges = useMemo(
    () =>
      createRelationshipFlowEdges(state, timeline, activeMomentId, {
        kinship: t("kinship"),
        temporal: t("temporalHistory"),
      }),
    [state, timeline, activeMomentId, t],
  );
  const journeyEdges = useMemo(
    () =>
      createJourneyFlowEdges({
        state,
        selected,
        timeline,
        presence,
        activeMomentId,
        journeyOverlayOpen,
        t,
      }),
    [state, selected, timeline, presence, activeMomentId, journeyOverlayOpen, t],
  );
  // A relationship to a map can exist -- it is not drawn here, or one of its ends would
  // hang in nothing.
  const onTheBoard = useMemo(
    () => new Set(state.nodes.filter(belongsOnFigureBoard).map((node) => node.id)),
    [state.nodes],
  );
  const edges = useMemo(
    () =>
      combineFigureFlowEdges(relationshipEdges, journeyEdges, relationshipsVisible).filter(
        (edge) => onTheBoard.has(edge.source) && onTheBoard.has(edge.target),
      ),
    [onTheBoard, relationshipEdges, journeyEdges, relationshipsVisible],
  );

  const onConnect = useCallback(
    (connection: Connection) => {
      const source = connection.source;
      const target = connection.target;
      if (!source || !target) return;
      const kind = connectionKind(connection.sourceHandle, connection.targetHandle);
      if (!kind) {
        onConnectionError(t("connectDirectedHelp"));
        return;
      }
      const candidateKey = relationshipKey(source, target, kind === "directed");
      const duplicate = state.edges.find((edge) => {
        const resolved = resolveRelationship(edge, timeline, activeMomentId);
        return (
          resolved.active &&
          relationshipKey(resolved.from, resolved.to, !!resolved.directed) === candidateKey
        );
      });
      if (duplicate) {
        onSelectEdge(duplicate.id);
        onStopConnecting();
        onEnsureRelationshipsVisible();
        onConnectionError(t("relationExists"));
        return;
      }
      const edge = {
        id: uid("e"),
        from: source,
        to: target,
        fromHandle: connection.sourceHandle || undefined,
        toHandle: connection.targetHandle || undefined,
        directed: kind === "directed",
        label: "",
        lineStyle: "solid" as const,
        relationshipKind: "general" as const,
        color: "auto" as const,
        ...(activeMomentId
          ? {
              active: false,
              versions: [
                {
                  momentId: activeMomentId,
                  label: "",
                  lineStyle: "solid" as const,
                  relationshipKind: "general" as const,
                  color: "auto" as const,
                  directed: kind === "directed",
                  active: true,
                },
              ],
            }
          : {}),
      };
      onChange({ ...state, edges: [...state.edges, edge] });
      onEnsureRelationshipsVisible();
      onConnectionError("");
    },
    [
      activeMomentId,
      onChange,
      onConnectionError,
      onEnsureRelationshipsVisible,
      onSelectEdge,
      onStopConnecting,
      state,
      t,
      timeline,
    ],
  );

  const commitNodePositions = useCallback(
    (positions: ReadonlyMap<string, Position>) => {
      const current = latestStateRef.current;
      const movesTo = (node: FigureNode) => {
        const to = positions.get(node.id);
        return to &&
          Number.isFinite(to.x) &&
          Number.isFinite(to.y) &&
          (to.x !== node.x || to.y !== node.y)
          ? to
          : undefined;
      };
      if (!current.nodes.some(movesTo)) return;
      const next = {
        ...current,
        nodes: current.nodes.map((node) => {
          const to = movesTo(node);
          return to ? { ...node, x: to.x, y: to.y } : node;
        }),
      };
      latestStateRef.current = next;
      onChange(next);
      window.requestAnimationFrame(() => updateNodeInternals(current.nodes.map((node) => node.id)));
    },
    [onChange, updateNodeInternals],
  );
  // React Flow moves the selected cards with the arrow keys and says so through onNodesChange
  // alone, once for every repeat of a held key. The places are committed when the key is let go,
  // so that one press, however long, is one change to save and to undo (T-698).
  const heldArrows = useRef(new Set<string>());
  const movedMeanwhile = useRef(new Map<string, Position>());
  const settleRef = useLatest(() => {
    const moved = movedMeanwhile.current;
    if (moved.size === 0) return;
    movedMeanwhile.current = new Map();
    commitNodePositions(moved);
  });
  useEffect(() => {
    const held = heldArrows.current;
    const release = () => {
      held.clear();
      settleRef.current();
    };
    const keydown = (event: KeyboardEvent) => {
      if (event.key.startsWith("Arrow")) held.add(event.key);
    };
    const keyup = (event: KeyboardEvent) => {
      // macOS reports no keyup of a key let go while Command is held; that of Command ends both.
      if (event.key === "Meta") release();
      else if (held.delete(event.key) && held.size === 0) settleRef.current();
    };
    window.addEventListener("keydown", keydown, true);
    window.addEventListener("keyup", keyup, true);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("keydown", keydown, true);
      window.removeEventListener("keyup", keyup, true);
      window.removeEventListener("blur", release);
      release();
    };
  }, []);
  const onNodesChange = useCallback(
    (changes: NodeChange<FigureFlowNode>[]) => {
      setFlowNodes((current) => applyNodeChanges(changes, current));
      const chosen = changes.filter((change) => change.type === "select");
      if (chosen.length) shownRef.current = applyNodeChanges(chosen, shownRef.current);
      // `dragging` is false for a move with the keys, and at the end of a drag: there for every
      // card of the selection, while onNodeDragStop names only the one under the pointer.
      const settled = new Map<string, Position>();
      for (const change of changes) {
        if (change.type === "position" && change.dragging === false && change.position)
          settled.set(change.id, change.position);
      }
      if (heldArrows.current.size === 0) {
        commitNodePositions(settled);
        // A second finger on the board ends a drag here alone, without onNodeDragStop.
        if (settled.size > 0) settleDragRef.current(settled.size);
      } else for (const [id, position] of settled) movedMeanwhile.current.set(id, position);
    },
    [commitNodePositions],
  );
  const alignAllNodes = useCallback(() => {
    const current = latestStateRef.current;
    const next = { ...current, nodes: alignNodesToGrid(current.nodes) };
    latestStateRef.current = next;
    onChange(next);
    window.requestAnimationFrame(() => {
      updateNodeInternals(next.nodes.map((node) => node.id));
      // Tidying up can push cards out of the viewport. Whoever arranges wants to see the
      // result, so the viewport follows the new arrangement.
      flow.current?.fitView(cornerFitOptions(ALIGNED_PADDING, { duration: 350 }));
    });
  }, [cornerFitOptions, onChange, updateNodeInternals]);
  const addNode = useCallback(
    (kind: FigureKind) => {
      const center = flow.current?.screenToFlowPosition({
        x: window.innerWidth / 2,
        y: window.innerHeight / 2,
      }) ?? { x: 300, y: 250 };
      const position = snapToGrid
        ? {
            x: Math.round(center.x / GRID_SIZE) * GRID_SIZE,
            y: Math.round(center.y / GRID_SIZE) * GRID_SIZE,
          }
        : center;
      const definition =
        FIGURE_ELEMENT_TYPES.find((item) => item.kind === kind) ?? FIGURE_ELEMENT_TYPES[0];
      const node: FigureNode = {
        id: uid("n"),
        x: position.x,
        y: position.y,
        type: kind,
        // Empty, not the caption of the field it belongs to: a role is the
        // author's to write, and until they do the card says what kind it is.
        label: "",
        name: t(definition.initialName),
        sub: "",
        profile: { fields: [] },
      };
      onChange({ ...state, nodes: [...state.nodes, node] });
      onSelectNode(node.id);
    },
    [onChange, onSelectNode, snapToGrid, state, t],
  );
  const centerOnNode = useCallback((node: FigureNode) => {
    window.setTimeout(() => flow.current?.setCenter(node.x, node.y, { zoom: 1, duration: 350 }), 0);
  }, []);
  const shiftViewport = useCallback((dy: number) => {
    const instance = flow.current;
    if (!instance || !dy) return;
    const viewport = instance.getViewport();
    instance.setViewport({ ...viewport, y: viewport.y - dy });
  }, []);

  return {
    nodes,
    edges,
    selectedEdgeId,
    zoomTier,
    nodeZoom,
    fitViewOptions,
    snapToGrid,
    gridOverride,
    setSnapToGrid,
    addNode,
    alignAllNodes,
    centerOnNode,
    shiftViewport,
    onConnect,
    onInit: (instance) => {
      flow.current = instance;
      nodeZoom.set(instance.getZoom());
      setZoomTier(semanticZoomTier(nodeZoom.current));
    },
    onMove: (viewport) => {
      nodeZoom.set(roundedBoardZoom(viewport.zoom));
      setZoomTier((current) => {
        const next = semanticZoomTier(nodeZoom.current);
        return current === next ? current : next;
      });
    },
    onNodesChange,
    onNodeClick,
    onNodeKey,
    onSelectionEnd: followRing,
    onNodeDragStop: (node, dragged = [node]) => {
      commitNodePositions(new Map([[node.id, node.position]]));
      // A drag too short to move a card is reported here alone.
      settleDragRef.current(dragged.length);
    },
  };
}
