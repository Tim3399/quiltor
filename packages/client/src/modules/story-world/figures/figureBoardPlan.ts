import type { Edge } from "@xyflow/react";
import {
  type ArrangeRequest,
  type BoardCard,
  type BoardLine,
  edgeLabelSizeOf,
  type GraphPoint,
} from "../../graph";
import type { FigureNode, FigureState } from "../model";
import type { FigureFlowNode } from "./FigureNode";
import { belongsOnFigureBoard, createRelationshipFlowEdges } from "./figureCanvasModel";
import { figureCardSize, GUESTS_HEIGHT } from "./figureCardsAtZoom";
import { type HiddenKinds, isShownKind } from "./figureTypeFilter";

/* What the plan of a board (`useBoardPlan`) needs to know about figures (T-663). */

/** The cards at their full size, and at the one they are drawn in where that is larger. */
export function figureBoardCards(
  nodes: readonly Pick<FigureFlowNode, "id" | "position" | "data" | "measured">[],
): BoardCard[] {
  return nodes.map(({ id, position, data, measured }) => {
    const size = figureCardSize(data.figure.important);
    const [width, height] = [measured?.width ?? 0, measured?.height ?? 0];
    return {
      id,
      rect: { x: position.x, y: position.y, ...size },
      below: data.guests.length ? GUESTS_HEIGHT : 0,
      ...(width > size.width || height > size.height ? { drawn: { width, height } } : {}),
    };
  });
}

/** The relationships as lines with a label of their size; a journey keeps its own way. */
export function figureBoardLines(relationships: readonly Edge[]): BoardLine[] {
  return relationships.map((edge) => {
    const { id, source, target, sourceHandle = null, targetHandle = null } = edge;
    const label = edgeLabelSizeOf(edge);
    return { id, source, target, sourceHandle, targetHandle, ...(label ? { label } : {}) };
  });
}

/**
 * What "arrange" works on: the cards the board shows, and those of a hidden type, which keep
 * their places (T-664). It looks at the overview, where a label names every stage of its
 * relationship and is at its longest. A map sheet is no card of this board.
 */
export function figureArrangeRequest(state: FigureState, hiddenKinds: HiddenKinds): ArrangeRequest {
  const onBoard = state.nodes.filter(belongsOnFigureBoard);
  const shown = new Set(
    onBoard.filter((node) => isShownKind(node, hiddenKinds)).map((node) => node.id),
  );
  const directed = new Set(state.edges.filter((edge) => edge.directed).map((edge) => edge.id));
  return {
    cards: onBoard.map((node) => ({
      id: node.id,
      rect: { x: node.x, y: node.y, ...figureCardSize(node.important) },
      pinned: !!node.pinned,
      hidden: !shown.has(node.id),
    })),
    lines: createRelationshipFlowEdges(state, state.timeline ?? [], null)
      .filter((edge) => shown.has(edge.source) && shown.has(edge.target))
      .map((edge) => {
        const label = edgeLabelSizeOf(edge);
        const { id, source, target } = edge;
        return { id, source, target, directed: directed.has(id), ...(label ? { label } : {}) };
      }),
    elsewhere: state.nodes
      .filter((node) => !belongsOnFigureBoard(node))
      .map(({ id, x, y }) => ({ id, x, y })),
  };
}

/** The nodes at their new places; the same list where none has moved. */
export function atPlaces(
  nodes: FigureNode[],
  places: ReadonlyMap<string, GraphPoint>,
): FigureNode[] {
  const moved = nodes.some((node) => {
    const place = places.get(node.id);
    return place && (place.x !== node.x || place.y !== node.y);
  });
  if (!moved) return nodes;
  return nodes.map((node) => {
    const place = places.get(node.id);
    return place && (place.x !== node.x || place.y !== node.y) ? { ...node, ...place } : node;
  });
}
