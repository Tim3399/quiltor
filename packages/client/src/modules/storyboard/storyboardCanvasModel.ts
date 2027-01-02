import type { Connection, Edge, Node, NodeChange } from "@xyflow/react";
import type { NoteMark, NoteReference } from "../../shared";
import { uid } from "../../shared/id";
import {
  type CardKind,
  graphConnectionHandles,
  graphConnectionKey,
  graphConnectionKind,
  graphRelationshipEdgePresentation,
} from "../graph";
import type { ElementNote, ElementNoteTarget } from "../notes";
import {
  resolveWorldReferenceCandidate,
  type WorldReferenceCandidate,
  worldReferenceKey,
} from "../world-references";
import type {
  StoryboardBoardNode,
  StoryboardEdge,
  StoryboardGroupNode,
  StoryboardNode,
  StoryboardNoteNode,
  StoryboardReferenceNode,
} from "./model";

export const STORYBOARD_REFERENCE_DRAG_MIME = "application/x-quiltor-world-reference";
export const STORYBOARD_NODE_DRAG_MIME = "application/x-quiltor-storyboard-node";
export const STORYBOARD_GRID_SIZE = 20;

export const STORYBOARD_NODE_SIZES = {
  note: { width: 280, height: 210 },
  reference: { width: 240, height: 210 },
  storyboard: { width: 240, height: 210 },
  group: { width: 520, height: 360 },
} as const;

/**
 * How tall a reference or storyboard card may grow with its note (T-373): about three cards
 * of the default 210px, which an element's note with a few sections needs at a wide card.
 * Past it a single card would outweigh the board at the fitted zoom, so the note fades out
 * and its whole text is the tooltip.
 */
const STORYBOARD_CARD_MAX_HEIGHT = 600;

export type StoryboardNodePatch = Partial<
  Pick<StoryboardNode, "x" | "y" | "width" | "height" | "zIndex" | "label">
>;

export type StoryboardLayerMoveDirection = "forward" | "backward";

export type StoryboardFlowNodeContext = {
  boardTitle?: string;
  boardContext?: string;
  onPatch: (id: string, patch: StoryboardNodePatch) => void;
  onNoteChange: (
    id: string,
    text: string,
    references: StoryboardNode["noteReferences"],
    marks: StoryboardNode["noteMarks"],
  ) => void;
  onOpenReference: (node: StoryboardReferenceNode) => void;
  onOpenBoard: (node: StoryboardBoardNode) => void;
  /** A reference card edits its element's note through this, never its own (T-177). */
  onElementNoteChange?: (
    target: ElementNoteTarget,
    text: string,
    noteReferences: NoteReference[],
    noteMarks: NoteMark[],
  ) => void;
  /** The element's note on a reference card: null when the element is gone. */
  elementNote?: ElementNote | null;
  /** The element is a chapter in the trash: restorable, so the card does not call it deleted. */
  elementInTrash?: boolean;
};

export type StoryboardFlowNodeData = StoryboardFlowNodeContext & {
  [key: string]: unknown;
  item: StoryboardNode;
  cardKind: CardKind;
};

export type StoryboardFlowNode = Node<StoryboardFlowNodeData, "storyboard">;

export function uniqueStoryboardId(prefix: string, occupied: Iterable<string>) {
  const ids = new Set(occupied);
  let id = uid(prefix);
  while (ids.has(id)) id = uid(prefix);
  return id;
}

export function noteNode(
  boardId: string,
  position: { x: number; y: number },
  occupied: Iterable<string>,
): StoryboardNoteNode {
  const size = STORYBOARD_NODE_SIZES.note;
  return {
    id: uniqueStoryboardId("story-note-", occupied),
    boardId,
    kind: "note",
    ...position,
    ...size,
    text: "",
    noteReferences: [],
    noteMarks: [],
  };
}

export function groupNode(
  boardId: string,
  position: { x: number; y: number },
  occupied: Iterable<string>,
  label: string,
): StoryboardGroupNode {
  return {
    id: uniqueStoryboardId("story-group-", occupied),
    boardId,
    kind: "group",
    ...position,
    ...STORYBOARD_NODE_SIZES.group,
    label,
    zIndex: 0,
    text: "",
    noteReferences: [],
    noteMarks: [],
  };
}

export function candidateNode(
  boardId: string,
  position: { x: number; y: number },
  occupied: Iterable<string>,
  candidate: WorldReferenceCandidate,
): StoryboardReferenceNode | StoryboardBoardNode {
  const base = {
    id: uniqueStoryboardId("story-ref-", occupied),
    boardId,
    ...position,
    ...STORYBOARD_NODE_SIZES.reference,
    label: candidate.label,
    zIndex: 1,
    text: "",
    noteReferences: [],
    noteMarks: [],
  };
  if (candidate.target.kind === "storyboard") {
    return { ...base, kind: "storyboard", target: candidate.target };
  }
  // A reference card carries no note: it shows the one note of its element (T-177).
  const { text: _text, noteReferences: _references, noteMarks: _marks, ...card } = base;
  return { ...card, kind: "reference", target: candidate.target };
}

/** A card whose stored height is a floor: it grows with its note. */
export function isGrowingCard(node: StoryboardNode) {
  return node.kind === "reference" || node.kind === "storyboard";
}

function storyboardNodeSize(node: StoryboardNode) {
  const fallback = STORYBOARD_NODE_SIZES[node.kind];
  return {
    width: node.width ?? fallback.width,
    height: node.height ?? fallback.height,
  };
}

function storyboardNodeAccessibleLabel(node: StoryboardNode | undefined, fallbackId: string) {
  const text = node?.label?.trim() || node?.text?.trim();
  if (!text) return fallbackId;
  return text.replace(/\s+/g, " ").slice(0, 80);
}

export function storyboardFlowNode(
  item: StoryboardNode,
  data: StoryboardFlowNodeContext,
  cardKind: CardKind = storyboardCardKind(item),
): StoryboardFlowNode {
  const size = storyboardNodeSize(item);
  return {
    id: item.id,
    ...(isGrowingCard(item) && { className: "storyboard-flow-node--growing" }),
    type: "storyboard",
    position: { x: item.x, y: item.y },
    zIndex: item.zIndex ?? (item.kind === "group" ? 0 : 1),
    // A reference or storyboard card shows a note it does not own and cannot be sized to
    // in advance: its height is a floor, and the card grows with the note up to a cap.
    style: isGrowingCard(item)
      ? {
          width: size.width,
          minHeight: size.height,
          maxHeight: Math.max(size.height, STORYBOARD_CARD_MAX_HEIGHT),
        }
      : { width: size.width, height: size.height },
    data: { ...data, item, cardKind },
  };
}

/**
 * While a card is dragged to another size it follows the pointer: the floor and the cap that
 * hold at rest step aside until the next stored state builds the node again (T-373).
 */
export function liftHeightBounds(
  nodes: StoryboardFlowNode[],
  changes: readonly NodeChange<StoryboardFlowNode>[],
): StoryboardFlowNode[] {
  const resized = new Set(
    changes.flatMap((change) =>
      change.type === "dimensions" && change.resizing ? [change.id] : [],
    ),
  );
  if (resized.size === 0) return nodes;
  return nodes.map((node) =>
    resized.has(node.id)
      ? { ...node, style: { ...node.style, minHeight: undefined, maxHeight: undefined } }
      : node,
  );
}

/**
 * Carries the measured size of the nodes on screen over to their replacements.
 *
 * The size is set through `style` only, so React Flow cannot tell a node's dimensions until it
 * has measured it, and renders an unmeasured node with `visibility: hidden`. Without this, every
 * selection change hid all cards for a frame — and with them their commands (T-149).
 */
export function keepMeasuredFlowNodes(
  next: StoryboardFlowNode[],
  current: readonly StoryboardFlowNode[],
): StoryboardFlowNode[] {
  const measured = new Map(current.map((node) => [node.id, node.measured] as const));
  return next.map((node) => {
    const size = measured.get(node.id);
    return size && !node.measured ? { ...node, measured: size } : node;
  });
}

/** Resolves persisted references against the live world index so type changes recolor immediately. */
export function storyboardCardKind(
  item: StoryboardNode,
  candidates: readonly WorldReferenceCandidate[] = [],
): CardKind {
  if (item.kind === "note" || item.kind === "storyboard" || item.kind === "group") {
    return item.kind;
  }
  const liveCandidate = resolveWorldReferenceCandidate(candidates, item.target);
  if (liveCandidate) return liveCandidate.cardKind;
  switch (item.target.kind) {
    case "place":
      return "ort";
    case "chapter":
      return "chapter";
    case "timeline":
      return "timeline";
    case "entity":
      return "reference";
  }
}

export function storyboardGroupMemberIds(
  group: StoryboardGroupNode,
  nodes: readonly StoryboardNode[],
): string[] {
  const groupRight = group.x + group.width;
  const groupBottom = group.y + group.height;

  return nodes.flatMap((node) => {
    if (node.id === group.id || node.boardId !== group.boardId) return [];
    // By what the author placed, not by the drawn height: a note edited somewhere else must
    // not take a card out of its frame (T-373).
    const { width, height } = storyboardNodeSize(node);
    const fullyInside =
      node.x >= group.x &&
      node.y >= group.y &&
      node.x + width <= groupRight &&
      node.y + height <= groupBottom;
    return fullyInside ? [node.id] : [];
  });
}

/** The cards at their new places, and with every moved group the cards inside it. */
export function moveStoryboardNodes(
  nodes: StoryboardNode[],
  positions: ReadonlyMap<string, { x: number; y: number }>,
): StoryboardNode[] {
  const targets = new Map(positions);
  for (const group of nodes) {
    const to = positions.get(group.id);
    if (!to || group.kind !== "group") continue;
    const members = new Set(storyboardGroupMemberIds(group, nodes));
    for (const node of nodes) {
      // A card that was moved itself has its own place already.
      if (!members.has(node.id) || targets.has(node.id)) continue;
      targets.set(node.id, { x: node.x + to.x - group.x, y: node.y + to.y - group.y });
    }
  }
  const movesTo = (node: StoryboardNode) => {
    const to = targets.get(node.id);
    return to && (to.x !== node.x || to.y !== node.y) ? to : undefined;
  };
  if (!nodes.some(movesTo)) return nodes;
  return nodes.map((node) => {
    const to = movesTo(node);
    return to ? { ...node, x: to.x, y: to.y } : node;
  });
}

type IndexedStoryboardNode = {
  index: number;
  node: StoryboardNode;
};

function storyboardLayer(node: StoryboardNode) {
  return node.kind === "group" ? "group" : "card";
}

function storyboardLayerZIndex(node: StoryboardNode) {
  return node.zIndex ?? (node.kind === "group" ? 0 : 1);
}

export function canMoveStoryboardNodeInLayer(
  nodes: readonly StoryboardNode[],
  nodeId: string,
  direction: StoryboardLayerMoveDirection,
): boolean {
  const targetIndex = nodes.findIndex((node) => node.id === nodeId);
  if (targetIndex < 0) return false;
  const target = nodes[targetIndex];
  const targetLayer = storyboardLayer(target);
  const targetZIndex = storyboardLayerZIndex(target);

  for (let index = 0; index < nodes.length; index += 1) {
    if (index === targetIndex) continue;
    const candidate = nodes[index];
    if (candidate.boardId !== target.boardId || storyboardLayer(candidate) !== targetLayer) {
      continue;
    }
    const candidateZIndex = storyboardLayerZIndex(candidate);
    if (direction === "forward") {
      if (
        candidateZIndex > targetZIndex ||
        (candidateZIndex === targetZIndex && index > targetIndex)
      ) {
        return true;
      }
    } else if (
      candidateZIndex < targetZIndex ||
      (candidateZIndex === targetZIndex && index < targetIndex)
    ) {
      return true;
    }
  }
  return false;
}

function orderedStoryboardLayer(
  nodes: readonly StoryboardNode[],
  boardId: string,
  layer: ReturnType<typeof storyboardLayer>,
): IndexedStoryboardNode[] {
  return nodes
    .map((node, index) => ({ index, node }))
    .filter(({ node }) => node.boardId === boardId && storyboardLayer(node) === layer)
    .sort(
      (left, right) =>
        storyboardLayerZIndex(left.node) - storyboardLayerZIndex(right.node) ||
        left.index - right.index,
    );
}

/** Inserts a node at the front of its board-local layer and compacts that board's z-indices. */
export function insertStoryboardNodeAtLayerFront(
  existingNodes: StoryboardNode[],
  newNode: StoryboardNode,
): StoryboardNode[] {
  const groups = orderedStoryboardLayer(existingNodes, newNode.boardId, "group");
  const cards = orderedStoryboardLayer(existingNodes, newNode.boardId, "card");
  const indexedNewNode = { index: existingNodes.length, node: newNode };
  if (storyboardLayer(newNode) === "group") groups.push(indexedNewNode);
  else cards.push(indexedNewNode);

  const compactZIndex = new Map<string, number>();
  groups.forEach(({ node }, index) => {
    compactZIndex.set(node.id, index);
  });
  cards.forEach(({ node }, index) => {
    compactZIndex.set(node.id, groups.length + index);
  });

  const normalized = existingNodes.map((node) => {
    if (node.boardId !== newNode.boardId) return node;
    const zIndex = compactZIndex.get(node.id);
    if (zIndex === undefined || node.zIndex === zIndex) return node;
    return { ...node, zIndex };
  });
  const zIndex = compactZIndex.get(newNode.id);
  return [
    ...normalized,
    zIndex === undefined || newNode.zIndex === zIndex ? newNode : { ...newNode, zIndex },
  ];
}

/**
 * Moves a node by one step inside its board-local layer and compacts that board's z-indices.
 * Groups and cards have independent ordering; the compacted group range always stays behind cards.
 */
export function moveStoryboardNodeInLayer(
  nodes: StoryboardNode[],
  nodeId: string,
  direction: StoryboardLayerMoveDirection,
): StoryboardNode[] {
  if (!canMoveStoryboardNodeInLayer(nodes, nodeId, direction)) return nodes;
  const target = nodes.find((node) => node.id === nodeId);
  if (!target) return nodes;

  const targetLayer = storyboardLayer(target);
  const targetOrder = orderedStoryboardLayer(nodes, target.boardId, targetLayer);
  const targetIndex = targetOrder.findIndex(({ node }) => node.id === nodeId);
  const nextIndex = targetIndex + (direction === "forward" ? 1 : -1);
  if (targetIndex < 0 || nextIndex < 0 || nextIndex >= targetOrder.length) return nodes;

  const reorderedTargetLayer = [...targetOrder];
  [reorderedTargetLayer[targetIndex], reorderedTargetLayer[nextIndex]] = [
    reorderedTargetLayer[nextIndex],
    reorderedTargetLayer[targetIndex],
  ];

  const groups =
    targetLayer === "group"
      ? reorderedTargetLayer
      : orderedStoryboardLayer(nodes, target.boardId, "group");
  const cards =
    targetLayer === "card"
      ? reorderedTargetLayer
      : orderedStoryboardLayer(nodes, target.boardId, "card");
  const compactZIndex = new Map<string, number>();
  groups.forEach(({ node }, index) => {
    compactZIndex.set(node.id, index);
  });
  cards.forEach(({ node }, index) => {
    compactZIndex.set(node.id, groups.length + index);
  });

  return nodes.map((node) => {
    if (node.boardId !== target.boardId) return node;
    const zIndex = compactZIndex.get(node.id);
    if (zIndex === undefined || node.zIndex === zIndex) return node;
    return { ...node, zIndex };
  });
}

export function updateStoryboardNodeNote(
  nodes: StoryboardNode[],
  nodeId: string,
  text: string,
  noteReferences: StoryboardNode["noteReferences"],
  noteMarks: StoryboardNode["noteMarks"],
): StoryboardNode[] {
  const index = nodes.findIndex((node) => node.id === nodeId);
  if (index < 0) return nodes;
  const next = [...nodes];
  next[index] = {
    ...nodes[index],
    text,
    noteReferences: noteReferences ?? [],
    noteMarks: noteMarks ?? [],
  };
  return next;
}

export function storyboardFlowEdge(edge: StoryboardEdge, nodes: readonly StoryboardNode[]): Edge {
  const directed = edge.directed === true;
  const presentation = graphRelationshipEdgePresentation({
    directed,
    variant: edge.lineStyle ?? "solid",
    sourceLabel: storyboardNodeAccessibleLabel(
      nodes.find((node) => node.id === edge.sourceNodeId),
      edge.sourceNodeId,
    ),
    targetLabel: storyboardNodeAccessibleLabel(
      nodes.find((node) => node.id === edge.targetNodeId),
      edge.targetNodeId,
    ),
    label: edge.label,
    color: edge.color,
  });
  const handles = graphConnectionHandles(
    {
      sourceId: edge.sourceNodeId,
      targetId: edge.targetNodeId,
      directed,
    },
    nodes,
    STORYBOARD_GRID_SIZE,
  );
  return {
    ...presentation,
    id: edge.id,
    source: edge.sourceNodeId,
    target: edge.targetNodeId,
    sourceHandle: handles.source,
    targetHandle: handles.target,
    label: edge.label,
    data: { kind: "relationship" },
  };
}

export function connectedStoryboardEdge(
  boardId: string,
  connection: Connection,
  nodes: readonly StoryboardNode[],
  edges: readonly StoryboardEdge[],
): StoryboardEdge | null {
  const { source, target } = connection;
  if (!source || !target || source === target) return null;
  const kind = graphConnectionKind(connection.sourceHandle, connection.targetHandle);
  if (!kind) return null;
  const directed = kind === "directed";
  const boardNodeIds = new Set(
    nodes.filter((node) => node.boardId === boardId).map((node) => node.id),
  );
  if (!boardNodeIds.has(source) || !boardNodeIds.has(target)) return null;
  const candidateKey = graphConnectionKey(source, target, directed);
  if (
    edges.some(
      (edge) =>
        edge.boardId === boardId &&
        graphConnectionKey(edge.sourceNodeId, edge.targetNodeId, edge.directed === true) ===
          candidateKey,
    )
  ) {
    return null;
  }
  return {
    id: uniqueStoryboardId(
      "story-edge-",
      edges.map((edge) => edge.id),
    ),
    boardId,
    sourceNodeId: source,
    targetNodeId: target,
    directed,
  };
}

export function referenceDragValue(candidate: WorldReferenceCandidate) {
  return worldReferenceKey(candidate.target);
}

export function candidateForDragValue(
  candidates: readonly WorldReferenceCandidate[],
  value: string,
) {
  return candidates.find((candidate) => worldReferenceKey(candidate.target) === value);
}

export function storyboardNodeDragValue(kind: "note") {
  return JSON.stringify({ kind });
}

export function storyboardNodeKindForDragValue(value: string): "note" | null {
  try {
    const payload: unknown = JSON.parse(value);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    return (payload as { kind?: unknown }).kind === "note" ? "note" : null;
  } catch {
    return null;
  }
}
