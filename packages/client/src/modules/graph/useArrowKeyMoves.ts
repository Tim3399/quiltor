import type { Node, NodeChange } from "@xyflow/react";
import { useCallback, useEffect, useRef } from "react";
import { useLatest } from "../../shared/hooks/useLatest";

export type CardPlaces = ReadonlyMap<string, { x: number; y: number }>;

interface CardMoves<NodeType extends Node> {
  changes: NodeChange<NodeType>[];
  byKeys?: CardPlaces;
}

/**
 * Where cards came to rest. `dragging` is false for a move with the keys, and at the end of a
 * drag: there for every card of the selection, while onNodeDragStop names the one under the
 * pointer.
 */
export function settledPlaces<NodeType extends Node>(
  changes: readonly NodeChange<NodeType>[],
): CardPlaces {
  const settled = new Map<string, { x: number; y: number }>();
  for (const change of changes) {
    if (change.type === "position" && change.dragging === false && change.position)
      settled.set(change.id, change.position);
  }
  return settled;
}

/**
 * React Flow moves the selected cards with the arrow keys and says so through onNodesChange
 * alone, once for every repeat of a held key. `onSettled` gets the places when the key is let
 * go, so that a held key is one change to save and to undo (T-698). Presses that follow each
 * other quickly share a step of undo, as quick drags do: that is the history's own window.
 *
 * The answer takes every change of the nodes. `byKeys` are the places of all the cards moved so
 * far while an arrow key is held, otherwise undefined. `changes` are the ones to follow: without
 * the end of a drag that never began. React Flow reports one when a second finger lands on a card
 * held still, with the places where the last drag of that card ended, which may be long undone.
 */
export function useArrowKeyMoves(onSettled: (places: CardPlaces) => void) {
  const heldArrows = useRef(new Set<string>());
  const dragged = useRef(new Set<string>());
  const movedMeanwhile = useRef(new Map<string, { x: number; y: number }>());
  const settleRef = useLatest(() => {
    const moved = movedMeanwhile.current;
    if (moved.size === 0) return;
    movedMeanwhile.current = new Map();
    onSettled(moved);
  });
  useEffect(() => {
    const held = heldArrows.current;
    const release = () => {
      held.clear();
      settleRef.current();
    };
    const keydown = (event: KeyboardEvent) => {
      if (!event.key.startsWith("Arrow")) return;
      // Pressed anew while it counts as held: the end of the last press never arrived.
      if (!event.repeat && held.has(event.key)) release();
      held.add(event.key);
    };
    const keyup = (event: KeyboardEvent) => {
      // macOS reports no keyup of a key let go while Command is held; that of Command ends both.
      if (event.key === "Meta") release();
      else if (held.delete(event.key) && held.size === 0) settleRef.current();
    };
    window.addEventListener("keydown", keydown, true);
    window.addEventListener("keyup", keyup, true);
    window.addEventListener("pointerdown", release, true);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("keydown", keydown, true);
      window.removeEventListener("keyup", keyup, true);
      window.removeEventListener("pointerdown", release, true);
      window.removeEventListener("blur", release);
      release();
    };
  }, []);
  return useCallback(
    <NodeType extends Node>(changes: NodeChange<NodeType>[]): CardMoves<NodeType> => {
      const byKeys = heldArrows.current.size > 0;
      const followed = changes.filter((change) => {
        if (change.type !== "position" || change.dragging === undefined) return true;
        if (change.dragging) dragged.current.add(change.id);
        else return dragged.current.delete(change.id) || byKeys;
        return true;
      });
      if (!byKeys) return { changes: followed };
      for (const [id, place] of settledPlaces(followed)) movedMeanwhile.current.set(id, place);
      return { changes: followed, byKeys: movedMeanwhile.current };
    },
    [],
  );
}

/**
 * The cards last moved with the keys stay selected and measured when their new place comes back
 * from the document. Without that React Flow hides them until it has measured them again, and a
 * hidden card loses the focus the next key press needs.
 */
export function keepMovedCards<NodeType extends Node>(
  next: NodeType[],
  shown: readonly NodeType[],
  moved: ReadonlySet<string>,
): NodeType[] {
  if (moved.size === 0) return next;
  const kept = new Map(shown.filter((node) => moved.has(node.id)).map((node) => [node.id, node]));
  return next.map((node) => {
    const before = kept.get(node.id);
    return before
      ? { ...node, selected: before.selected, measured: before.measured ?? node.measured }
      : node;
  });
}
