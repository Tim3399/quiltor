import {
  applyNodeChanges,
  Background,
  BackgroundVariant,
  ConnectionLineType,
  ConnectionMode,
  type Edge,
  type NodeChange,
  Panel,
  ReactFlow,
  type ReactFlowInstance,
  ReactFlowProvider,
} from "@xyflow/react";
import { Plus, StickyNote } from "lucide-react";
import { type DragEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, EmptyState, ScrollArea } from "../../design";
import { useI18n } from "../../i18n";
import type { NoteMark, NoteReference, WorldReferenceTarget } from "../../shared";
import { useLatest } from "../../shared/hooks/useLatest";
import { useWorkspaceKeydown } from "../../shared/hooks/useWorkspaceKeydown";
import {
  type CardPlaces,
  cardKindColor,
  GraphViewportChrome,
  graphConnectionKey,
  graphRelationshipEdgeTypes,
  isGraphDeleteShortcut,
  positionGraphRelationshipEdgeLabels,
  settledPlaces,
  useArrangementLock,
  useArrowKeyMoves,
  useCornerFitOptions,
} from "../graph";
import type { ElementNote, ElementNoteTarget } from "../notes";
import { type WorldReferenceCandidate, worldReferenceKey } from "../world-references";
import type {
  StoryboardBoard,
  StoryboardBoardNode,
  StoryboardEdge,
  StoryboardNoteNode,
  StoryboardReferenceNode,
  StoryboardState,
} from "./model";
import { createDefaultStoryboardState, DEFAULT_STORYBOARD_ID } from "./model";
import { StoryboardEdgeInspector } from "./StoryboardEdgeInspector";
import { storyboardNodeTypes } from "./StoryboardNode";
import { StoryboardSearchPanel } from "./StoryboardSearchPanel";
import { StoryboardToolbar } from "./StoryboardToolbar";
import {
  candidateForDragValue,
  candidateNode,
  canMoveStoryboardNodeInLayer,
  connectedStoryboardEdge,
  groupNode,
  insertStoryboardNodeAtLayerFront,
  keepMeasuredFlowNodes,
  liftHeightBounds,
  moveStoryboardNodeInLayer,
  moveStoryboardNodes,
  noteNode,
  STORYBOARD_GRID_SIZE,
  STORYBOARD_NODE_DRAG_MIME,
  STORYBOARD_NODE_SIZES,
  STORYBOARD_REFERENCE_DRAG_MIME,
  type StoryboardFlowNode,
  type StoryboardLayerMoveDirection,
  type StoryboardNodePatch,
  storyboardCardKind,
  storyboardFlowEdge,
  storyboardFlowNode,
  storyboardNodeKindForDragValue,
  uniqueStoryboardId,
  updateStoryboardNodeNote,
} from "./storyboardCanvasModel";
import "./StoryboardWorkspace.css";

/**
 * Where the element library is a sheet over the map and hides part of the board or of its dock.
 * Up to 820px wide it is a sheet (StoryboardWorkspace.css); the sheet ends at 705px at most
 * (685px from 768px wide), and the dock's tower of five buttons begins 276px above the bottom of
 * the window, so below 981px of height at least one button lies under the sheet, and below 521px
 * the sheet takes the whole map (T-449, D-385: measured in dev/D-T-449-1.md). A library that is
 * open at the start hides the board there; it begins closed, and the toolbar's button opens it.
 * Beside the map (wider than 820px) and in a window that is high enough it begins open as before.
 *
 * An empty storyboard keeps it open: the library is where the first card comes from, and the
 * map has nothing to be hidden.
 */
const LIBRARY_COVERS_MAP_QUERY = "(max-width: 820px) and (max-height: 980px)";

/* A fit keeps the cards clear of what floats over the board: the breadcrumbs above, the dock at
   the left or below, the minimap (T-373). */
const STORYBOARD_FIT_PADDING = {
  top: "72px",
  right: "16px",
  bottom: "72px",
  left: "72px",
} as const;
const NO_CARDS: ReadonlySet<string> = new Set();
const only = (id: string): ReadonlySet<string> => new Set([id]);

function libraryCoversMap(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia(LIBRARY_COVERS_MAP_QUERY).matches
  );
}

export type StoryboardWorkspaceProps = {
  state: StoryboardState;
  /** The open world: the element library remembers its folded groups per world. */
  worldId?: string;
  onChange: (value: StoryboardState, options?: { separateHistoryStep?: boolean }) => void;
  candidates: readonly WorldReferenceCandidate[];
  onOpenReference: (target: WorldReferenceTarget) => void;
  /** The one note of the element a reference card shows; null once it is deleted. */
  elementNote?: (target: ElementNoteTarget) => ElementNote | null;
  elementInTrash?: (target: ElementNoteTarget) => boolean;
  onElementNoteChange?: (
    target: ElementNoteTarget,
    text: string,
    noteReferences: NoteReference[],
    noteMarks: NoteMark[],
  ) => void;
  targetId?: string;
  targetRequestId?: number;
  onUndo?: () => void;
  onRedo?: () => void;
  canUndo?: boolean;
  canRedo?: boolean;
};

export function StoryboardWorkspace(props: StoryboardWorkspaceProps) {
  return (
    <ReactFlowProvider>
      <StoryboardWorkspaceInner {...props} />
    </ReactFlowProvider>
  );
}

function StoryboardWorkspaceInner({
  state,
  worldId,
  onChange,
  candidates,
  onOpenReference,
  elementNote,
  elementInTrash,
  onElementNoteChange,
  targetId,
  targetRequestId,
  onUndo,
  onRedo,
  canUndo = false,
  canRedo = false,
}: StoryboardWorkspaceProps) {
  const { t } = useI18n();
  const fallbackBoard = useMemo(() => createDefaultStoryboardState().boards[0], []);
  const boards = useMemo(
    () => (state.boards.length ? state.boards : [fallbackBoard]),
    [fallbackBoard, state.boards],
  );
  const [activeBoardId, setActiveBoardId] = useState(boards[0]?.id ?? DEFAULT_STORYBOARD_ID);
  const [boardTrail, setBoardTrail] = useState<string[]>([activeBoardId]);
  // The cards React Flow shows as selected: it selects with Enter and with the selection frame
  // too, and what it moves and what Delete removes has to be what the author sees (T-698).
  const [selection, setSelection] = useState<ReadonlySet<string>>(NO_CARDS);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  // Closed at the start where it would hide the board, unless the board is empty (see
  // LIBRARY_COVERS_MAP_QUERY).
  const [libraryOpen, setLibraryOpen] = useState(
    () =>
      !libraryCoversMap() ||
      !state.nodes.some((node) => node.boardId === (boards[0]?.id ?? DEFAULT_STORYBOARD_ID)),
  );
  // Whether the author opened or closed the library herself; only then is her choice kept when
  // the window turns. Until then it follows the window (F-449-1).
  const libraryChosen = useRef(false);
  const [minimapVisible, setMinimapVisible] = useState(true);
  const { interactive, setInteractive, arrangementProps } = useArrangementLock();
  const [query, setQuery] = useState("");
  const [flowNodes, setFlowNodes] = useState<StoryboardFlowNode[]>([]);
  const flow = useRef<ReactFlowInstance<StoryboardFlowNode, Edge> | null>(null);
  const cornerFitOptions = useCornerFitOptions();
  const fitViewOptions = useMemo(
    () => cornerFitOptions(STORYBOARD_FIT_PADDING),
    [cornerFitOptions],
  );
  const canvas = useRef<HTMLDivElement>(null);
  // Writable: changeFromLatest moves it ahead to the value it hands to onChange, so a second
  // synchronous change before the next commit builds on the first.
  const latestStateRef = useLatest(state);
  const activeBoardIdRef = useLatest(activeBoardId);
  const skipNextBoardFit = useRef(false);

  const activeBoard = boards.find((board) => board.id === activeBoardId) ?? boards[0];
  const currentBoardId = activeBoard?.id ?? DEFAULT_STORYBOARD_ID;
  const activeNodes = useMemo(
    () => state.nodes.filter((node) => node.boardId === currentBoardId),
    [currentBoardId, state.nodes],
  );
  // The one selected card, which the commands act on; several cards can only be moved.
  const selectedId = useMemo(() => {
    const selected = activeNodes.filter((node) => selection.has(node.id));
    return selected.length === 1 ? selected[0].id : null;
  }, [activeNodes, selection]);
  const activeEdges = useMemo(
    () => state.edges.filter((edge) => edge.boardId === currentBoardId),
    [currentBoardId, state.edges],
  );
  // The window changes into the range where the library hides the board: close it, unless the
  // author chose it herself or the board is empty.
  const boardIsEmptyRef = useLatest(activeNodes.length === 0);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(LIBRARY_COVERS_MAP_QUERY);
    const follow = () => {
      if (media.matches && !libraryChosen.current && !boardIsEmptyRef.current)
        setLibraryOpen(false);
    };
    media.addEventListener?.("change", follow);
    return () => media.removeEventListener?.("change", follow);
  }, []);
  // The board that is shown changes (switcher, a new board, a jump to a card or board on another
  // one): the same rule as at the start, for the board now shown. The start value was read for the
  // first board; a target on another board, or any later change, left it standing (F-449-2).
  // Her own choice stays. An empty board opens it; where it would hide the board it closes; where
  // it hides nothing the state stays as it is, because placing a card closes it by itself on a
  // narrow window and a change of board must not undo that (F-466-1).
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the shown board changes, not when its cards do
  useEffect(() => {
    if (libraryChosen.current) return;
    if (boardIsEmptyRef.current) setLibraryOpen(true);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the change of board arrives through several paths (switcher, new board, jump to a card or board, undo, deletion), each calling setActiveBoardId; the rule reads the window (matchMedia) and whether the shown board is empty after the commit, and her own choice lives in a ref a render may not read, so it cannot be derived in render or hung on one event handler
    else if (libraryCoversMap()) setLibraryOpen(false);
  }, [currentBoardId]);
  const selectEdgeFromLabel = useCallback((edgeId: string) => {
    setSelection(NO_CARDS);
    setSelectedEdgeId(edgeId);
  }, []);
  /*
   * Above every group, below every card.
   *
   * A group is not a see-through frame but a large card with a body of its own -- it covers
   * everything lying behind it. React Flow puts edges without a layer of their own at 0,
   * groups sit there as well, and at equal rank the node drawn later wins. A connection
   * between two cards in the same group was therefore not merely hard to see but impossible
   * to hit: the click landed on the group beneath.
   *
   * Without groups it stays at 0, that is, at the previous behaviour. After compaction cards
   * lie above all groups and therefore still above the edges -- an edge should run behind
   * the card, not across it.
   */
  const edgeLayer = useMemo(
    () =>
      activeNodes.reduce(
        (hoechste, node) =>
          node.kind === "group" ? Math.max(hoechste, node.zIndex ?? 0) : hoechste,
        -1,
      ) + 1,
    [activeNodes],
  );
  const renderedEdges = useMemo(
    () =>
      positionGraphRelationshipEdgeLabels(
        flowNodes,
        activeEdges.map((edge) => ({
          ...storyboardFlowEdge(edge, activeNodes),
          zIndex: edgeLayer,
          selected: edge.id === selectedEdgeId,
        })),
        { onLabelClick: selectEdgeFromLabel },
      ),
    [activeEdges, activeNodes, edgeLayer, flowNodes, selectEdgeFromLabel, selectedEdgeId],
  );
  const selectedEdge = activeEdges.find((edge) => edge.id === selectedEdgeId) ?? null;
  const selectedNode = selectedId
    ? state.nodes.find((candidate) => candidate.id === selectedId)
    : undefined;
  const selectionLayer = selectedNode ? (selectedNode.kind === "group" ? "group" : "card") : null;
  const canMoveSelectedForward = Boolean(
    selectedId && canMoveStoryboardNodeInLayer(state.nodes, selectedId, "forward"),
  );
  const canMoveSelectedBackward = Boolean(
    selectedId && canMoveStoryboardNodeInLayer(state.nodes, selectedId, "backward"),
  );
  const noteBoardContext =
    boardTrail
      .map((id) => boards.find((board) => board.id === id)?.title)
      .filter(Boolean)
      .join(" / ") ||
    activeBoard?.title ||
    t("storyboardTitle");

  const allCandidates = useMemo(() => {
    const byTarget = new Map(
      candidates
        .filter(
          (candidate) =>
            candidate.target.kind !== "storyboard" ||
            boards.some((board) => board.id === candidate.target.id),
        )
        .map((candidate) => [worldReferenceKey(candidate.target), candidate]),
    );
    for (const board of boards) {
      const target = { kind: "storyboard" as const, id: board.id };
      byTarget.set(worldReferenceKey(target), {
        id: worldReferenceKey(target),
        target,
        label: board.title,
        detail: t("storyboardBoardKind"),
        keywords: [board.title],
        workspace: "storyboard",
        cardKind: "storyboard",
      });
    }
    return [...byTarget.values()];
  }, [boards, candidates, t]);
  // Read only, by the drag handler.
  const latestCandidatesRef = useLatest(allCandidates);

  const changeFromLatest = useCallback(
    (
      update: (current: StoryboardState) => StoryboardState,
      options?: { separateHistoryStep?: boolean },
    ) => {
      const current = latestStateRef.current;
      const initialized = current.boards.length ? current : { ...current, boards: [fallbackBoard] };
      const next = update(initialized);
      // A board that is only filled in here is no change of the author's (T-447).
      if (next === current || next === initialized) return;
      latestStateRef.current = next;
      onChange(next, options);
    },
    [fallbackBoard, onChange],
  );

  const patchNode = useCallback(
    (id: string, patch: StoryboardNodePatch) =>
      changeFromLatest((current) => ({
        ...current,
        nodes: current.nodes.map((node) => (node.id === id ? { ...node, ...patch } : node)),
      })),
    [changeFromLatest],
  );

  const changeNote = useCallback(
    (
      id: string,
      text: string,
      references: NoteReference[] | undefined,
      marks: NoteMark[] | undefined,
    ) =>
      changeFromLatest((current) => ({
        ...current,
        nodes: updateStoryboardNodeNote(current.nodes, id, text, references, marks),
      })),
    [changeFromLatest],
  );

  const openBoard = useCallback((node: StoryboardBoardNode) => {
    const targetId = node.target.id;
    if (!latestStateRef.current.boards.some((board) => board.id === targetId)) return;
    setActiveBoardId(targetId);
    setBoardTrail((trail) => [...trail, targetId]);
    setSelection(NO_CARDS);
  }, []);

  const openReference = useCallback(
    (node: StoryboardReferenceNode) => onOpenReference(node.target),
    [onOpenReference],
  );

  const derivedNodes = useMemo(
    () =>
      // eslint-disable-next-line react-hooks/refs -- patchNode and changeNote (through changeFromLatest) and openBoard close over latestStateRef; storyboardFlowNode only stores them in the node's data (storyboardCanvasModel.ts), where the node's event handlers call them after render. The rule sees a ref-capturing function passed to a function and cannot tell it is never called here.
      activeNodes.map((item) => ({
        ...storyboardFlowNode(
          item,
          {
            boardTitle:
              item.kind === "storyboard"
                ? boards.find((board) => board.id === item.target.id)?.title
                : undefined,
            boardContext: noteBoardContext,
            onPatch: patchNode,
            onNoteChange: changeNote,
            onElementNoteChange,
            elementNote:
              item.kind === "reference" && elementNote ? elementNote(item.target) : undefined,
            elementInTrash:
              item.kind === "reference" && elementInTrash ? elementInTrash(item.target) : undefined,
            onOpenReference: openReference,
            onOpenBoard: openBoard,
          },
          storyboardCardKind(item, allCandidates),
        ),
        selected: selection.has(item.id),
      })),
    [
      activeNodes,
      allCandidates,
      boards,
      changeNote,
      elementInTrash,
      elementNote,
      noteBoardContext,
      onElementNoteChange,
      openBoard,
      openReference,
      patchNode,
      selection,
    ],
  );

  // flowNodes mirrors derivedNodes but is state of its own: React Flow writes into it between
  // two derivations (onNodesChange applies drag positions, previewGroupMove shows a group's
  // members moving before anything is persisted), and the next derivation replaces those
  // transient positions, so those writes keep flowNodes a state of its own. The reset keeps
  // each node's `measured` size: without it React Flow hides every card until it measures them
  // again, which on macOS left a selected card without its commands (T-149).
  //
  // The reset happens while rendering, not in an effect. Every keystroke in a card's note
  // derives new nodes; an effect turned each into a second synchronous commit, and React counts
  // those across keystrokes that arrive faster than it settles. Some fifty characters typed
  // quickly into a card threw "Maximum update depth exceeded", blanked the page and lost the
  // text before it was saved (D-T-177-F1).
  const [mirroredNodes, setMirroredNodes] = useState<StoryboardFlowNode[] | null>(null);
  if (mirroredNodes !== derivedNodes) {
    setMirroredNodes(derivedNodes);
    setFlowNodes((current) => keepMeasuredFlowNodes(derivedNodes, current));
  }

  // The default board: when the active one is gone (replaced state, deleted board), fall back
  // to the first and start its trail over. Adjusted during render, React redoes the render at
  // once, so no frame shows a board that no longer exists.
  if (!boards.some((board) => board.id === activeBoardId)) {
    const next = boards[0]?.id ?? DEFAULT_STORYBOARD_ID;
    setActiveBoardId(next);
    setBoardTrail([next]);
    setSelection(NO_CARDS);
    setSelectedEdgeId(null);
  }

  useEffect(() => {
    if (skipNextBoardFit.current) {
      skipNextBoardFit.current = false;
      return;
    }
    const timer = window.setTimeout(() => {
      const instance = flow.current;
      if (!instance) return;
      const hasNodes = latestStateRef.current.nodes.some((node) => node.boardId === currentBoardId);
      if (hasNodes) {
        void instance.fitView(cornerFitOptions(STORYBOARD_FIT_PADDING, { duration: 350 }));
      } else {
        void instance.setViewport({ x: 0, y: 0, zoom: 1 }, { duration: 350 });
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [currentBoardId, cornerFitOptions]);

  useEffect(() => {
    // A new request id intentionally replays navigation even when the stable target id is equal.
    void targetRequestId;
    if (!targetId) return;
    const current = latestStateRef.current;
    const board = current.boards.find((candidate) => candidate.id === targetId);
    if (board) {
      setActiveBoardId(board.id);
      setBoardTrail([board.id]);
      setSelection(NO_CARDS);
      setSelectedEdgeId(null);
      window.setTimeout(() => {
        const instance = flow.current;
        if (!instance) return;
        const hasNodes = latestStateRef.current.nodes.some((node) => node.boardId === board.id);
        if (hasNodes)
          void instance.fitView(cornerFitOptions(STORYBOARD_FIT_PADDING, { duration: 350 }));
        else void instance.setViewport({ x: 0, y: 0, zoom: 1 }, { duration: 350 });
      }, 0);
      return;
    }
    const node = current.nodes.find((candidate) => candidate.id === targetId);
    if (!node) return;
    if (activeBoardIdRef.current !== node.boardId) skipNextBoardFit.current = true;
    setActiveBoardId(node.boardId);
    setBoardTrail([node.boardId]);
    setSelection(only(node.id));
    setSelectedEdgeId(null);
    // As high as it is drawn: a card grown with its note is higher than stored. The cards of
    // another board are drawn some frames after it opens (T-373).
    const center = (framesLeft: number) => {
      const drawn = flow.current?.getNode(node.id)?.measured?.height;
      if (drawn === undefined && framesLeft > 0) {
        window.requestAnimationFrame(() => center(framesLeft - 1));
        return;
      }
      const height = drawn ?? node.height ?? 0;
      flow.current?.setCenter(node.x + (node.width ?? 0) / 2, node.y + height / 2, {
        zoom: 1,
        duration: 350,
      });
    };
    window.setTimeout(() => center(10), 0);
  }, [targetId, targetRequestId, cornerFitOptions]);

  const positionAtCanvasCenter = useCallback(() => {
    const bounds = canvas.current?.getBoundingClientRect();
    if (bounds && flow.current) {
      return flow.current.screenToFlowPosition({
        x: bounds.left + bounds.width / 2,
        y: bounds.top + bounds.height / 2,
      });
    }
    const offset = activeNodes.length * STORYBOARD_GRID_SIZE;
    return { x: 180 + offset, y: 140 + offset };
  }, [activeNodes.length]);

  const addNote = useCallback(
    (position?: { x: number; y: number }) => {
      const center = position ?? positionAtCanvasCenter();
      const notePosition = position
        ? position
        : {
            x: center.x - STORYBOARD_NODE_SIZES.note.width / 2,
            y: center.y - STORYBOARD_NODE_SIZES.note.height / 2,
          };
      let created: StoryboardNoteNode | null = null;
      changeFromLatest(
        (current) => {
          created = noteNode(
            currentBoardId,
            notePosition,
            current.nodes.map((node) => node.id),
          );
          return {
            ...current,
            nodes: insertStoryboardNodeAtLayerFront(current.nodes, created),
          };
        },
        { separateHistoryStep: true },
      );
      if (created) setSelection(only((created as StoryboardNoteNode).id));
      setSelectedEdgeId(null);
    },
    [changeFromLatest, currentBoardId, positionAtCanvasCenter],
  );

  const addNoteFromLibrary = useCallback(() => {
    addNote();
    if (window.innerWidth <= 820) setLibraryOpen(false);
  }, [addNote]);

  const addGroup = useCallback(
    (label: string) => {
      let createdId = "";
      changeFromLatest((current) => {
        const created = groupNode(
          currentBoardId,
          positionAtCanvasCenter(),
          current.nodes.map((node) => node.id),
          label,
        );
        createdId = created.id;
        return {
          ...current,
          nodes: insertStoryboardNodeAtLayerFront(current.nodes, created),
        };
      });
      setSelection(only(createdId));
      setSelectedEdgeId(null);
    },
    [changeFromLatest, currentBoardId, positionAtCanvasCenter],
  );

  const placeCandidate = useCallback(
    (candidate: WorldReferenceCandidate, position?: { x: number; y: number }) => {
      const center = position ?? positionAtCanvasCenter();
      const size =
        STORYBOARD_NODE_SIZES[candidate.target.kind === "storyboard" ? "storyboard" : "reference"];
      const candidatePosition = position
        ? position
        : {
            x: center.x - size.width / 2,
            y: center.y - size.height / 2,
          };
      let createdId = "";
      changeFromLatest(
        (current) => {
          const created = candidateNode(
            currentBoardId,
            candidatePosition,
            current.nodes.map((node) => node.id),
            candidate,
          );
          createdId = created.id;
          return {
            ...current,
            nodes: insertStoryboardNodeAtLayerFront(current.nodes, created),
          };
        },
        { separateHistoryStep: true },
      );
      setSelection(only(createdId));
      setSelectedEdgeId(null);
    },
    [changeFromLatest, currentBoardId, positionAtCanvasCenter],
  );

  const placeCandidateFromLibrary = useCallback(
    (candidate: WorldReferenceCandidate) => {
      placeCandidate(candidate);
      if (window.innerWidth <= 820) setLibraryOpen(false);
    },
    [placeCandidate],
  );

  const previewMoves = useCallback((positions: CardPlaces) => {
    const previewNodes = moveStoryboardNodes(latestStateRef.current.nodes, positions);
    const previewPositions = new Map(
      previewNodes.map((node) => [node.id, { x: node.x, y: node.y }] as const),
    );
    setFlowNodes((current) =>
      current.map((node) => {
        const previewPosition = previewPositions.get(node.id);
        if (!previewPosition) return node;
        if (node.position.x === previewPosition.x && node.position.y === previewPosition.y) {
          return node;
        }
        return { ...node, position: previewPosition };
      }),
    );
  }, []);

  const previewGroupMove = useCallback(
    (id: string, position: { x: number; y: number }) => {
      const dragged = latestStateRef.current.nodes.find((node) => node.id === id);
      if (dragged?.kind === "group") previewMoves(new Map([[id, position]]));
    },
    [previewMoves],
  );

  const commitMoves = useCallback(
    (positions: CardPlaces) =>
      changeFromLatest((current) => {
        const nodes = moveStoryboardNodes(current.nodes, positions);
        return nodes === current.nodes ? current : { ...current, nodes };
      }),
    [changeFromLatest],
  );
  const trackArrowKeys = useArrowKeyMoves(commitMoves);
  const onNodesChange = useCallback(
    (reported: NodeChange<StoryboardFlowNode>[]) => {
      const { changes, byKeys } = trackArrowKeys(reported);
      setFlowNodes((current) => liftHeightBounds(applyNodeChanges(changes, current), changes));
      const picked = changes.filter((change) => change.type === "select");
      if (picked.length > 0) {
        const known = new Set(latestStateRef.current.nodes.map((node) => node.id));
        setSelection((current) => {
          const next = new Set([...current].filter((id) => known.has(id)));
          for (const { id, selected } of picked) {
            if (selected) next.add(id);
            else next.delete(id);
          }
          return next;
        });
        if (picked.some((change) => change.selected)) setSelectedEdgeId(null);
      }
      if (byKeys?.size) previewMoves(byKeys);
      else if (!byKeys) commitMoves(settledPlaces(changes));
    },
    [commitMoves, previewMoves, trackArrowKeys],
  );

  const addBoard = useCallback(
    (title: string) => {
      let created: StoryboardBoard | null = null;
      changeFromLatest((current) => {
        const id = uniqueStoryboardId(
          "storyboard-",
          [...current.boards, ...current.nodes].map((item) => item.id),
        );
        created = {
          id,
          title,
        };
        return { ...current, boards: [...current.boards, created] };
      });
      if (!created) return;
      const board = created as StoryboardBoard;
      setActiveBoardId(board.id);
      setBoardTrail([board.id]);
      setSelection(NO_CARDS);
      setSelectedEdgeId(null);
    },
    [changeFromLatest],
  );

  const renameBoard = useCallback(
    (title: string) =>
      changeFromLatest((current) => {
        const board = current.boards.find((candidate) => candidate.id === currentBoardId);
        if (board?.title === title) return current;
        return {
          ...current,
          boards: current.boards.map((candidate) =>
            candidate.id === currentBoardId ? { ...candidate, title } : candidate,
          ),
        };
      }),
    [changeFromLatest, currentBoardId],
  );

  const deleteSelected = useCallback(() => {
    if (!selectedId && !selectedEdgeId) return;
    changeFromLatest(
      (current) => {
        const hasSelectedNode = Boolean(
          selectedId && current.nodes.some((node) => node.id === selectedId),
        );
        const hasSelectedEdge = Boolean(
          selectedEdgeId && current.edges.some((edge) => edge.id === selectedEdgeId),
        );
        if (!hasSelectedNode && !hasSelectedEdge) return current;
        return {
          ...current,
          nodes: current.nodes.filter((node) => node.id !== selectedId),
          edges: current.edges.filter(
            (edge) =>
              edge.id !== selectedEdgeId &&
              edge.sourceNodeId !== selectedId &&
              edge.targetNodeId !== selectedId,
          ),
        };
      },
      { separateHistoryStep: true },
    );
    setSelection(NO_CARDS);
    setSelectedEdgeId(null);
  }, [changeFromLatest, selectedEdgeId, selectedId]);

  useWorkspaceKeydown(
    selectedId || selectedEdgeId
      ? (event) => {
          if (!isGraphDeleteShortcut(event)) return;
          event.preventDefault();
          deleteSelected();
        }
      : null,
    { capture: true },
  );

  const moveSelectedInLayer = useCallback(
    (direction: StoryboardLayerMoveDirection) => {
      if (!selectedId) return;
      changeFromLatest(
        (current) => {
          const nodes = moveStoryboardNodeInLayer(current.nodes, selectedId, direction);
          return nodes === current.nodes ? current : { ...current, nodes };
        },
        { separateHistoryStep: true },
      );
    },
    [changeFromLatest, selectedId],
  );

  const patchEdge = useCallback(
    (edgeId: string, patch: Partial<StoryboardEdge>) =>
      changeFromLatest((current) => ({
        ...current,
        edges: current.edges.map((edge) => (edge.id === edgeId ? { ...edge, ...patch } : edge)),
      })),
    [changeFromLatest],
  );

  const edgeConflicts = useCallback(
    (edge: StoryboardEdge, sourceNodeId: string, targetNodeId: string, directed: boolean) => {
      const candidateKey = graphConnectionKey(sourceNodeId, targetNodeId, directed);
      return activeEdges.some(
        (candidate) =>
          candidate.id !== edge.id &&
          graphConnectionKey(
            candidate.sourceNodeId,
            candidate.targetNodeId,
            candidate.directed === true,
          ) === candidateKey,
      );
    },
    [activeEdges],
  );

  const selectedEdgeSource = selectedEdge
    ? activeNodes.find((node) => node.id === selectedEdge.sourceNodeId)
    : undefined;
  const selectedEdgeTarget = selectedEdge
    ? activeNodes.find((node) => node.id === selectedEdge.targetNodeId)
    : undefined;
  const storyboardNodeLabel = (node: (typeof activeNodes)[number] | undefined) => {
    if (!node) return t("unknown");
    if (node.kind === "storyboard") {
      return (
        boards.find((board) => board.id === node.target.id)?.title || node.label || t("untitled")
      );
    }
    if (node.label?.trim()) return node.label;
    if (node.kind === "note") return t("storyboardNoteKind");
    if (node.kind === "group") return t("storyboardGroupKind");
    return t("storyboardReferenceKind");
  };
  const toggleEdgeConflict = selectedEdge
    ? edgeConflicts(
        selectedEdge,
        selectedEdge.sourceNodeId,
        selectedEdge.targetNodeId,
        selectedEdge.directed !== true,
      )
    : false;
  const reverseEdgeConflict = selectedEdge?.directed
    ? edgeConflicts(selectedEdge, selectedEdge.targetNodeId, selectedEdge.sourceNodeId, true)
    : false;

  const onDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      const position = flow.current?.screenToFlowPosition({ x: event.clientX, y: event.clientY });
      const nodeKind = storyboardNodeKindForDragValue(
        event.dataTransfer.getData(STORYBOARD_NODE_DRAG_MIME),
      );
      if (nodeKind === "note") {
        event.preventDefault();
        addNote(position);
        return;
      }
      const value = event.dataTransfer.getData(STORYBOARD_REFERENCE_DRAG_MIME);
      const candidate = candidateForDragValue(latestCandidatesRef.current, value);
      if (!candidate) return;
      event.preventDefault();
      placeCandidate(candidate, position);
    },
    [addNote, placeCandidate],
  );

  const onDragOver = useCallback((event: DragEvent<HTMLDivElement>) => {
    const dragTypes = Array.from(event.dataTransfer.types);
    if (
      !dragTypes.includes(STORYBOARD_NODE_DRAG_MIME) &&
      !dragTypes.includes(STORYBOARD_REFERENCE_DRAG_MIME)
    ) {
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  }, []);

  const breadcrumbBoards = boardTrail.flatMap((id, index) => {
    const board = boards.find((candidate) => candidate.id === id);
    return board
      ? [
          {
            board,
            trailLength: index + 1,
            trailKey: boardTrail.slice(0, index + 1).join("/"),
          },
        ]
      : [];
  });

  return (
    <section className="storyboard-workspace" aria-label={t("storyboardTitle")}>
      <StoryboardToolbar
        boards={boards}
        currentBoardId={currentBoardId}
        currentBoardTitle={activeBoard?.title ?? ""}
        nodeCount={activeNodes.length}
        libraryOpen={libraryOpen}
        hasSelection={Boolean(selectedId || selectedEdgeId)}
        selectionLayer={selectionLayer}
        canMoveForward={canMoveSelectedForward}
        canMoveBackward={canMoveSelectedBackward}
        canUndo={canUndo}
        canRedo={canRedo}
        onSelectBoard={(id) => {
          setActiveBoardId(id);
          setBoardTrail([id]);
          setSelection(NO_CARDS);
          setSelectedEdgeId(null);
        }}
        onRenameBoard={renameBoard}
        onAddBoard={addBoard}
        onAddNote={() => addNote()}
        onAddGroup={addGroup}
        onLibraryOpenChange={(open) => {
          libraryChosen.current = true;
          setLibraryOpen(open);
        }}
        onUndo={onUndo}
        onRedo={onRedo}
        onMoveForward={() => moveSelectedInLayer("forward")}
        onMoveBackward={() => moveSelectedInLayer("backward")}
        onDeleteSelection={deleteSelected}
      />
      <div className={`storyboard-layout ${libraryOpen ? "has-library" : ""}`.trim()}>
        {libraryOpen && (
          <StoryboardSearchPanel
            worldId={worldId}
            candidates={allCandidates}
            query={query}
            onQueryChange={setQuery}
            onAddNote={addNoteFromLibrary}
            onPlace={placeCandidateFromLibrary}
          />
        )}
        <div ref={canvas} className="storyboard-canvas-shell">
          <div
            className={`storyboard-flow graph-edge-surface graph-viewport-surface ${minimapVisible ? "has-minimap" : ""}`}
            onDragOverCapture={onDragOver}
            onDropCapture={onDrop}
          >
            <ReactFlow<StoryboardFlowNode, Edge>
              nodes={flowNodes}
              edges={renderedEdges}
              nodeTypes={storyboardNodeTypes}
              edgeTypes={graphRelationshipEdgeTypes}
              connectionMode={ConnectionMode.Loose}
              connectionLineType={ConnectionLineType.SmoothStep}
              onInit={(instance) => {
                flow.current = instance;
              }}
              onNodesChange={onNodesChange}
              onNodeClick={(_, node) => {
                setSelection(only(node.id));
                setSelectedEdgeId(null);
              }}
              onNodeDoubleClick={(_, node) => {
                if (node.data.item.kind === "reference") openReference(node.data.item);
                if (node.data.item.kind === "storyboard") openBoard(node.data.item);
              }}
              onEdgeClick={(_, edge) => {
                setSelection(NO_CARDS);
                setSelectedEdgeId(edge.id);
              }}
              onPaneClick={() => {
                setSelection(NO_CARDS);
                setSelectedEdgeId(null);
              }}
              onNodeDrag={(_, node) => previewGroupMove(node.id, node.position)}
              onNodeDragStop={(_, node) => commitMoves(new Map([[node.id, node.position]]))}
              onConnect={(connection) => {
                changeFromLatest((current) => {
                  const edge = connectedStoryboardEdge(
                    currentBoardId,
                    connection,
                    current.nodes,
                    current.edges,
                  );
                  return edge ? { ...current, edges: [...current.edges, edge] } : current;
                });
              }}
              {...arrangementProps()}
              nodeDragThreshold={6}
              nodeClickDistance={6}
              snapToGrid
              snapGrid={[STORYBOARD_GRID_SIZE, STORYBOARD_GRID_SIZE]}
              defaultEdgeOptions={{ type: "smoothstep" }}
              aria-label={t("storyboardCanvasLabel")}
              fitView
              fitViewOptions={fitViewOptions}
              minZoom={0.08}
              maxZoom={2.2}
              elevateNodesOnSelect={false}
              deleteKeyCode={null}
            >
              <Background
                className="storyboard-board-grid"
                variant={BackgroundVariant.Lines}
                gap={STORYBOARD_GRID_SIZE}
                size={0.55}
                color="var(--line)"
              />
              {breadcrumbBoards.length > 0 && (
                <Panel position="top-left" className="storyboard-breadcrumb-panel">
                  <ScrollArea
                    as="nav"
                    axis="x"
                    gutter="auto"
                    surface="transparent"
                    className="storyboard-breadcrumbs"
                    aria-label={t("storyboardBreadcrumbLabel")}
                  >
                    {breadcrumbBoards.map(({ board, trailKey, trailLength }) => (
                      <Button
                        key={trailKey}
                        appearance="ghost"
                        size="compact"
                        disabled={trailLength === breadcrumbBoards.length}
                        onClick={() => {
                          setActiveBoardId(board.id);
                          setBoardTrail((trail) => trail.slice(0, trailLength));
                          setSelection(NO_CARDS);
                          setSelectedEdgeId(null);
                        }}
                      >
                        {board.title}
                      </Button>
                    ))}
                  </ScrollArea>
                </Panel>
              )}
              {selectedEdge && (
                <Panel position="top-right" className="graph-edge-inspector-panel">
                  <StoryboardEdgeInspector
                    edge={selectedEdge}
                    sourceLabel={storyboardNodeLabel(selectedEdgeSource)}
                    targetLabel={storyboardNodeLabel(selectedEdgeTarget)}
                    toggleConflict={toggleEdgeConflict}
                    reverseConflict={reverseEdgeConflict}
                    onLabelChange={(label) => patchEdge(selectedEdge.id, { label })}
                    onLineStyleChange={(lineStyle) => patchEdge(selectedEdge.id, { lineStyle })}
                    onColorChange={(color) => patchEdge(selectedEdge.id, { color })}
                    onDirectedChange={(directed) => {
                      if (toggleEdgeConflict) return;
                      patchEdge(selectedEdge.id, { directed });
                    }}
                    onReverse={() => {
                      if (reverseEdgeConflict) return;
                      patchEdge(selectedEdge.id, {
                        sourceNodeId: selectedEdge.targetNodeId,
                        targetNodeId: selectedEdge.sourceNodeId,
                      });
                    }}
                  />
                </Panel>
              )}
              <GraphViewportChrome<StoryboardFlowNode>
                minimapVisible={minimapVisible}
                onMinimapVisibleChange={setMinimapVisible}
                fitViewOptions={fitViewOptions}
                interactive={interactive}
                onInteractiveChange={setInteractive}
                minimapProps={{
                  nodeColor: (node) => cardKindColor(node.data.cardKind),
                }}
              />
            </ReactFlow>
            {!activeNodes.length && (
              <EmptyState
                className="storyboard-empty-state"
                aria-label={t("storyboardEmptyTitle")}
                icon={<StickyNote />}
                title={t("storyboardEmptyTitle")}
                actions={
                  <Button appearance="primary" icon={<Plus />} onClick={() => addNote()}>
                    {t("storyboardAddNote")}
                  </Button>
                }
              >
                <p>{t("storyboardEmptyBody")}</p>
              </EmptyState>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
